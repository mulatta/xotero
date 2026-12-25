use std::io::{BufRead, BufReader, Write};
use std::ops::Deref;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::Duration;

use tokio::sync::{Mutex, OnceCell};

use super::process::{NotReady, Probe, Process};
use super::s3::Bucket;

const OTHER_BUCKET: &str = "XOTERO_TEST_S3_ENDPOINT";

fn named(variable: &str, default: &str) -> String {
    std::env::var(variable).unwrap_or_else(|_| default.to_owned())
}

pub fn s3_access_key() -> String {
    named("XOTERO_TEST_S3_ACCESS_KEY", "rustfsadmin")
}

pub fn s3_secret_key() -> String {
    named("XOTERO_TEST_S3_SECRET_KEY", "rustfsadmin")
}

pub fn s3_region() -> String {
    named("XOTERO_TEST_S3_REGION", "us-east-1")
}

pub fn bucket_name(name: &str) -> String {
    match std::env::var(OTHER_BUCKET) {
        Ok(_) => format!("xotero-test-{}-{name}", std::process::id()),
        Err(_) => name.to_owned(),
    }
}
const SESSION_TIMEOUT: Duration = Duration::from_secs(30);
const POSTGRES_READY: &str = "database system is ready to accept connections";
const FOR_MANY_SERVERS: &[&str] = &["-c", "max_connections=300"];

static SHARED: OnceCell<Services> = OnceCell::const_new();
static NEXT: AtomicUsize = AtomicUsize::new(0);

pub struct Services {
    postgres: Process,
    rustfs: Option<Process>,
    s3_endpoint: String,
    admin: Mutex<()>,
    root: Root,
}

pub struct Dedicated(Services);

impl Deref for Dedicated {
    type Target = Services;

    fn deref(&self) -> &Services {
        &self.0
    }
}

pub struct Tenant {
    pub number: usize,
    pub name: String,
    pub bucket: String,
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
        if let Some(rustfs) = &services.rustfs {
            rustfs.kill();
        }
        let _ = std::fs::remove_dir_all(&services.root.0);
    }
}

