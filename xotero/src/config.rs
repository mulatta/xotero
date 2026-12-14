use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};

use hmac::digest::CtOutput;
use sha2::{Digest, Sha256};

use crate::domain::{Permissions, UserId};
use crate::s3;

#[derive(Clone)]
pub(crate) struct Config {
    pub(crate) recovery_keys: Option<RecoveryKeys>,
    pub(crate) login_kdf_key: Vec<u8>,
    pub(crate) bind: String,
    pub(crate) trusted_proxy_ip: Option<IpAddr>,
    /// Client-facing base URL (e.g. the reverse-proxy address). Used for the
    /// login and upload URLs handed to the client, which must be reachable by it
    /// — not the internal bind address. (Downloads use a pre-signed bucket URL.)
    pub(crate) public_url: String,
    pub(crate) canonical_public_url: String,
    pub(crate) api_origin: String,
    pub(crate) web_origin: String,
    pub(crate) ui_origins: Vec<String>,
    pub(crate) database_url: String,
    pub(crate) database_pool: DatabasePool,
    pub(crate) s3: s3::Config,
    pub(crate) upload_concurrency: usize,
    pub(crate) translation_addr: Option<SocketAddr>,
    pub(crate) streaming: bool,
    pub(crate) upload_parts: usize,
    pub(crate) upload_max_bytes: u64,
    pub(crate) upload_timeout: std::time::Duration,
    pub(crate) request_body_budget: usize,
}

pub(crate) struct RedirectUri {
    uri: String,
    origin: String,
}

impl RedirectUri {
    pub(crate) fn as_str(&self) -> &str {
        &self.uri
    }

    pub(crate) fn origin(&self) -> &str {
        &self.origin
    }
}

#[derive(Clone)]
pub(crate) struct DatabasePool {
    max_connections: u32,
    acquire_timeout_seconds: u32,
    statement_timeout_seconds: u32,
    lock_timeout_seconds: u32,
}

impl Default for DatabasePool {
    fn default() -> Self {
        Self {
            max_connections: 10,
            acquire_timeout_seconds: 30,
            statement_timeout_seconds: 30,
            lock_timeout_seconds: 10,
        }
    }
}

const POSTGRES_MAX_TIMEOUT_SECONDS: u32 = i32::MAX as u32 / 1000;

impl DatabasePool {
    fn from_env() -> Self {
        let defaults = Self::default();
        Self {
            max_connections: positive_env(
                "XOTERO_DB_POOL_MAX_CONNECTIONS",
                defaults.max_connections,
            ),
            acquire_timeout_seconds: positive_env(
                "XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS",
                defaults.acquire_timeout_seconds,
            ),
            statement_timeout_seconds: postgres_timeout_env(
                "XOTERO_DB_STATEMENT_TIMEOUT_SECONDS",
                defaults.statement_timeout_seconds,
            ),
            lock_timeout_seconds: postgres_timeout_env(
                "XOTERO_DB_LOCK_TIMEOUT_SECONDS",
                defaults.lock_timeout_seconds,
            ),
        }
    }

    pub(crate) async fn connect(&self, url: &str) -> sqlx::Result<sqlx::PgPool> {
        let options = url.parse::<sqlx::postgres::PgConnectOptions>()?;
        let deadlines = format!(
            "SET statement_timeout = '{}s'; SET lock_timeout = '{}s'",
            self.statement_timeout_seconds, self.lock_timeout_seconds
        );
        sqlx::postgres::PgPoolOptions::new()
            .max_connections(self.max_connections)
            .acquire_timeout(std::time::Duration::from_secs(u64::from(
                self.acquire_timeout_seconds,
            )))
            .after_connect(move |connection, _| {
                let deadlines = deadlines.clone();
                Box::pin(async move {
                    sqlx::Executor::execute(connection, sqlx::raw_sql(&deadlines)).await?;
                    Ok(())
                })
            })
            .connect_with(options)
            .await
    }
}

fn postgres_timeout_env(name: &str, default: u32) -> u32 {
    let seconds = positive_env(name, default);
    assert!(
        seconds <= POSTGRES_MAX_TIMEOUT_SECONDS,
        "{name} must be at most {POSTGRES_MAX_TIMEOUT_SECONDS}"
    );
    seconds
}

