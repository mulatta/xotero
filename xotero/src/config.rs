use crate::limits::MIB;
use crate::s3;

#[derive(Clone)]
pub(crate) struct Config {
    pub(crate) bind: String,
    pub(crate) api_origin: String,
    pub(crate) ui_origins: Vec<String>,
    pub(crate) database_url: String,
    pub(crate) database_pool: DatabasePool,
    pub(crate) s3: s3::Config,
    pub(crate) upload_timeout: std::time::Duration,
    pub(crate) memory_room: usize,
    pub(crate) send_stall_timeout: std::time::Duration,
    pub(crate) translation: Translation,
}

#[derive(Clone)]
pub(crate) struct Translation {
    pub(crate) lookup_socket: Option<std::path::PathBuf>,
    pub(crate) files_socket: Option<std::path::PathBuf>,
    pub(crate) timeout: std::time::Duration,
}

pub(crate) struct RedirectUri {
    uri: String,
    origin: String,
    account_page: bool,
}

impl RedirectUri {
    pub(crate) fn as_str(&self) -> &str {
        &self.uri
    }

    pub(crate) fn origin(&self) -> &str {
        &self.origin
    }

    pub(crate) fn may_store_a_copy(&self) -> bool {
        !self.account_page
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

const DEFAULT_MEMORY: usize = 512 * MIB;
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
            .after_release(|connection, _| {
                Box::pin(async move {
                    sqlx::Connection::flush(connection).await?;
                    sqlx::Connection::shrink_buffers(connection);
                    Ok(true)
                })
            })
            .after_connect(move |connection, _| {
                let deadlines = deadlines.clone();
                Box::pin(async move {
                    sqlx::Executor::execute(
                        connection,
                        sqlx::raw_sql(sqlx::AssertSqlSafe(deadlines)),
                    )
                    .await?;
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

impl Config {
    pub(crate) fn redirect_uri(&self, value: &str) -> Option<RedirectUri> {
        if self.api_origin.starts_with("https://")
            && value.strip_prefix(self.api_origin.as_str())
                == Some(crate::handlers::pages::ACCOUNT_PATH)
        {
            return Some(RedirectUri {
                uri: value.to_owned(),
                origin: self.api_origin.clone(),
                account_page: true,
            });
        }
        redirect_uri(&self.ui_origins, value)
    }

    pub(crate) fn from_env() -> Self {
        let bind = std::env::var("XOTERO_BIND").unwrap_or_else(|_| "127.0.0.1:8189".into());
        let bind_address: std::net::SocketAddr =
            bind.parse().expect("XOTERO_BIND must be a socket address");
        assert!(
            bind_address.ip().is_loopback(),
            "XOTERO_BIND must be loopback"
        );
        let public_url =
            std::env::var("XOTERO_PUBLIC_URL").unwrap_or_else(|_| format!("http://{bind}"));
        let api_origin =
            configured_web_origin(&public_url).unwrap_or_else(|error| panic!("{error}"));
        let ui_origins = match std::env::var("XOTERO_UI_ORIGINS") {
            Ok(value) => ui_origins(&value).unwrap_or_else(|error| panic!("{error}")),
            Err(std::env::VarError::NotPresent) => Vec::new(),
            Err(_) => panic!("invalid XOTERO_UI_ORIGINS"),
        };
        let database_pool = DatabasePool::from_env();
        Self {
            api_origin,
            ui_origins,
            bind,
            database_url: database_url(),
            memory_room: memory_room(&database_pool),
            database_pool,
            s3: load_s3(),
            upload_timeout: std::time::Duration::from_secs(positive_env(
                "XOTERO_UPLOAD_TIMEOUT",
                300,
            )),
            send_stall_timeout: std::time::Duration::from_secs(positive_env(
                "XOTERO_SEND_STALL_TIMEOUT_SECONDS",
                300,
            )),
            translation: Translation {
                lookup_socket: socket_env("XOTERO_TRANSLATION_LOOKUP_SOCKET"),
                files_socket: socket_env("XOTERO_TRANSLATION_FILES_SOCKET"),
                timeout: std::time::Duration::from_secs(positive_env(
                    "XOTERO_TRANSLATION_TIMEOUT_SECONDS",
                    30,
                )),
            },
        }
    }
}

fn socket_env(name: &str) -> Option<std::path::PathBuf> {
    match std::env::var(name) {
        Ok(value) => {
            Some(socket_path(&value).unwrap_or_else(|| panic!("{name} must be an absolute path")))
        }
        Err(std::env::VarError::NotPresent) => None,
        Err(std::env::VarError::NotUnicode(_)) => panic!("{name} must be Unicode"),
    }
}

fn socket_path(value: &str) -> Option<std::path::PathBuf> {
    let path = std::path::PathBuf::from(value);
    path.is_absolute().then_some(path)
}

fn memory_room(pool: &DatabasePool) -> usize {
    let total = positive_env("XOTERO_MEMORY_BYTES", DEFAULT_MEMORY);
    crate::memory::room(total, pool.max_connections as usize).unwrap_or_else(|error| {
        eprintln!("{error}");
        std::process::exit(78);
    })
}

pub(crate) fn database_url() -> String {
    std::env::var("XOTERO_DATABASE_URL").unwrap_or_else(|_| "postgres://localhost/xotero".into())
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

pub(crate) fn redirect_uri(ui_origins: &[String], value: &str) -> Option<RedirectUri> {
    if value.contains('#') {
        return None;
    }
    let origin = configured_web_origin(value).ok()?;
    ui_origins.contains(&origin).then(|| RedirectUri {
        uri: value.to_owned(),
        origin,
        account_page: false,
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

/// Object storage settings from the environment. The access/secret keys prefer
/// a file (`*_FILE`, a systemd credential) over the raw env var, which is
/// visible in /proc. `path_style` defaults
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
        bucket: std::env::var("XOTERO_S3_BUCKET").unwrap_or_else(|_| "xotero".into()),
        access_key: from_file_or_env("XOTERO_S3_ACCESS_KEY_FILE", "XOTERO_S3_ACCESS_KEY"),
        secret_key: from_file_or_env("XOTERO_S3_SECRET_KEY_FILE", "XOTERO_S3_SECRET_KEY"),
        path_style: std::env::var("XOTERO_S3_PATH_STYLE")
            .map(|v| v != "false")
            .unwrap_or(true),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::{Command, Output};

    #[test]
    fn a_translation_socket_is_an_absolute_path() {
        assert_eq!(
            socket_path("/run/xotero-translation/lookup.sock"),
            Some("/run/xotero-translation/lookup.sock".into())
        );
        for value in ["", "lookup.sock", "run/lookup.sock", "127.0.0.1:1969"] {
            assert_eq!(socket_path(value), None, "{value}");
        }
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

    fn environment_child(input: Option<(&str, &std::ffi::OsStr)>) -> Output {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args([
                "--exact",
                "config::tests::environment_subprocess",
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
    fn environment_subprocess() {
        if std::env::var_os("XOTERO_CONFIG_TEST").is_none() {
            return;
        }
        memory_room(&DatabasePool::from_env());
        positive_env::<usize>("XOTERO_UPLOAD_TIMEOUT", 1);
        assert_eq!(load_s3().bucket, "xotero");
    }

    #[test]
    fn the_bucket_has_the_name_of_the_server_unless_it_is_set() {
        assert!(environment_child(None).status.success());
        let named = environment_child(Some(("XOTERO_S3_BUCKET", "zotero".as_ref())));
        assert!(!named.status.success(), "the name that was set is used");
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
                let result = environment_child(Some((name, value.as_ref())));
                assert!(!result.status.success(), "{name} accepted {value:?}");
            }
            assert!(environment_child(Some((name, "1".as_ref())))
                .status
                .success());
        }
        for name in [
            "XOTERO_DB_STATEMENT_TIMEOUT_SECONDS",
            "XOTERO_DB_LOCK_TIMEOUT_SECONDS",
        ] {
            let largest = environment_child(Some((name, "2147483".as_ref())));
            assert!(largest.status.success(), "{name} rejected 2147483");
            let overflow = environment_child(Some((name, "2147484".as_ref())));
            assert!(!overflow.status.success(), "{name} accepted 2147484");
        }
    }

    #[test]
    fn upload_timeout_rejects_zero_negative_malformed_and_overflow() {
        let name = "XOTERO_UPLOAD_TIMEOUT";
        for value in ["0", "-1", "", "invalid", "18446744073709551616"] {
            let result = environment_child(Some((name, value.as_ref())));
            assert!(!result.status.success(), "{name} accepted {value:?}");
        }
        assert!(environment_child(Some((name, "1".as_ref())))
            .status
            .success());
    }

    #[test]
    fn the_total_covers_the_idle_server_the_pool_and_the_largest_request() {
        let name = "XOTERO_MEMORY_BYTES";
        let least =
            crate::limits::IDLE + 10 * crate::limits::CONNECTION + crate::memory::largest_reserve();
        for value in ["0", "-1", "", "invalid"] {
            let result = environment_child(Some((name, value.as_ref())));
            assert!(!result.status.success(), "{name} accepted {value:?}");
        }
        let refused = environment_child(Some((name, (least - 1).to_string().as_ref())));
        assert_eq!(refused.status.code(), Some(78));
        let message = String::from_utf8_lossy(&refused.stderr).into_owned();
        assert!(message.contains(&least.to_string()), "{message}");
        assert!(environment_child(Some((name, least.to_string().as_ref())))
            .status
            .success());
    }
}
