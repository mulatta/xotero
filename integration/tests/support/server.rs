use std::ffi::OsStr;
use std::fmt;
use std::future::Future;
use std::ops::Deref;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus};
use std::time::Duration;

use super::api::Api;
use super::process::{NotReady, Probe, Process};
use super::services::{
    free_port, s3_access_key, s3_region, s3_secret_key, Services, Session, Tenant,
};

pub const OWNER_USERNAME: &str = "owner";
pub const OWNER_DISPLAY_NAME: &str = "Owner";
pub const OIDC_ISSUER: &str = "https://id.example.test";
pub const OIDC_SUBJECT: &str = "owner-subject";
const OWNER_INITIAL_PASSWORD: &str = "the owner starts with this password";
const REGISTERED: &str = "First administrator registered as user ";
const START_TIMEOUT: Duration = Duration::from_secs(30);

pub struct ServerConfig {
    pub environment: Vec<(&'static str, String)>,
    pub s3_endpoint: Option<String>,
    pub database_socket_dir: Option<PathBuf>,
    pub database_pool_limits: Option<DatabasePoolLimits>,
    pub database_timeouts: Option<DatabaseTimeouts>,
    pub upload_timeout: Option<u32>,
    pub memory_bytes: Option<usize>,
    pub send_stall_seconds: Option<u32>,
    pub ui_origins: Option<String>,
    pub public_url: Option<String>,
    pub one_cpu: bool,
}

pub struct DatabasePoolLimits {
    pub max_connections: u32,
    pub acquire_timeout_seconds: u32,
}

pub struct DatabaseTimeouts {
    pub statement_seconds: u32,
    pub lock_seconds: u32,
}

impl ServerConfig {
    pub fn new() -> Self {
        Self {
            environment: Vec::new(),
            s3_endpoint: None,
            database_socket_dir: None,
            database_pool_limits: None,
            database_timeouts: None,
            upload_timeout: None,
            memory_bytes: None,
            send_stall_seconds: None,
            ui_origins: None,
            public_url: None,
            one_cpu: false,
        }
    }

    fn env(&self, services: &Services, tenant: &Tenant, port: u16) -> Vec<(&'static str, String)> {
        let address = format!("127.0.0.1:{port}");
        let (host, tls) = match &self.database_socket_dir {
            None => (services.socket_dir(), ""),
            Some(dir) => (dir.as_path(), "&sslmode=disable"),
        };
        let database_url = format!(
            "postgres:///{name}?host={host}&user={name}{tls}",
            name = tenant.name,
            host = host.display()
        );
        let s3_endpoint = self
            .s3_endpoint
            .clone()
            .unwrap_or_else(|| services.s3_endpoint().to_owned());
        let mut env = vec![
            ("XOTERO_BIND", address.clone()),
            (
                "XOTERO_PUBLIC_URL",
                self.public_url
                    .clone()
                    .unwrap_or_else(|| format!("http://{address}")),
            ),
            ("XOTERO_DATABASE_URL", database_url),
            ("XOTERO_S3_ENDPOINT", s3_endpoint),
            ("XOTERO_S3_REGION", s3_region()),
            ("XOTERO_S3_BUCKET", tenant.bucket.clone()),
            ("XOTERO_S3_ACCESS_KEY", s3_access_key()),
            ("XOTERO_S3_SECRET_KEY", s3_secret_key()),
            ("XOTERO_S3_PATH_STYLE", "true".to_owned()),
        ];
        if let Some(seconds) = self.upload_timeout {
            env.push(("XOTERO_UPLOAD_TIMEOUT", seconds.to_string()));
        }
        if let Some(bytes) = self.memory_bytes {
            env.push(("XOTERO_MEMORY_BYTES", bytes.to_string()));
        }
        if let Some(seconds) = self.send_stall_seconds {
            env.push(("XOTERO_SEND_STALL_TIMEOUT_SECONDS", seconds.to_string()));
        }
        if let Some(origins) = &self.ui_origins {
            env.push(("XOTERO_UI_ORIGINS", origins.clone()));
        }
        if let Some(limits) = &self.database_pool_limits {
            env.push((
                "XOTERO_DB_POOL_MAX_CONNECTIONS",
                limits.max_connections.to_string(),
            ));
            env.push((
                "XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS",
                limits.acquire_timeout_seconds.to_string(),
            ));
        }
        if let Some(timeouts) = &self.database_timeouts {
            env.push((
                "XOTERO_DB_STATEMENT_TIMEOUT_SECONDS",
                timeouts.statement_seconds.to_string(),
            ));
            env.push((
                "XOTERO_DB_LOCK_TIMEOUT_SECONDS",
                timeouts.lock_seconds.to_string(),
            ));
        }
        env.extend(self.environment.iter().cloned());
        env
    }
}

fn write(dir: &Path, name: &str, contents: &str) -> String {
    let path = dir.join(name);
    std::fs::write(&path, contents).unwrap_or_else(|e| panic!("write {}: {e}", path.display()));
    path.display().to_string()
}

pub enum StartFailure {
    Exited { status: ExitStatus, log: String },
    TimedOut { log: String },
}

impl fmt::Debug for StartFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            StartFailure::Exited { status, log } => write!(f, "xotero {status}:\n{log}"),
            StartFailure::TimedOut { log } => write!(f, "xotero not ready in time:\n{log}"),
        }
    }
}