#[derive(Clone)]
pub(crate) struct RecoveryKeys {
    owner: UserId,
    keys: HashMap<[u8; 32], Permissions>,
}

impl RecoveryKeys {
    fn from_config(
        keys: HashMap<[u8; 32], Permissions>,
        owner: Option<&str>,
    ) -> Result<Option<Self>, &'static str> {
        if keys.is_empty() {
            return Ok(None);
        }
        let owner = owner
            .and_then(|id| id.parse().ok())
            .and_then(UserId::new)
            .ok_or(
            "XOTERO_RECOVERY_USER_ID must be a positive user ID when recovery keys are configured",
        )?;
        Ok(Some(Self { owner, keys }))
    }
}

impl Config {
    pub(crate) fn link_bases(&self) -> crate::envelope::LinkBases<'_> {
        crate::envelope::LinkBases {
            api: &self.public_url,
            web: &self.web_origin,
        }
    }

    pub(crate) fn redirect_uri(&self, value: &str) -> Option<RedirectUri> {
        if self.api_origin.starts_with("https://")
            && value.strip_prefix(self.api_origin.as_str())
                == Some(crate::handlers::pages::ACCOUNT_PATH)
        {
            return Some(RedirectUri {
                uri: value.to_owned(),
                origin: self.api_origin.clone(),
            });
        }
        redirect_uri(&self.ui_origins, value)
    }

    pub(crate) fn separate_web_origin(&self) -> bool {
        self.api_origin != self.web_origin
    }

    pub(crate) fn recovery_permissions(&self, digest: &[u8]) -> Option<Permissions> {
        self.recovery_grant(digest)
            .map(|(_, permissions)| permissions)
    }

    pub(crate) fn recovery_grant(&self, digest: &[u8]) -> Option<(UserId, Permissions)> {
        let keys = self.recovery_keys.as_ref()?;
        let permissions = recovery_permissions(&keys.keys, digest)?;
        Some((keys.owner, permissions))
    }

    pub(crate) fn from_env() -> Self {
        let recovery_keys = RecoveryKeys::from_config(
            load_keys(),
            std::env::var("XOTERO_RECOVERY_USER_ID").ok().as_deref(),
        )
        .unwrap_or_else(|error| panic!("{error}"));
        let bind = std::env::var("XOTERO_BIND").unwrap_or_else(|_| "127.0.0.1:8189".into());
        let bind_address: std::net::SocketAddr =
            bind.parse().expect("XOTERO_BIND must be a socket address");
        assert!(
            bind_address.ip().is_loopback(),
            "XOTERO_BIND must be loopback"
        );
        let trusted_proxy_ip = match std::env::var("XOTERO_TRUSTED_PROXY_IP") {
            Ok(value) => Some(
                value.parse::<IpAddr>().ok()
                    .filter(|ip| ip.is_loopback() && ip.is_ipv4() == bind_address.is_ipv4())
                    .expect("XOTERO_TRUSTED_PROXY_IP must be a loopback IP in the XOTERO_BIND address family"),
            ),
            Err(std::env::VarError::NotPresent) => None,
            Err(_) => panic!("invalid XOTERO_TRUSTED_PROXY_IP"),
        };
        let public_url =
            std::env::var("XOTERO_PUBLIC_URL").unwrap_or_else(|_| format!("http://{bind}"));
        let api_origin =
            configured_web_origin(&public_url).unwrap_or_else(|error| panic!("{error}"));
        let web_origin = match std::env::var("XOTERO_WEB_LIBRARY_ORIGIN") {
            Ok(value) => {
                web_library_origin(&value, &api_origin).unwrap_or_else(|error| panic!("{error}"))
            }
            Err(std::env::VarError::NotPresent) => api_origin.clone(),
            Err(_) => panic!("invalid XOTERO_WEB_LIBRARY_ORIGIN"),
        };
        let ui_origins = match std::env::var("XOTERO_UI_ORIGINS") {
            Ok(value) => ui_origins(&value).unwrap_or_else(|error| panic!("{error}")),
            Err(std::env::VarError::NotPresent) => Vec::new(),
            Err(_) => panic!("invalid XOTERO_UI_ORIGINS"),
        };
        let translation_addr = match std::env::var("XOTERO_TRANSLATION_ADDR") {
            Ok(value) => {
                Some(translation_address(&value).unwrap_or_else(|error| panic!("{error}")))
            }
            Err(std::env::VarError::NotPresent) => None,
            Err(_) => panic!("invalid XOTERO_TRANSLATION_ADDR"),
        };
        Self {
            recovery_keys,
            login_kdf_key: load_login_kdf_key(),
            canonical_public_url: public_url.trim_end_matches('/').to_owned(),
            public_url,
            translation_addr,
            streaming: match std::env::var("XOTERO_STREAMING").as_deref() {
                Ok("true") => true,
                Ok("false") | Err(std::env::VarError::NotPresent) => false,
                _ => panic!("XOTERO_STREAMING must be true or false"),
            },
            api_origin,
            web_origin,
            ui_origins,
            bind,
            trusted_proxy_ip,
            database_url: database_url(),
            database_pool: DatabasePool::from_env(),
            s3: load_s3(),
            upload_concurrency: positive_env("XOTERO_UPLOAD_CONCURRENCY", 4),
            upload_parts: positive_env("XOTERO_UPLOAD_PARTS", 2),
            upload_max_bytes: positive_env("XOTERO_UPLOAD_MAX_BYTES", 256 * 1024 * 1024),
            upload_timeout: std::time::Duration::from_secs(positive_env(
                "XOTERO_UPLOAD_TIMEOUT",
                300,
            )),
            request_body_budget: request_body_budget(),
        }
    }
}

