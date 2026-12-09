use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, OnceCell};

use super::process::{NotReady, Probe, Process};

pub const S3_ACCESS_KEY: &str = "rustfsadmin";
pub const S3_SECRET_KEY: &str = "rustfsadmin";
pub const S3_REGION: &str = "us-east-1";
const SESSION_TIMEOUT: Duration = Duration::from_secs(30);

static SHARED: OnceCell<Services> = OnceCell::const_new();
static NEXT: AtomicUsize = AtomicUsize::new(0);

pub struct Services {
    postgres: Process,
    rustfs: Process,
    s3_endpoint: String,
    admin: Mutex<()>,
    root: Root,
}

pub struct Tenant {
    pub name: String,
    pub dir: PathBuf,
}

struct Root(PathBuf);

impl Drop for Root {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

extern "C" fn stop_shared() {
    if let Some(services) = SHARED.get() {
        services.postgres.kill();
        services.rustfs.kill();
        let _ = std::fs::remove_dir_all(&services.root.0);
    }
}

impl Services {
    pub async fn shared() -> &'static Services {
        SHARED
            .get_or_init(|| async {
                let services = Services::start().await;
                unsafe { libc::atexit(stop_shared) };
                services
            })
            .await
    }

    pub async fn dedicated() -> Services {
        Services::start().await
    }