pub struct Server<'s> {
    services: &'s Services,
    tenant: Tenant,
    process: Process,
    port: u16,
    owner: Option<String>,
}

impl<'s> Server<'s> {
    pub async fn start(services: &'s Services, config: ServerConfig) -> Result<Self, StartFailure> {
        let tenant = services.tenant().await;
        let log = tenant.dir.join("init.log");
        run(
            xotero(services, &tenant, &config, free_port()).arg("migrate"),
            &log,
        )
        .await?;
        let password = write(&tenant.dir, "owner-password", OWNER_INITIAL_PASSWORD);
        let registered = run(
            xotero(services, &tenant, &config, free_port())
                .args(["init", "--username", OWNER_USERNAME])
                .args(["--display-name", OWNER_DISPLAY_NAME])
                .args(["--password-file", &password])
                .args(["--oidc-issuer", OIDC_ISSUER, "--oidc-subject", OIDC_SUBJECT]),
            &log,
        )
        .await?;
        let owner = registered
            .lines()
            .find_map(|line| line.strip_prefix(REGISTERED)?.strip_suffix('.'))
            .unwrap_or_else(|| panic!("init names the first administrator:\n{registered}"))
            .to_owned();
        Self::serve(services, tenant, config, free_port(), Some(owner)).await
    }

    pub async fn restart(self, config: ServerConfig) -> Result<Self, StartFailure> {
        self.stop().await.start(config).await
    }