fn request_body_budget() -> usize {
    let name = "XOTERO_REQUEST_BODY_BUDGET_BYTES";
    let bytes = positive_env(name, 1024 * 1024 * 1024);
    let body_and_decoded = 2 * crate::http::middleware::MAX_BODY;
    assert!(
        (body_and_decoded..=tokio::sync::Semaphore::MAX_PERMITS).contains(&bytes),
        "{name} must be from {body_and_decoded} to {} bytes",
        tokio::sync::Semaphore::MAX_PERMITS
    );
    bytes
}

pub(crate) fn database_url() -> String {
    std::env::var("XOTERO_DATABASE_URL").unwrap_or_else(|_| "postgres://localhost/xotero".into())
}

fn translation_address(value: &str) -> Result<SocketAddr, &'static str> {
    value
        .parse::<SocketAddr>()
        .ok()
        .filter(|address| address.ip().is_loopback() && address.port() != 0)
        .ok_or("XOTERO_TRANSLATION_ADDR must be a loopback socket address")
}

fn https_origin(value: &str) -> Option<String> {
    let (_, authority) = value.strip_suffix('/').unwrap_or(value).split_once("://")?;
    if authority.contains(['/', '?', '#']) {
        return None;
    }
    configured_web_origin(value)
        .ok()
        .filter(|origin| origin.starts_with("https://"))
}

fn web_library_origin(value: &str, api_origin: &str) -> Result<String, &'static str> {
    let error = "XOTERO_WEB_LIBRARY_ORIGIN must be an HTTPS origin and public URL must use HTTPS";
    if !api_origin.starts_with("https://") {
        return Err(error);
    }
    https_origin(value).ok_or(error)
}

fn redirect_uri(ui_origins: &[String], value: &str) -> Option<RedirectUri> {
    if value.contains('#') {
        return None;
    }
    let origin = configured_web_origin(value).ok()?;
    ui_origins.contains(&origin).then(|| RedirectUri {
        uri: value.to_owned(),
        origin,
    })
}

fn ui_origins(value: &str) -> Result<Vec<String>, &'static str> {
    value
        .split(',')
        .map(|entry| {
            https_origin(entry)
                .ok_or("XOTERO_UI_ORIGINS must list HTTPS origins separated by commas")
        })
        .collect()
}