    async fn start() -> Services {
        let root = std::env::temp_dir().join(format!(
            "xit-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&root).unwrap_or_else(|e| panic!("create {}: {e}", root.display()));
        let root = Root(root);
        let postgres = start_postgres(&root.0).await;
        let (rustfs, s3_endpoint) = start_rustfs(&root.0).await;
        Services {
            postgres,
            rustfs,
            s3_endpoint,
            admin: Mutex::new(()),
            root,
        }
    }

    pub fn s3_endpoint(&self) -> &str {
        &self.s3_endpoint
    }

    pub fn database_url(&self, tenant: &Tenant) -> String {
        format!(
            "postgres:///{name}?host={host}&user={name}",
            name = tenant.name,
            host = self.root.0.display()
        )
    }

    pub async fn tenant(&self) -> Tenant {
        let name = format!("tenant{}", NEXT.fetch_add(1, Ordering::Relaxed));
        let dir = self.root.0.join(&name);
        std::fs::create_dir(&dir).unwrap_or_else(|e| panic!("create {}: {e}", dir.display()));
        let _admin = self.admin.lock().await;
        self.psql("postgres", "postgres", &format!("create role {name} login"));
        self.psql(
            "postgres",
            "postgres",
            &format!("create database {name} owner {name}"),
        );
        create_bucket(&self.s3_endpoint, &name).await;
        Tenant { name, dir }
    }

    pub fn sql_errors(&self, database: &str, sqlstate: &str) -> Vec<String> {
        let prefix = format!("{database}|{sqlstate}|");
        self.postgres
            .log()
            .lines()
            .filter_map(|line| line.strip_prefix(&prefix)?.strip_prefix("ERROR:  "))
            .map(str::to_owned)
            .collect()
    }

    pub fn session(&self, user: &str, database: &str) -> Session {
        let mut child = Command::new("psql")
            .arg("--host")
            .arg(&self.root.0)
            .args(["--username", user, "--dbname", database])
            .args(["--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--quiet"])
            .args(["--tuples-only", "--no-align"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("start psql session");
        let stdout = BufReader::new(child.stdout.take().expect("psql stdout"));
        let (sender, output) = mpsc::channel();
        std::thread::spawn(move || {
            for line in stdout.lines().map_while(Result::ok) {
                if sender.send(line).is_err() {
                    break;
                }
            }
        });
        Session { child, output }
    }

    pub fn psql(&self, user: &str, database: &str, sql: &str) -> String {
        let output = Command::new("psql")
            .arg("--host")
            .arg(&self.root.0)
            .args(["--username", user, "--dbname", database])
            .args(["--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--tuples-only"])
            .args(["--no-align", "--command", sql])
            .output()
            .expect("run psql");
        assert!(
            output.status.success(),
            "psql {sql:?} as {user}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8(output.stdout)
            .expect("psql prints UTF-8")
            .trim()
            .to_owned()
    }
}

pub struct Session {
    child: Child,
    output: Receiver<String>,
}

impl Session {
    pub fn query(&mut self, sql: &str) -> String {
        self.send(sql);
        self.receive()
    }

    pub fn send(&mut self, sql: &str) {
        let input = self.child.stdin.as_mut().expect("psql stdin");
        writeln!(input, "{sql}").expect("send to psql");
        input.flush().expect("flush psql stdin");
    }

    pub fn receive(&mut self) -> String {
        match self.output.recv_timeout(SESSION_TIMEOUT) {
            Ok(line) => line.trim().to_owned(),
            Err(RecvTimeoutError::Timeout) => {
                panic!("psql printed nothing for {SESSION_TIMEOUT:?}")
            }
            Err(RecvTimeoutError::Disconnected) => panic!("psql session ended"),
        }
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .and_then(|listener| listener.local_addr())
        .expect("reserve a loopback port")
        .port()
}

async fn start_postgres(root: &Path) -> Process {
    let data = root.join("postgres");
    let output = Command::new("initdb")
        .arg("--pgdata")
        .arg(&data)
        .args(["--username=postgres", "--auth=trust", "--no-sync"])
        .args(["--encoding=UTF8", "--locale=C"])
        .output()
        .expect("run initdb");
    assert!(
        output.status.success(),
        "initdb: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let mut postgres = Process::spawn(
        Command::new("postgres")
            .arg("-D")
            .arg(&data)
            .arg("-k")
            .arg(root)
            .args(["-c", "listen_addresses=", "-c", "fsync=off"])
            .args(["-c", "max_connections=300"])
            .args(["-c", "log_line_prefix=%d|%e|"]),
        &root.join("postgres.log"),
    );
    postgres
        .ready(
            Probe::Log("database system is ready to accept connections"),
            Duration::from_secs(30),
        )
        .await
        .unwrap_or_else(|failure| panic!("PostgreSQL did not start: {failure:?}"));
    postgres
}

async fn start_rustfs(root: &Path) -> (Process, String) {
    let data = root.join("rustfs");
    std::fs::create_dir(&data).expect("create RustFS data directory");
    let mut log = String::new();
    for _ in 0..5 {
        let endpoint = format!("http://127.0.0.1:{}", free_port());
        let mut rustfs = Process::spawn(
            Command::new("rustfs")
                .args(["--address", endpoint.trim_start_matches("http://")])
                .args(["--access-key", S3_ACCESS_KEY, "--secret-key", S3_SECRET_KEY])
                .arg(&data)
                .env("RUSTFS_CONSOLE_ENABLE", "false")
                .env("HOME", root),
            &root.join("rustfs.log"),
        );
        let health = format!("{endpoint}/health/ready");
        match rustfs
            .ready(Probe::Http(&health), Duration::from_secs(60))
            .await
        {
            Ok(()) => return (rustfs, endpoint),
            Err(NotReady::Exited(_)) => log = rustfs.log(),
            Err(NotReady::TimedOut) => panic!("RustFS not ready:\n{}", rustfs.log()),
        }
    }
    panic!("RustFS exited on five ports:\n{log}")
}

async fn create_bucket(endpoint: &str, bucket: &str) {
    let host = endpoint.trim_start_matches("http://");
    let http = reqwest::Client::new();
    for _ in 0..50 {
        let (date, time) = amz_time(SystemTime::now());
        let payload = hex(&Sha256::digest(b""));
        let canonical = format!(
            "PUT\n/{bucket}\n\nhost:{host}\nx-amz-content-sha256:{payload}\nx-amz-date:{time}\n\nhost;x-amz-content-sha256;x-amz-date\n{payload}"
        );
        let scope = format!("{date}/{S3_REGION}/s3/aws4_request");
        let string_to_sign = format!(
            "AWS4-HMAC-SHA256\n{time}\n{scope}\n{}",
            hex(&Sha256::digest(canonical.as_bytes()))
        );
        let key = [date.as_str(), S3_REGION, "s3", "aws4_request"]
            .iter()
            .fold(format!("AWS4{S3_SECRET_KEY}").into_bytes(), |key, part| {
                hmac(&key, part.as_bytes())
            });
        let signature = hex(&hmac(&key, string_to_sign.as_bytes()));
        let response = http
            .put(format!("{endpoint}/{bucket}"))
            .header("x-amz-content-sha256", &payload)
            .header("x-amz-date", &time)
            .header(
                "authorization",
                format!(
                    "AWS4-HMAC-SHA256 Credential={S3_ACCESS_KEY}/{scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature={signature}"
                ),
            )
            .send()
            .await
            .expect("send CreateBucket");
        let status = response.status();
        if status.is_success() {
            return;
        }
        let body = response.text().await.unwrap_or_default();
        assert_eq!(status, 503, "CreateBucket {bucket}: {body}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("CreateBucket {bucket} stayed unavailable for 5 s")
}

fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn amz_time(now: SystemTime) -> (String, String) {
    let seconds = now
        .duration_since(UNIX_EPOCH)
        .expect("clock after 1970")
        .as_secs();
    let days = i64::try_from(seconds / 86_400).expect("days fit i64");
    let of_day = seconds % 86_400;
    let era_day = days + 719_468;
    let era = era_day.div_euclid(146_097);
    let day_of_era = era_day.rem_euclid(146_097);
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_index + 2) / 5 + 1;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    };
    let year = year_of_era + era * 400 + i64::from(month <= 2);
    let date = format!("{year:04}{month:02}{day:02}");
    let time = format!(
        "{date}T{:02}{:02}{:02}Z",
        of_day / 3_600,
        of_day % 3_600 / 60,
        of_day % 60
    );
    (date, time)
}