    pub async fn log_statements(
        self,
        config: ServerConfig,
    ) -> Result<StatementLogging<'s>, StartFailure> {
        self.services.log_statements(&self.tenant.name);
        self.restart(config).await.map(StatementLogging)
    }

    pub async fn stop(self) -> Stopped<'s> {
        let (process, stopped) = self.apart();
        process.terminate().await;
        stopped
    }

    pub fn crash(self) -> Stopped<'s> {
        let (process, stopped) = self.apart();
        process.kill();
        stopped
    }

    pub async fn exit(self) -> (Option<ExitStatus>, String, Stopped<'s>) {
        let (mut process, stopped) = self.apart();
        let status = process.wait(START_TIMEOUT).await;
        (status, process.log(), stopped)
    }

    fn apart(self) -> (Process, Stopped<'s>) {
        let Server {
            services,
            tenant,
            process,
            port,
            owner,
        } = self;
        (
            process,
            Stopped {
                services,
                tenant,
                port,
                owner,
            },
        )
    }

    pub fn owner(&self) -> &str {
        self.owner
            .as_deref()
            .expect("the harness registered the first administrator")
    }

    pub fn collect(&self, relay: &super::relay::Relay) -> Process {
        self.collect_with(&ServerConfig {
            s3_endpoint: Some(relay.endpoint()),
            ..ServerConfig::new()
        })
    }

    pub fn collect_with(&self, config: &ServerConfig) -> Process {
        static RUNS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let run = RUNS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        Process::spawn(
            xotero(self.services, &self.tenant, config, free_port()).args([
                "maintenance",
                "gc",
                "--once",
            ]),
            &self.tenant.dir.join(format!("gc-{run}.log")),
        )
    }

    pub fn bucket(&self) -> super::s3::Bucket {
        super::s3::Bucket::new(self.services.s3_endpoint(), &self.tenant.bucket)
    }

    pub fn api(&self) -> Api {
        Api::new(self.public_url())
    }

    pub fn public_url(&self) -> String {
        format!("http://{}", self.address())
    }

    pub fn address(&self) -> String {
        format!("127.0.0.1:{}", self.port)
    }

    pub fn sql(&self, sql: &str) -> String {
        self.services
            .psql(&self.tenant.name, &self.tenant.name, sql)
    }

    pub fn try_sql(&self, sql: &str) -> Result<String, String> {
        self.services
            .try_psql(&self.tenant.name, &self.tenant.name, sql)
    }

    pub fn session(&self) -> Session {
        self.services.session(&self.tenant.name, &self.tenant.name)
    }

    pub fn backup(&self) -> PathBuf {
        let dump = self.tenant.dir.join("backup.dump");
        self.services.dump(&self.tenant.name, &dump);
        dump
    }

    pub fn dir(&self) -> &Path {
        &self.tenant.dir
    }

    pub fn log(&self) -> String {
        self.process.log()
    }

    pub fn resident(&self) -> super::resident::Resident {
        super::resident::Resident::of(self.process.id())
    }

    async fn serve(
        services: &'s Services,
        tenant: Tenant,
        config: ServerConfig,
        mut port: u16,
        owner: Option<String>,
    ) -> Result<Self, StartFailure> {
        let mut attempts = 0;
        loop {
            attempts += 1;
            let mut process = Process::spawn(
                xotero(services, &tenant, &config, port).arg("serve"),
                &tenant.dir.join("serve.log"),
            );
            match process
                .ready(Probe::Log("xotero listening"), START_TIMEOUT)
                .await
            {
                Ok(()) => {
                    return Ok(Server {
                        services,
                        tenant,
                        process,
                        port,
                        owner,
                    })
                }
                Err(NotReady::Exited(_))
                    if attempts < 5 && process.log().contains("Address already in use") =>
                {
                    port = free_port();
                }
                Err(NotReady::Exited(status)) => {
                    return Err(StartFailure::Exited {
                        status,
                        log: process.log(),
                    })
                }
                Err(NotReady::TimedOut) => {
                    return Err(StartFailure::TimedOut { log: process.log() })
                }
            }
        }
    }
}

pub struct StatementLogging<'s>(Server<'s>);

impl<'s> Deref for StatementLogging<'s> {
    type Target = Server<'s>;

    fn deref(&self) -> &Server<'s> {
        &self.0
    }
}

impl StatementLogging<'_> {
    pub async fn statements_during<T>(&self, request: impl Future<Output = T>) -> (T, Vec<String>) {
        const CONNECTION_SETUP: &str =
            "statement: SET statement_timeout = '30s'; SET lock_timeout = '10s'";

        let database = &self.0.tenant.name;
        let before = self.0.services.statements(database).len();
        let output = request.await;
        let mut statements = self.0.services.statements(database);
        statements.drain(..before);
        statements.retain(|statement| statement != CONNECTION_SETUP);
        (output, statements)
    }
}

pub struct Stopped<'s> {
    services: &'s Services,
    tenant: Tenant,
    port: u16,
    owner: Option<String>,
}

impl<'s> Stopped<'s> {
    pub async fn start(self, config: ServerConfig) -> Result<Server<'s>, StartFailure> {
        Server::serve(self.services, self.tenant, config, self.port, self.owner).await
    }

    pub async fn refused(&self, config: ServerConfig) -> Finished {
        let mut process = Process::spawn(
            xotero(self.services, &self.tenant, &config, free_port()).arg("serve"),
            &self.tenant.dir.join("serve.log"),
        );
        let status = process
            .wait(START_TIMEOUT)
            .await
            .unwrap_or_else(|| panic!("the server serves:\n{}", process.log()));
        Finished {
            status,
            log: process.log(),
        }
    }

    pub fn restore(&self, dump: &Path) {
        self.services.load(&self.tenant.name, dump);
    }

    pub async fn restore_elsewhere(&self, dump: &Path) -> Stopped<'s> {
        let tenant = self.services.tenant().await;
        self.services.load(&tenant.name, dump);
        Stopped {
            services: self.services,
            tenant,
            port: free_port(),
            owner: self.owner.clone(),
        }
    }

    pub fn spawn(&self, config: &ServerConfig, arguments: &[&str], answers: &str) -> Process {
        let answered = write(&self.tenant.dir, "answers", answers);
        let answered = std::fs::File::open(answered).expect("open the answers");
        Process::spawn_reading(
            xotero(self.services, &self.tenant, config, free_port()).args(arguments),
            answered.into(),
            &self.tenant.dir.join("commands.log"),
        )
    }

    pub async fn run(&self, arguments: &[&str]) -> Finished {
        finish(self.services, &self.tenant, arguments).await
    }

    pub async fn answer(&self, arguments: &[&str], answers: &str) -> Finished {
        finished(self.spawn(&ServerConfig::new(), arguments, answers)).await
    }

    pub fn bucket(&self) -> super::s3::Bucket {
        super::s3::Bucket::new(self.services.s3_endpoint(), &self.tenant.bucket)
    }

    pub fn sql(&self, sql: &str) -> String {
        self.services
            .psql(&self.tenant.name, &self.tenant.name, sql)
    }

    pub fn session(&self) -> Session {
        self.services.session(&self.tenant.name, &self.tenant.name)
    }
}