fn configured_web_origin(value: &str) -> Result<String, &'static str> {
    let uri: axum::http::Uri = value.parse().map_err(|_| "invalid XOTERO_PUBLIC_URL")?;
    let scheme = uri
        .scheme_str()
        .ok_or("XOTERO_PUBLIC_URL needs a scheme")?
        .to_ascii_lowercase();
    if !matches!(scheme.as_str(), "http" | "https") {
        return Err("XOTERO_PUBLIC_URL needs HTTP(S)");
    }
    let authority = uri
        .authority()
        .ok_or("XOTERO_PUBLIC_URL needs an authority")?;
    if authority.as_str().contains('@') {
        return Err("XOTERO_PUBLIC_URL cannot contain credentials");
    }
    let host = authority.host();
    let suffix = authority
        .as_str()
        .strip_prefix(host)
        .ok_or("invalid XOTERO_PUBLIC_URL authority")?;
    let port = if suffix.is_empty() {
        None
    } else {
        let digits = suffix
            .strip_prefix(':')
            .filter(|digits| !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
            .ok_or("invalid XOTERO_PUBLIC_URL port")?;
        Some(
            digits
                .parse::<u16>()
                .map_err(|_| "invalid XOTERO_PUBLIC_URL port")?,
        )
    };
    let host = if let Some(literal) = host.strip_prefix('[').and_then(|v| v.strip_suffix(']')) {
        let address = literal
            .parse::<std::net::Ipv6Addr>()
            .map_err(|_| "XOTERO_PUBLIC_URL needs a valid IPv6 literal")?;
        if address.to_ipv4_mapped().is_some() {
            // Browser URL serialization uses hexadecimal even for mapped IPv4;
            // std Display instead emits a dotted-decimal tail for this case.
            let segments = address.segments();
            format!("[::ffff:{:x}:{:x}]", segments[6], segments[7])
        } else {
            format!("[{address}]")
        }
    } else {
        if host.is_empty()
            || !host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
        {
            return Err("XOTERO_PUBLIC_URL needs an ASCII hostname or IP literal");
        }
        let host = host.to_ascii_lowercase();
        match host.parse::<std::net::Ipv4Addr>() {
            Ok(address) => address.to_string(),
            Err(_) => {
                let last = host
                    .trim_end_matches('.')
                    .rsplit('.')
                    .next()
                    .unwrap_or_default();
                if last.bytes().all(|b| b.is_ascii_digit())
                    || last
                        .strip_prefix("0x")
                        .is_some_and(|digits| digits.bytes().all(|b| b.is_ascii_hexdigit()))
                {
                    return Err("XOTERO_PUBLIC_URL IPv4 must use canonical dotted decimal");
                }
                host
            }
        }
    };
    match (scheme.as_str(), port) {
        ("http", Some(80)) | ("https", Some(443)) | (_, None) => Ok(format!("{scheme}://{host}")),
        (_, Some(port)) => Ok(format!("{scheme}://{host}:{port}")),
    }
}

fn positive_env<T>(name: &str, default: T) -> T
where
    T: std::str::FromStr + Default + PartialOrd,
{
    match std::env::var(name) {
        Ok(value) => value
            .parse()
            .ok()
            .filter(|value| *value > T::default())
            .unwrap_or_else(|| panic!("{name} must be a positive integer")),
        Err(std::env::VarError::NotPresent) => default,
        Err(std::env::VarError::NotUnicode(_)) => panic!("{name} must be Unicode"),
    }
}

/// Build the digest→access map from secret files. `XOTERO_KEYS` is a
/// comma-separated list of `<role>:<path>` entries (`rw`/`ro`), each path a
/// single-line token (a sops-nix secret exposed via systemd LoadCredential).
fn load_keys() -> HashMap<[u8; 32], Permissions> {
    load_keys_from(
        |name| std::env::var_os(name),
        |path| std::fs::read_to_string(path),
    )
    .unwrap_or_else(|error| panic!("{error}"))
}

fn recovery_permissions(
    keys: &HashMap<[u8; 32], Permissions>,
    digest: &[u8],
) -> Option<Permissions> {
    let digest: [u8; 32] = digest.try_into().ok()?;
    let digest = CtOutput::<Sha256>::new(digest.into());
    keys.iter().find_map(|(key, permissions)| {
        (CtOutput::<Sha256>::new((*key).into()) == digest).then_some(*permissions)
    })
}

