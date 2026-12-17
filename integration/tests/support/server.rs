use std::ffi::{OsStr, OsString};
use std::fmt;
use std::future::Future;
use std::ops::Deref;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitStatus};
use std::time::Duration;

use super::api::Api;
use super::ids::{ApiToken, LibraryId, LibraryVersion, UserId};
use super::process::{NotReady, Probe, Process};
use super::s3::Bucket;
use super::services::{
    free_port, Services, Session, Tenant, S3_ACCESS_KEY, S3_REGION, S3_SECRET_KEY,
};

pub const OWNER: UserId = UserId::new(101);
pub const OWNER_LIBRARY: LibraryId = LibraryId::new(11);
pub const OWNER_USERNAME: &str = "owner";
pub const OWNER_DISPLAY_NAME: &str = "Owner";
pub const OIDC_ISSUER: &str = "https://id.example.test";
pub const OIDC_SUBJECT: &str = "owner-subject";
const OWNER_INITIAL_PASSWORD: &str = "the owner starts with this password";
const START_TIMEOUT: Duration = Duration::from_secs(30);

pub struct ServerConfig {
    pub keys: Keys,
    pub presign_ttl: Option<u32>,
    pub s3_endpoint: Option<String>,
    pub database_socket_dir: Option<PathBuf>,
    pub database_pool_limits: Option<DatabasePoolLimits>,
    pub database_timeouts: Option<DatabaseTimeouts>,
    pub upload_timeout: Option<u32>,
    pub upload_concurrency: Option<u32>,
    pub request_body_budget_bytes: Option<usize>,
    pub send_stall_seconds: Option<u32>,
    pub streaming: bool,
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

pub enum Keys {
    None,
    Some(Recovery),
}

pub struct Recovery {
    pub owner: UserId,
    pub keys: NonEmpty<KeySpec>,
}

pub struct NonEmpty<T> {
    pub first: T,
    pub rest: Vec<T>,
}

pub struct KeySpec {
    pub access: Access,
    pub token: ApiToken,
}

pub enum Access {
    ReadWrite,
    ReadOnly,
}

impl ServerConfig {
    pub fn new(keys: Keys) -> Self {
        Self {
            keys,
            presign_ttl: None,
            s3_endpoint: None,
            database_socket_dir: None,
            database_pool_limits: None,
            database_timeouts: None,
            upload_timeout: None,
            upload_concurrency: None,
            request_body_budget_bytes: None,
            send_stall_seconds: None,
            streaming: false,
            ui_origins: None,
            public_url: None,
            one_cpu: false,
        }
    }

    pub fn owner_keys(first: KeySpec, rest: Vec<KeySpec>) -> Self {
        Self::new(Keys::Some(Recovery {
            owner: OWNER,
            keys: NonEmpty { first, rest },
        }))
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
            ("XOTERO_S3_REGION", S3_REGION.to_owned()),
            ("XOTERO_S3_BUCKET", tenant.name.clone()),
            ("XOTERO_S3_ACCESS_KEY", S3_ACCESS_KEY.to_owned()),
            ("XOTERO_S3_SECRET_KEY", S3_SECRET_KEY.to_owned()),
            ("XOTERO_S3_PATH_STYLE", "true".to_owned()),
        ];
        if let Some(ttl) = self.presign_ttl {
            env.push(("XOTERO_S3_PRESIGN_TTL", ttl.to_string()));
        }
        if let Some(seconds) = self.upload_timeout {
            env.push(("XOTERO_UPLOAD_TIMEOUT", seconds.to_string()));
        }
        if let Some(permits) = self.upload_concurrency {
            env.push(("XOTERO_UPLOAD_CONCURRENCY", permits.to_string()));
        }
        if let Some(bytes) = self.request_body_budget_bytes {
            env.push(("XOTERO_REQUEST_BODY_BUDGET_BYTES", bytes.to_string()));
        }
        if let Some(seconds) = self.send_stall_seconds {
            env.push(("XOTERO_SEND_STALL_TIMEOUT_SECONDS", seconds.to_string()));
        }
        if self.streaming {
            env.push(("XOTERO_STREAMING", "true".to_owned()));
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
        if let Keys::Some(recovery) = &self.keys {
            let keys = std::iter::once(&recovery.keys.first).chain(&recovery.keys.rest);
            let manifest = keys
                .enumerate()
                .map(|(index, key)| {
                    let role = match key.access {
                        Access::ReadWrite => "rw",
                        Access::ReadOnly => "ro",
                    };
                    let path = write(&tenant.dir, &format!("key-{index}"), key.token.as_str());
                    format!("{role}:{path}")
                })
                .collect::<Vec<_>>()
                .join(",");
            env.push(("XOTERO_KEYS", manifest));
            env.push(("XOTERO_RECOVERY_USER_ID", recovery.owner.to_string()));
        }
        env
    }
}

impl KeySpec {
    pub fn read_write(token: &ApiToken) -> Self {
        Self {
            access: Access::ReadWrite,
            token: token.clone(),
        }
    }