pub struct Finished {
    pub status: ExitStatus,
    pub log: String,
}

pub struct Uninitialized<'s> {
    services: &'s Services,
    tenant: Tenant,
}

impl<'s> Uninitialized<'s> {
    pub async fn new(services: &'s Services) -> Self {
        Self {
            services,
            tenant: services.tenant().await,
        }
    }

    pub fn dir(&self) -> &Path {
        &self.tenant.dir
    }

    pub async fn run<I, S>(&self, arguments: I) -> Finished
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        finish(self.services, &self.tenant, arguments).await
    }

    pub fn sql(&self, sql: &str) -> String {
        self.services
            .psql(&self.tenant.name, &self.tenant.name, sql)
    }

    pub async fn start(self, config: ServerConfig) -> Result<Server<'s>, StartFailure> {
        Server::serve(self.services, self.tenant, config, free_port(), None).await
    }
}

impl Server<'_> {
    pub async fn run<I, S>(&self, arguments: I) -> Finished
    where
        I: IntoIterator<Item = S>,
        S: AsRef<OsStr>,
    {
        finish(self.services, &self.tenant, arguments).await
    }
}

async fn finish<I, S>(services: &Services, tenant: &Tenant, arguments: I) -> Finished
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let config = ServerConfig::new();
    finished(Process::spawn(
        xotero(services, tenant, &config, free_port()).args(arguments),
        &tenant.dir.join("commands.log"),
    ))
    .await
}

async fn finished(mut process: Process) -> Finished {
    let status = process
        .wait(START_TIMEOUT)
        .await
        .unwrap_or_else(|| panic!("xotero command timed out:\n{}", process.log()));
    Finished {
        status,
        log: process.log(),
    }
}

async fn run(command: &mut Command, log: &Path) -> Result<String, StartFailure> {
    let mut process = Process::spawn(command, log);
    match process.wait(START_TIMEOUT).await {
        Some(status) if status.success() => Ok(process.log()),
        Some(status) => Err(StartFailure::Exited {
            status,
            log: process.log(),
        }),
        None => Err(StartFailure::TimedOut { log: process.log() }),
    }
}

fn xotero(services: &Services, tenant: &Tenant, config: &ServerConfig, port: u16) -> Command {
    let binary = std::env::var_os("XOTERO_BIN").expect("XOTERO_BIN names the xotero binary");
    let mut command = Command::new(binary);
    command
        .env_clear()
        .env("NO_COLOR", "1")
        .envs(config.env(services, tenant, port));
    if config.one_cpu {
        pin_to_one_cpu(&mut command, tenant.number);
    }
    command
}

fn pin_to_one_cpu(command: &mut Command, turn: usize) {
    let cpu = unsafe {
        let mut allowed: libc::cpu_set_t = std::mem::zeroed();
        let size = std::mem::size_of_val(&allowed);
        assert_eq!(
            libc::sched_getaffinity(0, size, &mut allowed),
            0,
            "read CPU affinity"
        );
        let allowed: Vec<usize> = (0..libc::CPU_SETSIZE as usize)
            .filter(|cpu| libc::CPU_ISSET(*cpu, &allowed))
            .collect();
        allowed[turn % allowed.len()]
    };
    unsafe {
        command.pre_exec(move || {
            let mut only: libc::cpu_set_t = std::mem::zeroed();
            libc::CPU_SET(cpu, &mut only);
            if libc::sched_setaffinity(0, std::mem::size_of_val(&only), &only) == 0 {
                Ok(())
            } else {
                Err(std::io::Error::last_os_error())
            }
        });
    }
}