fn load_keys_from(
    env: impl Fn(&str) -> Option<std::ffi::OsString>,
    read: impl Fn(&str) -> std::io::Result<String>,
) -> Result<HashMap<[u8; 32], Permissions>, &'static str> {
    let read_token = |path: &str| {
        if path.is_empty() {
            return Err("recovery key file path must be nonempty");
        }
        let value = read(path).map_err(|_| "cannot read recovery key file as UTF-8")?;
        let token = value.trim();
        if token.is_empty() || token.contains(['\r', '\n']) {
            return Err("recovery key file must contain one nonempty token");
        }
        Ok(token.to_owned())
    };
    let mut keys = HashMap::new();
    let mut insert = |token: &str, write| {
        if token.trim().is_empty() {
            return Err("recovery token must be nonempty");
        }
        let digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
        let permissions = Permissions::recovery(write);
        if recovery_permissions(&keys, &digest).is_some_and(|existing| existing != permissions) {
            return Err("recovery token has conflicting roles");
        }
        keys.insert(digest, permissions);
        Ok(())
    };
    if let Some(manifest) = env("XOTERO_KEYS") {
        let manifest = manifest.to_str().ok_or("XOTERO_KEYS must be Unicode")?;
        for entry in manifest.split(',') {
            let (role, path) = entry
                .split_once(':')
                .ok_or("XOTERO_KEYS requires nonempty role:path entries")?;
            let write = match role {
                "rw" => true,
                "ro" => false,
                _ => return Err("XOTERO_KEYS role must be exactly rw or ro"),
            };
            insert(&read_token(path)?, write)?;
        }
    }
    Ok(keys)
}

fn load_login_kdf_key() -> Vec<u8> {
    let path = std::env::var("XOTERO_LOGIN_KDF_KEY_FILE")
        .expect("XOTERO_LOGIN_KDF_KEY_FILE must point to a stable login KDF credential");
    let mut key =
        std::fs::read(&path).unwrap_or_else(|error| panic!("read login KDF key {path}: {error}"));
    while matches!(key.last(), Some(b'\n' | b'\r')) {
        key.pop();
    }
    assert!(
        key.len() >= 32,
        "login KDF credential must contain at least 32 bytes"
    );
    key
}