    pub fn read_only(token: &ApiToken) -> Self {
        Self {
            access: Access::ReadOnly,
            token: token.clone(),
        }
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
        services.psql(
            &tenant.name,
            &tenant.name,
            &format!(
                "alter table users alter column id restart with {OWNER};
                 alter table library alter column id restart with {OWNER_LIBRARY}"
            ),
        );
        let password = write(&tenant.dir, "owner-password", OWNER_INITIAL_PASSWORD);
        run(
            xotero(services, &tenant, &config, free_port())
                .args(["init", "--username", OWNER_USERNAME])
                .args(["--display-name", OWNER_DISPLAY_NAME])
                .args(["--password-file", &password])
                .args(["--oidc-issuer", OIDC_ISSUER, "--oidc-subject", OIDC_SUBJECT]),
            &log,
        )
        .await?;
        Self::serve(services, tenant, config, free_port()).await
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
        let Server {
            services,
            tenant,
            process,
            port,
        } = self;
        process.terminate().await;
        Stopped {
            services,
            tenant,
            port,
        }
    }

    pub async fn terminate(self) -> ExitStatus {
        self.process.terminate().await.status
    }

    pub fn api(&self) -> Api {
        Api::new(self.public_url())
    }

    pub fn pid(&self) -> u32 {
        self.process.id()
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

    pub fn dir(&self) -> &Path {
        &self.tenant.dir
    }

    pub fn log(&self) -> String {
        self.process.log()
    }

    pub fn bucket_name(&self) -> &str {
        &self.tenant.name
    }

    pub fn bucket(&self) -> Bucket {
        Bucket::new(self.services.s3_endpoint(), &self.tenant.name)
    }

    pub fn collect_garbage(&self, config: &ServerConfig) -> Process {
        Process::spawn(
            xotero(self.services, &self.tenant, config, self.port).args([
                "maintenance",
                "gc",
                "--once",
            ]),
            &self.tenant.dir.join("gc.log"),
        )
    }

    pub fn sql_errors(&self, sqlstate: &str) -> Vec<String> {
        self.services.sql_errors(&self.tenant.name, sqlstate)
    }

    pub fn library_version(&self, id: LibraryId) -> LibraryVersion {
        let version = self.sql(&format!("select version from library where id = {id}"));
        LibraryVersion::new(version.parse().expect("library version is an integer"))
    }

    async fn serve(
        services: &'s Services,
        tenant: Tenant,
        config: ServerConfig,
        mut port: u16,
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
}

pub struct Rejected {
    pub status: Option<ExitStatus>,
    pub log: Vec<u8>,
}

impl Rejected {
    pub fn contains(&self, needle: &[u8]) -> bool {
        self.log
            .windows(needle.len())
            .any(|window| window == needle)
    }
}

impl<'s> Stopped<'s> {
    pub fn dir(&self) -> &Path {
        &self.tenant.dir
    }

    pub async fn start(self, config: ServerConfig) -> Result<Server<'s>, StartFailure> {
        Server::serve(self.services, self.tenant, config, self.port).await
    }

    pub async fn serve_with(&self, overrides: &[(&str, Option<&OsStr>)]) -> Rejected {
        let config = ServerConfig::new(Keys::None);
        let mut env: Vec<(String, OsString)> = config
            .env(self.services, &self.tenant, self.port)
            .into_iter()
            .map(|(name, value)| (name.to_owned(), value.into()))
            .collect();
        for (name, value) in overrides {
            env.retain(|(existing, _)| existing != name);
            env.extend(value.map(|value| ((*name).to_owned(), value.to_owned())));
        }
        let binary = std::env::var_os("XOTERO_BIN").expect("XOTERO_BIN names the xotero binary");
        let mut command = Command::new(binary);
        command
            .env_clear()
            .env("NO_COLOR", "1")
            .envs(env)
            .arg("serve");
        let mut process = Process::spawn(&mut command, &self.tenant.dir.join("rejected.log"));
        let status = process.wait(Duration::from_secs(10)).await;
        Rejected {
            status,
            log: process.log_bytes(),
        }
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
        Server::serve(self.services, self.tenant, config, free_port()).await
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
    let config = ServerConfig::new(Keys::None);
    let mut process = Process::spawn(
        xotero(services, tenant, &config, free_port()).args(arguments),
        &tenant.dir.join("commands.log"),
    );
    let status = process
        .wait(START_TIMEOUT)
        .await
        .unwrap_or_else(|| panic!("xotero command timed out:\n{}", process.log()));
    Finished {
        status,
        log: process.log(),
    }
}

async fn run(command: &mut Command, log: &Path) -> Result<(), StartFailure> {
    let mut process = Process::spawn(command, log);
    match process.wait(START_TIMEOUT).await {
        Some(status) if status.success() => Ok(()),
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
        pin_to_one_cpu(&mut command);
    }
    command
}

fn pin_to_one_cpu(command: &mut Command) {
    let cpu = unsafe {
        let mut allowed: libc::cpu_set_t = std::mem::zeroed();
        let size = std::mem::size_of_val(&allowed);
        assert_eq!(
            libc::sched_getaffinity(0, size, &mut allowed),
            0,
            "read CPU affinity"
        );
        (0..libc::CPU_SETSIZE as usize)
            .find(|cpu| libc::CPU_ISSET(*cpu, &allowed))
            .expect("an allowed CPU")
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