impl Services {
    pub async fn shared() -> &'static Services {
        SHARED
            .get_or_init(|| async {
                let services = Services::start(FOR_MANY_SERVERS).await;
                unsafe { libc::atexit(stop_shared) };
                services
            })
            .await
    }

    pub async fn dedicated() -> Dedicated {
        Dedicated(Services::start(FOR_MANY_SERVERS).await)
    }

    pub async fn with_default_postgres() -> Dedicated {
        Dedicated(Services::start(&[]).await)
    }

    async fn start(settings: &[&str]) -> Services {
        let root = std::env::temp_dir().join(format!(
            "xit-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir(&root).unwrap_or_else(|e| panic!("create {}: {e}", root.display()));
        let root = Root(root);
        let postgres = start_postgres(&root.0, settings).await;
        let (rustfs, s3_endpoint) = match std::env::var(OTHER_BUCKET) {
            Ok(endpoint) => (None, endpoint),
            Err(_) => {
                let (rustfs, endpoint) = start_rustfs(&root.0).await;
                (Some(rustfs), endpoint)
            }
        };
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

    pub fn socket_dir(&self) -> &Path {
        &self.root.0
    }

    pub async fn tenant(&self) -> Tenant {
        let number = NEXT.fetch_add(1, Ordering::Relaxed);
        let name = format!("tenant{number}");
        let dir = self.root.0.join(&name);
        std::fs::create_dir(&dir).unwrap_or_else(|e| panic!("create {}: {e}", dir.display()));
        let admin = self.admin.lock().await;
        self.psql("postgres", "postgres", &format!("create role {name} login"));
        self.psql(
            "postgres",
            "postgres",
            &format!("create database {name} owner {name}"),
        );
        drop(admin);
        let bucket = bucket_name(&name);
        Bucket::new(&self.s3_endpoint, &bucket).create().await;
        Tenant {
            number,
            name,
            bucket,
            dir,
        }
    }

    pub fn dump(&self, database: &str, file: &Path) {
        self.program(
            Command::new("pg_dump")
                .args(["--username", database, "--dbname", database])
                .args(["--format=custom", "--file"])
                .arg(file),
        );
    }

    pub fn load(&self, database: &str, file: &Path) {
        self.psql(
            "postgres",
            "postgres",
            &format!("drop database {database} with (force)"),
        );
        self.psql(
            "postgres",
            "postgres",
            &format!("create database {database} owner {database}"),
        );
        self.program(
            Command::new("pg_restore")
                .args(["--username", database, "--dbname", database])
                .args(["--exit-on-error", "--no-owner"])
                .arg(file),
        );
    }

    fn program(&self, command: &mut Command) {
        let output = command
            .arg("--host")
            .arg(&self.root.0)
            .output()
            .unwrap_or_else(|error| panic!("run {command:?}: {error}"));
        assert!(
            output.status.success(),
            "{command:?}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    pub async fn crash_postgres(&self) {
        let mut session = self.session("postgres", "postgres");
        let backend = session.query("select pg_backend_pid();");
        let backend = backend.parse().expect("a pid");
        let starts = || self.postgres.log().matches(POSTGRES_READY).count();
        let before = starts();
        assert_eq!(unsafe { libc::kill(backend, libc::SIGKILL) }, 0);
        let deadline = std::time::Instant::now() + SESSION_TIMEOUT;
        while starts() == before {
            assert!(std::time::Instant::now() < deadline, "no recovery");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    pub fn log_statements(&self, database: &str) {
        self.psql(
            "postgres",
            "postgres",
            &format!("alter database {database} set log_statement = 'all'"),
        );
    }

    pub fn statements(&self, database: &str) -> Vec<String> {
        let prefix = format!("{database}|00000|LOG:  ");
        self.postgres
            .log()
            .lines()
            .filter_map(|line| line.strip_prefix(&prefix))
            .filter(|message| message.starts_with("statement: ") || message.starts_with("execute "))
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
        self.try_psql(user, database, sql)
            .unwrap_or_else(|stderr| panic!("psql {sql:?} as {user}: {stderr}"))
    }

    pub fn try_psql(&self, user: &str, database: &str, sql: &str) -> Result<String, String> {
        let output = Command::new("psql")
            .arg("--host")
            .arg(&self.root.0)
            .args(["--username", user, "--dbname", database])
            .args(["--no-psqlrc", "--set", "ON_ERROR_STOP=1", "--tuples-only"])
            .args(["--no-align", "--command", sql])
            .output()
            .expect("run psql");
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).into_owned());
        }
        Ok(String::from_utf8(output.stdout)
            .expect("psql prints UTF-8")
            .trim()
            .to_owned())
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

async fn start_postgres(root: &Path, settings: &[&str]) -> Process {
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
            .args(settings)
            .args(["-c", "log_line_prefix=%d|%e|"]),
        &root.join("postgres.log"),
    );
    postgres
        .ready(Probe::Log(POSTGRES_READY), Duration::from_secs(30))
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
                .args(["--access-key", &s3_access_key()])
                .args(["--secret-key", &s3_secret_key()])
                .arg(&data)
                .env("RUSTFS_CONSOLE_ENABLE", "false")
                .env("RUST_LOG", "error,rustfs::main::startup=info")
                .env("HOME", root),
            &root.join("rustfs.log"),
        );
        let health = format!("{endpoint}/health/ready");
        match rustfs
            .ready(
                Probe::HttpAfterLog {
                    url: &health,
                    marker: "Startup endpoints ready",
                    endpoint: &endpoint,
                },
                Duration::from_secs(60),
            )
            .await
        {
            Ok(()) => return (rustfs, endpoint),
            Err(NotReady::Exited(_)) => log = rustfs.log(),
            Err(NotReady::TimedOut) => panic!("RustFS not ready:\n{}", rustfs.log()),
        }
    }
    panic!("RustFS exited on five ports:\n{log}")
}