/// Object storage settings from the environment. The access/secret keys prefer
/// a file (`*_FILE`, a systemd credential) over the raw env var, which is
/// visible in /proc — the same precedence as the API keys. `path_style` defaults
/// on (required by RustFS/MinIO, accepted by R2); `region` defaults to `auto`
/// (R2 ignores it). Defaults target a local RustFS for development.
fn load_s3() -> s3::Config {
    let from_file_or_env = |file: &str, var: &str| {
        std::env::var(file)
            .ok()
            .map(|path| {
                std::fs::read_to_string(&path)
                    .unwrap_or_else(|e| panic!("read S3 key file {path}: {e}"))
                    .trim()
                    .to_string()
            })
            .or_else(|| std::env::var(var).ok())
            .unwrap_or_default()
    };
    s3::Config {
        endpoint: std::env::var("XOTERO_S3_ENDPOINT")
            .unwrap_or_else(|_| "http://127.0.0.1:9000".into()),
        region: std::env::var("XOTERO_S3_REGION").unwrap_or_else(|_| "auto".into()),
        bucket: std::env::var("XOTERO_S3_BUCKET").unwrap_or_else(|_| "zotero".into()),
        access_key: from_file_or_env("XOTERO_S3_ACCESS_KEY_FILE", "XOTERO_S3_ACCESS_KEY"),
        secret_key: from_file_or_env("XOTERO_S3_SECRET_KEY_FILE", "XOTERO_S3_SECRET_KEY"),
        path_style: std::env::var("XOTERO_S3_PATH_STYLE")
            .map(|v| v != "false")
            .unwrap_or(true),
        presign_ttl: std::env::var("XOTERO_S3_PRESIGN_TTL")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(300),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Output};

    #[test]
    fn separate_ui_requires_an_https_origin() {
        let api = "https://api.example.test";
        assert_eq!(
            web_library_origin("https://UI.example.test:443/", api).unwrap(),
            "https://ui.example.test"
        );
        for url in [
            "*",
            "null",
            "http://ui.example.test",
            "https://user@ui.example.test",
            "https://ui.example.test/path",
            "https://ui.example.test/?q=1",
            "https://ui.example.test#fragment",
        ] {
            assert!(web_library_origin(url, api).is_err(), "{url}");
        }
        assert!(web_library_origin("https://ui.example.test", "http://api.example.test").is_err());
    }

    #[test]
    fn ui_origins_are_https_origins_and_admit_their_redirects() {
        let origins =
            ui_origins("https://UI.example.test:443/,https://other.example.test:8443").unwrap();
        assert_eq!(
            origins,
            ["https://ui.example.test", "https://other.example.test:8443"]
        );
        for value in [
            "",
            "https://ui.example.test,",
            "http://ui.example.test",
            "https://ui.example.test/path",
            "https://ui.example.test #",
            "https://user@ui.example.test",
            "*",
        ] {
            assert!(ui_origins(value).is_err(), "{value}");
        }
        let admitted = redirect_uri(&origins, "https://ui.example.test/callback?x=1").unwrap();
        assert_eq!(admitted.as_str(), "https://ui.example.test/callback?x=1");
        assert_eq!(admitted.origin(), "https://ui.example.test");
        for refused in [
            "https://ui.example.test/callback#x",
            "http://ui.example.test/callback",
            "https://ui.example.test:8443/callback",
            "https://evil.example.test/callback",
            "https://user@ui.example.test/callback",
            "/callback",
        ] {
            assert!(redirect_uri(&origins, refused).is_none(), "{refused}");
        }
    }

    #[test]
    fn translation_only_accepts_loopback_socket_addresses() {
        for value in ["127.0.0.1:1969", "[::1]:1969"] {
            assert!(translation_address(value).is_ok(), "{value}");
        }
        for value in [
            "127.0.0.1:0",
            "http://127.0.0.1:1969",
            "localhost:1969",
            "192.0.2.1:1969",
            "0.0.0.0:1969",
        ] {
            assert!(translation_address(value).is_err(), "{value}");
        }
    }

    #[test]
    fn web_origin_matches_browser_serialization() {
        for (configured, expected) in [
            (
                "https://LIBRARY.EXAMPLE.TEST:443/library/",
                "https://library.example.test",
            ),
            (
                "http://LIBRARY.EXAMPLE.TEST:80/",
                "http://library.example.test",
            ),
            (
                "https://library.example.test",
                "https://library.example.test",
            ),
            (
                "https://LIBRARY.EXAMPLE.TEST:8443/path",
                "https://library.example.test:8443",
            ),
            (
                "https://[2001:0DB8:0:0:0:0:0:1]:443/path",
                "https://[2001:db8::1]",
            ),
            ("http://[2001:db8::1]:80/", "http://[2001:db8::1]"),
            ("https://[2001:db8::1]:8443/", "https://[2001:db8::1]:8443"),
            (
                "https://[::ffff:192.0.2.1]:443/",
                "https://[::ffff:c000:201]",
            ),
            ("https://[::192.0.2.1]/", "https://[::c000:201]"),
            ("http://127.0.0.1:80/", "http://127.0.0.1"),
            ("https://127.0.0.1:8189/", "https://127.0.0.1:8189"),
        ] {
            assert_eq!(
                configured_web_origin(configured),
                Ok(expected.to_owned()),
                "{configured}"
            );
        }
    }

    #[test]
    fn web_origin_rejects_unsupported_authority() {
        for value in [
            "https://user:secret@example.test/",
            "https://example.test:/",
            "https://example.test:abc/",
            "https://example.test:65536/",
            "https://[not-ipv6]/",
            "https://[fe80::1%25eth0]/",
            "https://example.test:+443/",
            "https://example%2etest/",
            "https://127.1/",
            "https://0x7f000001/",
            "https://0177.0.0.1/",
        ] {
            assert!(configured_web_origin(value).is_err(), "{value}");
        }
    }

    fn key_loader_child(input: Option<(&str, &std::ffi::OsStr)>) -> Output {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "config::tests::key_loader_subprocess",
                "--nocapture",
            ])
            .env_clear()
            .env("XOTERO_CONFIG_TEST", "1");
        if let Some((name, value)) = input {
            command.env(name, value);
        }
        command.output().unwrap()
    }

    #[test]
    fn key_loader_subprocess() {
        if std::env::var_os("XOTERO_CONFIG_TEST").is_none() {
            return;
        }
        let keys = load_keys();
        DatabasePool::from_env();
        request_body_budget();
        for name in [
            "XOTERO_UPLOAD_CONCURRENCY",
            "XOTERO_UPLOAD_PARTS",
            "XOTERO_UPLOAD_MAX_BYTES",
            "XOTERO_UPLOAD_TIMEOUT",
        ] {
            positive_env::<usize>(name, 1);
        }
        if std::env::var_os("XOTERO_KEYS").is_none() {
            assert!(keys.is_empty());
        }
    }

    #[test]
    fn database_pool_rejects_invalid_bounds() {
        for name in [
            "XOTERO_DB_POOL_MAX_CONNECTIONS",
            "XOTERO_DB_POOL_ACQUIRE_TIMEOUT_SECONDS",
            "XOTERO_DB_STATEMENT_TIMEOUT_SECONDS",
            "XOTERO_DB_LOCK_TIMEOUT_SECONDS",
        ] {
            for value in ["0", "-1", "", "invalid", "4294967296"] {
                let result = key_loader_child(Some((name, value.as_ref())));
                assert!(!result.status.success(), "{name} accepted {value:?}");
            }
            assert!(key_loader_child(Some((name, "1".as_ref())))
                .status
                .success());
        }
        for name in [
            "XOTERO_DB_STATEMENT_TIMEOUT_SECONDS",
            "XOTERO_DB_LOCK_TIMEOUT_SECONDS",
        ] {
            let largest = key_loader_child(Some((name, "2147483".as_ref())));
            assert!(largest.status.success(), "{name} rejected 2147483");
            let overflow = key_loader_child(Some((name, "2147484".as_ref())));
            assert!(!overflow.status.success(), "{name} accepted 2147484");
        }
    }

    #[test]
    fn upload_bounds_reject_zero_negative_malformed_and_overflow() {
        for name in [
            "XOTERO_UPLOAD_CONCURRENCY",
            "XOTERO_UPLOAD_PARTS",
            "XOTERO_UPLOAD_MAX_BYTES",
            "XOTERO_UPLOAD_TIMEOUT",
        ] {
            for value in ["0", "-1", "", "invalid", "18446744073709551616"] {
                let result = key_loader_child(Some((name, value.as_ref())));
                assert!(!result.status.success(), "{name} accepted {value:?}");
            }
            assert!(key_loader_child(Some((name, "1".as_ref())))
                .status
                .success());
        }
    }

    #[test]
    fn request_body_budget_holds_the_largest_body_and_its_decoded_copy() {
        let name = "XOTERO_REQUEST_BODY_BUDGET_BYTES";
        let floor = 2 * crate::http::middleware::MAX_BODY;
        let below = (floor - 1).to_string();
        let above = (tokio::sync::Semaphore::MAX_PERMITS + 1).to_string();
        for value in ["0", "-1", "", "invalid", below.as_str(), above.as_str()] {
            let result = key_loader_child(Some((name, value.as_ref())));
            assert!(!result.status.success(), "{name} accepted {value:?}");
        }
        assert!(key_loader_child(Some((name, floor.to_string().as_ref())))
            .status
            .success());
    }

    #[test]
    fn absent_recovery_sources_do_not_create_a_key() {
        let result = key_loader_child(None);
        assert!(result.status.success(), "implicit recovery key remains");
    }

    #[test]
    fn explicit_empty_manifest_is_rejected() {
        let result = key_loader_child(Some(("XOTERO_KEYS", std::ffi::OsStr::new(""))));
        assert!(!result.status.success(), "empty manifest accepted");
    }

    #[test]
    fn malformed_manifests_are_rejected_without_echoing_input() {
        for manifest in [
            ",",
            "rw:/dev/null,",
            ",rw:/dev/null",
            "rw:/dev/null,,ro:/dev/null",
            "admin:/dev/null",
            "RW:/dev/null",
            "rw:/dev/null",
            "MANIFEST_SECRET_MARKER_83",
        ] {
            let result = key_loader_child(Some(("XOTERO_KEYS", manifest.as_ref())));
            assert!(!result.status.success(), "invalid manifest accepted");
            assert!(!String::from_utf8_lossy(&result.stderr).contains("MANIFEST_SECRET_MARKER_83"));
        }
    }

    #[cfg(unix)]
    #[test]
    fn non_unicode_manifest_is_rejected() {
        use std::os::unix::ffi::OsStrExt;
        let result = key_loader_child(Some(("XOTERO_KEYS", std::ffi::OsStr::from_bytes(b"\xff"))));
        assert!(!result.status.success(), "manifest ignored invalid Unicode");
    }

    fn parse(
        manifest: Option<&str>,
        file: Option<&str>,
        token: Option<&str>,
    ) -> Result<HashMap<[u8; 32], Permissions>, &'static str> {
        load_keys_from(
            |name| {
                match name {
                    "XOTERO_KEYS" => manifest,
                    "XOTERO_API_KEY_FILE" => file,
                    "XOTERO_API_KEY" => token,
                    _ => unreachable!(),
                }
                .map(Into::into)
            },
            |path| match path {
                "rw" | "same" => Ok("RECOVERY_RW_MARKER_417\n".into()),
                "ro" => Ok("RECOVERY_RO_MARKER_628\r\n".into()),
                "blank" => Ok(" \t\r\n".into()),
                "multiline" => Ok("first\nsecond\n".into()),
                _ => Err(std::io::ErrorKind::NotFound.into()),
            },
        )
    }

    #[test]
    fn file_tokens_retain_only_digests_and_exact_permissions() {
        let keys = parse(Some("rw:rw,ro:ro,rw:same"), None, None).unwrap();
        assert_eq!(keys.len(), 2);
        for (token, write) in [
            ("RECOVERY_RW_MARKER_417", true),
            ("RECOVERY_RO_MARKER_628", false),
        ] {
            let digest: [u8; 32] = Sha256::digest(token.as_bytes()).into();
            assert_eq!(keys[&digest], Permissions::recovery(write));
            assert_eq!(
                recovery_permissions(&keys, &digest),
                Some(Permissions::recovery(write))
            );
            for offset in [0, 16, 31] {
                let mut wrong = digest;
                wrong[offset] ^= 1;
                assert_eq!(recovery_permissions(&keys, &wrong), None);
            }
        }
        for length in [0, 31, 33] {
            assert_eq!(recovery_permissions(&keys, &vec![0; length]), None);
        }
    }

    #[test]
    fn configured_recovery_keys_require_an_explicit_owner() {
        let keys = parse(Some("rw:rw"), None, None).unwrap();
        for invalid in [None, Some(""), Some("0"), Some("-1"), Some("wrong")] {
            assert!(RecoveryKeys::from_config(keys.clone(), invalid).is_err());
        }
        let recovered = RecoveryKeys::from_config(keys, Some("202"))
            .unwrap()
            .unwrap();
        assert_eq!(recovered.owner, UserId::new(202).unwrap());
        assert!(RecoveryKeys::from_config(HashMap::new(), Some("202"))
            .unwrap()
            .is_none());
    }

    #[test]
    fn duplicate_role_conflicts_fail_in_both_orders() {
        for manifest in ["rw:rw,ro:same", "ro:same,rw:rw"] {
            let result = parse(Some(manifest), None, None);
            assert!(result.is_err());
        }
    }

    #[test]
    fn obsolete_key_variables_do_not_supply_or_override_recovery_keys() {
        assert!(parse(None, Some("rw"), Some("token")).unwrap().is_empty());
        assert_eq!(
            parse(Some("ro:ro"), Some("rw"), Some("token")).unwrap(),
            parse(Some("ro:ro"), None, None).unwrap()
        );
    }
}
