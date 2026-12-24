mod app;
mod config;
#[cfg(test)]
mod contract;
mod device_name;
mod domain;
mod error;
mod handlers;
mod http;
mod limits;
mod memory;
mod password;
mod restored;
mod s3;
mod store;
mod sync;
mod translation;
mod turns;

use crate::app::{router, AppState};
use crate::config::Config;
use sqlx::Connection;
use std::path::{Path, PathBuf};
use std::{ffi::OsString, future::IntoFuture, sync::Arc, time::Duration};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, Layer as _};

#[derive(Debug, PartialEq)]
struct OidcIdentity {
    issuer: String,
    subject: String,
}

#[derive(Debug, PartialEq)]
struct InitAdminInput {
    username: String,
    display_name: String,
    password_file: PathBuf,
    identity: Option<OidcIdentity>,
}

fn flags<const N: usize>(arguments: &[OsString], names: [&str; N]) -> Option<[Option<String>; N]> {
    let mut values = std::array::from_fn(|_| None);
    let (pairs, []) = arguments.as_chunks::<2>() else {
        return None;
    };
    for [flag, value] in pairs {
        let destination: &mut Option<String> =
            &mut values[names.iter().position(|name| flag == name)?];
        let value = value.to_str()?;
        if value.trim().is_empty() || destination.replace(value.to_owned()).is_some() {
            return None;
        }
    }
    Some(values)
}

fn oidc_identity(issuer: String, subject: String) -> Option<OidcIdentity> {
    for claim in [&issuer, &subject] {
        let header = axum::http::HeaderValue::from_str(claim).ok()?;
        if claim.trim() != claim.as_str() || header.to_str().is_err() {
            return None;
        }
    }
    let uri = issuer.parse::<axum::http::Uri>().ok()?;
    if uri.scheme_str() != Some("https")
        || uri.authority()?.as_str().contains('@')
        || uri.query().is_some()
        || issuer.contains(['#', '\0'])
    {
        return None;
    }
    Some(OidcIdentity { issuer, subject })
}

impl InitAdminInput {
    fn parse(arguments: &[OsString]) -> Option<Self> {
        let [username, display_name, issuer, subject, password_file] = flags(
            arguments,
            [
                "--username",
                "--display-name",
                "--oidc-issuer",
                "--oidc-subject",
                "--password-file",
            ],
        )?;
        let identity = match (issuer, subject) {
            (Some(issuer), Some(subject)) => Some(oidc_identity(issuer, subject)?),
            (None, None) => None,
            _ => return None,
        };
        Some(Self {
            username: username?,
            display_name: display_name?,
            password_file: password_file?.into(),
            identity,
        })
    }
}

#[derive(Debug, PartialEq)]
struct SetPasswordInput {
    username: String,
    password_file: PathBuf,
}

impl SetPasswordInput {
    fn parse(arguments: &[OsString]) -> Option<Self> {
        let [username, password_file] = flags(arguments, ["--username", "--password-file"])?;
        Some(Self {
            username: username?,
            password_file: password_file?.into(),
        })
    }
}

#[derive(Debug, PartialEq)]
struct InviteInput {
    username: String,
    display_name: String,
}

impl InviteInput {
    fn parse(arguments: &[OsString]) -> Option<Self> {
        let [username, display_name] = flags(arguments, ["--username", "--display-name"])?;
        Some(Self {
            username: username?,
            display_name: display_name?,
        })
    }
}

#[derive(Debug, PartialEq)]
enum Command {
    Init(InitAdminInput),
    SetPassword(SetPasswordInput),
    Invite(InviteInput),
    Restored(restored::Answers),
    Serve,
    Migrate,
    CollectGarbage,
}

fn parse_command(arguments: &[OsString]) -> Option<Command> {
    match arguments {
        [init, args @ ..] if init == "init" => InitAdminInput::parse(args).map(Command::Init),
        [user, set_password, args @ ..] if user == "user" && set_password == "set-password" => {
            SetPasswordInput::parse(args).map(Command::SetPassword)
        }
        [user, invite, args @ ..] if user == "user" && invite == "invite" => {
            InviteInput::parse(args).map(Command::Invite)
        }
        [restored, args @ ..] if restored == "restored" => {
            restored::Answers::parse(args).map(Command::Restored)
        }
        [serve] if serve == "serve" => Some(Command::Serve),
        [migrate] if migrate == "migrate" => Some(Command::Migrate),
        [maintenance, gc, once]
            if maintenance == "maintenance" && gc == "gc" && once == "--once" =>
        {
            Some(Command::CollectGarbage)
        }
        _ => None,
    }
}

fn hash_password_file(path: &Path) -> password::PasswordHash {
    let contents = match std::fs::read_to_string(path) {
        Ok(contents) => contents,
        Err(error) => {
            eprintln!("Cannot read the password file {}: {error}", path.display());
            std::process::exit(1);
        }
    };
    let contents = match contents.strip_suffix('\n') {
        Some(stripped) => stripped.to_owned(),
        None => contents,
    };
    let password = match password::Password::parse(contents) {
        Ok(password) => password,
        Err(error) => {
            eprintln!("The password was refused: {error}.");
            std::process::exit(1);
        }
    };
    match password::hash(&password) {
        Ok(hash) => hash,
        Err(_) => {
            tracing::error!("hash the password");
            std::process::exit(1);
        }
    }
}

fn main() {
    const USAGE: &str = "Usage: xotero <init | serve | migrate | maintenance gc --once | \
         user set-password | user invite | restored>";
    const INIT_USAGE: &str = "Usage: xotero init --username USERNAME --display-name NAME \
         --password-file PATH [--oidc-issuer URL --oidc-subject SUBJECT]";
    const INIT_NEEDS_PASSWORD: &str = "xotero init needs --password-file. People sign in \
         with a password only, so an administrator with only an external identity could not \
         sign in.";
    const SET_PASSWORD_USAGE: &str =
        "Usage: xotero user set-password --username USERNAME --password-file PATH";
    const INVITE_USAGE: &str = "Usage: xotero user invite --username USERNAME --display-name NAME";
    const RESTORED_USAGE: &str = "Usage: xotero restored [--passwords keep|reset] \
         [--accept-missing-files] [--accept-late-uploads]";
    let arguments: Vec<OsString> = std::env::args_os().skip(1).collect();
    if matches!(arguments.as_slice(), [help] if help == "--help") {
        println!("{USAGE}\n{INIT_USAGE}\n{SET_PASSWORD_USAGE}\n{INVITE_USAGE}\n{RESTORED_USAGE}");
        return;
    }
    if matches!(arguments.as_slice(), [init, help] if init == "init" && help == "--help") {
        println!("{INIT_USAGE}");
        return;
    }
    if matches!(
        arguments.as_slice(),
        [user, set_password, help]
            if user == "user" && set_password == "set-password" && help == "--help"
    ) {
        println!("{SET_PASSWORD_USAGE}");
        return;
    }
    if matches!(
        arguments.as_slice(),
        [user, invite, help] if user == "user" && invite == "invite" && help == "--help"
    ) {
        println!("{INVITE_USAGE}");
        return;
    }
    if matches!(arguments.as_slice(), [restored, help] if restored == "restored" && help == "--help")
    {
        println!("{RESTORED_USAGE}");
        return;
    }
    let Some(command) = parse_command(&arguments) else {
        match arguments.as_slice() {
            [init, args @ ..] if init == "init" && !args.iter().any(|a| a == "--password-file") => {
                eprintln!("{INIT_NEEDS_PASSWORD}\n{INIT_USAGE}");
            }
            [restored, ..] if restored == "restored" => eprintln!("{RESTORED_USAGE}"),
            _ => eprintln!("{USAGE}"),
        }
        std::process::exit(2);
    };

    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    // Otherwise glibc raises this threshold up to 32 MiB after large frees and keeps blocks under it.
    unsafe {
        libc::mallopt(libc::M_MMAP_THRESHOLD, 128 * 1024);
    }
    run(command);
}

#[tokio::main]
async fn run(command: Command) {
    let printed =
        tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| "info".into());
    tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer().with_filter(printed))
        .init();

    if let Command::Init(input) = command {
        let password = hash_password_file(&input.password_file);
        let mut startup = startup_connection(&config::database_url()).await;
        if let Err(error) = store::migrate(&mut startup).await {
            tracing::error!(%error, "apply migrations");
            std::process::exit(1);
        }
        let result = store::initialize_administrator(
            &mut startup,
            domain::NewAccount {
                username: input.username,
                display_name: input.display_name,
                password,
                identity: input.identity.map(|OidcIdentity { issuer, subject }| {
                    domain::ExternalIdentity { issuer, subject }
                }),
            },
        )
        .await;
        match result {
            Ok(Some(user)) => println!("First administrator registered as user {user}."),
            Ok(None) => {
                eprintln!("The first administrator is already registered.");
                std::process::exit(78);
            }
            Err(_) => {
                tracing::error!(
                    step = "write administrator registration",
                    "first administrator registration failed"
                );
                std::process::exit(1);
            }
        }
        return;
    }

    if let Command::SetPassword(input) = command {
        let hash = hash_password_file(&input.password_file);
        let mut connection = command_connection().await;
        match store::set_password(&mut connection, &input.username, &hash).await {
            Ok(Some(user)) => println!("Password set for user {user}."),
            Ok(None) => {
                eprintln!("No user is named {}.", input.username);
                std::process::exit(1);
            }
            Err(_) => {
                tracing::error!(step = "write password", "password change failed");
                std::process::exit(1);
            }
        }
        return;
    }

    if let Command::Invite(input) = command {
        let Ok(token) = domain::InvitationToken::issue() else {
            tracing::error!("read random bytes for the invitation");
            std::process::exit(1);
        };
        let mut connection = command_connection().await;
        match store::invite(
            &mut connection,
            &input.username,
            &input.display_name,
            &token,
        )
        .await
        {
            Ok(Some(invited)) => println!(
                "link: {}#{}\nexpires: {}",
                handlers::auth::ACCEPT_PATH,
                token.as_str(),
                invited.expires_at
            ),
            Ok(None) => {
                eprintln!(
                    "An account or an open invitation already holds the username {}.",
                    input.username
                );
                std::process::exit(1);
            }
            Err(_) => {
                tracing::error!(step = "write invitation", "invitation failed");
                std::process::exit(1);
            }
        }
        return;
    }

    if command == Command::Migrate {
        let mut startup = startup_connection(&config::database_url()).await;
        if let Err(error) = store::migrate(&mut startup).await {
            tracing::error!(%error, "apply migrations");
            std::process::exit(1);
        }
        tracing::info!("migrations applied");
        return;
    }

    if let Command::Restored(answers) = command {
        restore(&answers).await;
        return;
    }

    if command == Command::CollectGarbage {
        let pool = sqlx::PgPool::connect(&config::database_url())
            .await
            .expect("connect for blob collection");
        let mut connection = pool
            .acquire()
            .await
            .expect("check schema for blob collection");
        let schema = check_database_schema(&mut connection).await;
        drop(connection);
        if schema == store::DatabaseSchema::Empty {
            tracing::error!("database schema is not installed; run xotero init or migrate first");
            std::process::exit(1);
        }
        let _collecting = match store::lock_as_collector(&config::database_url()).await {
            Ok(Some(connection)) => connection,
            Ok(None) => {
                eprintln!("xotero restored is running. The collector does not run beside it.");
                std::process::exit(1);
            }
            Err(error) => {
                tracing::error!(%error, "take the lock of the collector");
                std::process::exit(1);
            }
        };
        let config = Config::from_env();
        let storage = s3::Storage::new(&config.s3).expect("init object storage");
        let store = store::Store::new(pool);
        let collector = store.on(store::Holder::Collector);
        let collected =
            store::collect_retired_blobs(collector, &storage, config.upload_timeout).await;
        if let Err(error) = &collected {
            tracing::error!(%error, "collect retired blobs");
        }
        let looked = store::queue_late_objects(collector, &storage).await;
        match &looked {
            Ok(store::Looked::Queued(0)) => {}
            Ok(store::Looked::Queued(objects)) => {
                tracing::info!(objects, "queued objects that no file and no upload names");
            }
            Ok(store::Looked::Behind(behind)) => {
                tracing::warn!(%behind, "did not look for late uploads");
            }
            Ok(store::Looked::Unmarked) => {
                tracing::warn!(
                    "did not look for late uploads, because the bucket has no mark of this database"
                );
            }
            Err(store::Fault::Database(error)) => {
                tracing::error!(%error, "look for late uploads in the database");
            }
            Err(store::Fault::Bucket(error)) => {
                tracing::error!(%error, "look for late uploads in the bucket");
            }
        }
        if !matches!(collected, Ok(true)) || looked.is_err() {
            std::process::exit(1);
        }
        return;
    }

    let mut startup = startup_connection(&config::database_url()).await;
    let initialized = match check_database_schema(&mut startup).await {
        store::DatabaseSchema::Empty => false,
        store::DatabaseSchema::Current => {
            match store::administrator_initialized(&mut startup).await {
                Ok(initialized) => initialized,
                Err(_) => {
                    tracing::error!("check administrator registration");
                    std::process::exit(1);
                }
            }
        }
    };
    if !initialized {
        eprintln!("No administrator has been registered. Run xotero init first.");
        std::process::exit(78);
    }
    let config = Arc::new(Config::from_env());
    let storage = Arc::new(s3::Storage::new(&config.s3).expect("init object storage"));
    let database = match store::position(&mut startup).await {
        Ok(position) => position.database.into(),
        Err(error) => {
            tracing::error!(%error, "read the id of the database");
            std::process::exit(1);
        }
    };
    let pool = config
        .database_pool
        .connect(&config.database_url)
        .await
        .expect("connect to database");
    tokio::spawn(async move {
        loop {
            if !tokio::time::timeout(Duration::from_secs(5), startup.ping())
                .await
                .is_ok_and(|result| result.is_ok())
            {
                tracing::error!("lost the PostgreSQL startup lock connection");
                std::process::exit(1);
            }
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    });
    let state = AppState {
        memory: Arc::new(memory::Memory::new(config.memory_room)),
        translation: Arc::new(translation::client::Translation::new(
            config.translation.lookup_socket.as_deref(),
            config.translation.files_socket.as_deref(),
            config.translation.timeout,
        )),
        config,
        database,
        admission: Arc::new(http::admission::Admission::new(
            pool.options().get_acquire_timeout(),
        )),
        store: store::Store::new(pool),
        storage,
    };
    let mut keeper = store::MarkKeeper::new();
    keep_mark(&mut keeper, &state.store, &state.storage).await;
    let (stop_keeping, stopped) = tokio::sync::oneshot::channel();
    let keeping = tokio::spawn(mark_loop(
        keeper,
        state.store.clone(),
        Arc::clone(&state.storage),
        stopped,
    ));
    queue_abandoned_uploads(&state.store).await;
    tokio::spawn(abandoned_upload_loop(state.store.clone()));

    #[cfg(unix)]
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .expect("register SIGTERM handler");
    #[cfg(unix)]
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())
        .expect("register SIGINT handler");
    let listener = http::send_stall::Listener::new(
        tokio::net::TcpListener::bind(&state.config.bind)
            .await
            .expect("bind address"),
        state.config.send_stall_timeout,
        Arc::clone(&state.memory),
        state.store.acquire_timeout() / 3,
    );
    tracing::info!(bind = %state.config.bind, "xotero listening");

    let shutdown = async {
        #[cfg(unix)]
        tokio::select! {
            _ = terminate.recv() => {}
            _ = interrupt.recv() => {}
        }
        #[cfg(not(unix))]
        tokio::signal::ctrl_c().await.expect("receive SIGINT");
    };
    let (drain, draining) = tokio::sync::oneshot::channel();
    let app = router(state).into_make_service();
    let mut server = std::pin::pin!(axum::serve(listener, app)
        .with_graceful_shutdown(async {
            let _ = draining.await;
        })
        .into_future());
    tokio::select! {
        result = &mut server => result.expect("server run"),
        () = shutdown => {
            let _ = drain.send(());
            match tokio::time::timeout(Duration::from_secs(20), server).await {
                Ok(result) => result.expect("server run"),
                Err(_) => {
                    tracing::error!("shutdown timed out while draining HTTP connections");
                    std::process::exit(1);
                }
            }
        }
    }
    let _ = stop_keeping.send(());
    if tokio::time::timeout(Duration::from_secs(5), keeping)
        .await
        .is_err()
    {
        tracing::warn!("stopped without a new mark in the bucket");
    }
}

async fn keep_mark(keeper: &mut store::MarkKeeper, store: &store::Store, storage: &s3::Storage) {
    if let Err(behind) = keeper
        .keep(store.on(store::Holder::Collector), storage)
        .await
    {
        eprintln!("{behind}");
        std::process::exit(78);
    }
}

async fn mark_loop(
    mut keeper: store::MarkKeeper,
    store: store::Store,
    storage: Arc<s3::Storage>,
    mut stopped: tokio::sync::oneshot::Receiver<()>,
) {
    loop {
        let wait = match keeper.has_read() {
            true => u64::from(restored::MARK_EVERY_SECONDS),
            false => 5,
        };
        let stopping = tokio::time::timeout(Duration::from_secs(wait), &mut stopped)
            .await
            .is_ok();
        keep_mark(&mut keeper, &store, &storage).await;
        if stopping {
            return;
        }
    }
}

async fn restore(answers: &restored::Answers) {
    let mut connection = startup_connection(&config::database_url()).await;
    if check_database_schema(&mut connection).await == store::DatabaseSchema::Empty {
        eprintln!("The database schema is not installed. Restore the database first.");
        std::process::exit(1);
    }
    match store::lock_out_collectors(&mut connection).await {
        Ok(true) => {}
        Ok(false) => {
            eprintln!("Stopped: a collector is running. Stop it and run this command again.");
            std::process::exit(1);
        }
        Err(error) => {
            tracing::error!(%error, "take the lock of the collector");
            std::process::exit(1);
        }
    }
    let storage = s3::Storage::new(&Config::from_env().s3).expect("init object storage");
    match restored::run(answers, &mut connection, Arc::new(storage)).await {
        Ok(()) => return,
        Err(restored::Stop::Declined(reason)) => eprintln!("{reason}"),
        Err(restored::Stop::Database(error)) => {
            tracing::error!(%error, "the database failed; run xotero restored again");
        }
        Err(restored::Stop::Bucket(error)) => {
            tracing::error!(%error, "the bucket failed; run xotero restored again");
        }
    }
    std::process::exit(1);
}

async fn queue_abandoned_uploads(store: &store::Store) {
    if let Err(error) = store::queue_abandoned_uploads(store.on(store::Holder::Collector)).await {
        tracing::warn!(%error, "queue abandoned uploads");
    }
}

async fn abandoned_upload_loop(store: store::Store) {
    loop {
        tokio::time::sleep(Duration::from_secs(60)).await;
        queue_abandoned_uploads(&store).await;
    }
}

async fn command_connection() -> sqlx::PgConnection {
    let mut connection = match sqlx::PgConnection::connect(&config::database_url()).await {
        Ok(connection) => connection,
        Err(error) => {
            tracing::error!(%error, "connect to the database");
            std::process::exit(1);
        }
    };
    if check_database_schema(&mut connection).await == store::DatabaseSchema::Empty {
        eprintln!("The database schema is not installed. Run xotero init first.");
        std::process::exit(1);
    }
    connection
}

async fn check_database_schema(connection: &mut sqlx::PgConnection) -> store::DatabaseSchema {
    match store::database_schema(connection).await {
        Ok(schema) => schema,
        Err(error) => {
            tracing::error!(%error, "check database schema");
            std::process::exit(1);
        }
    }
}

async fn startup_connection(url: &str) -> sqlx::PgConnection {
    match tokio::time::timeout(Duration::from_secs(30), store::lock_startup(url)).await {
        Ok(Ok(Some(connection))) => return connection,
        Ok(Ok(None)) => tracing::error!("another xotero server or migration is active"),
        Ok(Err(error)) => tracing::error!(%error, "acquire PostgreSQL startup lock"),
        Err(_) => tracing::error!("PostgreSQL startup lock deadline exceeded"),
    }
    std::process::exit(1);
}

#[cfg(test)]
mod command_tests {
    use super::{
        parse_command, Command, InitAdminInput, InviteInput, OidcIdentity, OsString,
        SetPasswordInput,
    };

    fn parse(arguments: &[&str]) -> Option<Command> {
        let arguments: Vec<OsString> = arguments.iter().map(OsString::from).collect();
        parse_command(&arguments)
    }

    #[test]
    fn init_requires_one_valid_value_for_each_identity_field() {
        let valid = [
            "init",
            "--username",
            "reader",
            "--display-name",
            "Reader",
            "--oidc-issuer",
            "https://id.example.test/realms/xotero",
            "--oidc-subject",
            "first-reader",
            "--password-file",
            "/run/password",
        ];
        assert!(matches!(parse(&valid), Some(Command::Init(_))));
        assert_eq!(parse(&valid[..valid.len() - 3]), None);
        for invalid in [
            "",
            "https://",
            "https://id.example.test/?q=x",
            "not a URL",
            "https://id.example.test/독자",
        ] {
            let mut arguments = valid;
            arguments[6] = invalid;
            assert_eq!(parse(&arguments), None);
        }
        for invalid in [" reader", "reader ", "reader\n", "reader\r", "독자"] {
            let mut arguments = valid;
            arguments[8] = invalid;
            assert_eq!(parse(&arguments), None);
        }
        let duplicate = [valid.as_slice(), &["--username", "another"]].concat();
        assert_eq!(parse(&duplicate), None);
    }

    #[test]
    fn init_needs_a_password_file_and_takes_an_identity_only_as_a_pair() {
        let base = ["init", "--username", "admin", "--display-name", "Admin"];
        let oidc = [
            "--oidc-issuer",
            "https://id.example.test",
            "--oidc-subject",
            "admin",
        ];
        let password = ["--password-file", "/run/password"];
        assert_eq!(
            parse(&[&base[..], &password].concat()),
            Some(Command::Init(InitAdminInput {
                username: "admin".to_owned(),
                display_name: "Admin".to_owned(),
                password_file: "/run/password".into(),
                identity: None,
            }))
        );
        assert_eq!(
            parse(&[&base[..], &oidc, &password].concat()),
            Some(Command::Init(InitAdminInput {
                username: "admin".to_owned(),
                display_name: "Admin".to_owned(),
                password_file: "/run/password".into(),
                identity: Some(OidcIdentity {
                    issuer: "https://id.example.test".to_owned(),
                    subject: "admin".to_owned(),
                }),
            }))
        );
        assert_eq!(parse(&[&base[..], &oidc].concat()), None);
        assert_eq!(parse(&[&base[..], &oidc[..2], &password].concat()), None);
        assert_eq!(parse(&base), None);
    }

    #[test]
    fn user_set_password_requires_a_username_and_a_password_file() {
        assert_eq!(
            parse(&[
                "user",
                "set-password",
                "--username",
                "admin",
                "--password-file",
                "/dev/stdin",
            ]),
            Some(Command::SetPassword(SetPasswordInput {
                username: "admin".to_owned(),
                password_file: "/dev/stdin".into(),
            }))
        );
        assert_eq!(
            parse(&["user", "set-password", "--username", "admin"]),
            None
        );
        assert_eq!(
            parse(&["user", "set-password", "--password", "secret secret"]),
            None
        );
    }

    #[test]
    fn user_invite_requires_a_username_and_a_display_name() {
        assert_eq!(
            parse(&[
                "user",
                "invite",
                "--username",
                "alice",
                "--display-name",
                "Alice Liddell",
            ]),
            Some(Command::Invite(InviteInput {
                username: "alice".to_owned(),
                display_name: "Alice Liddell".to_owned(),
            }))
        );
        for arguments in [
            &["user", "invite", "--username", "alice"][..],
            &["user", "invite", "--display-name", "Alice"],
            &[
                "user",
                "invite",
                "--username",
                " ",
                "--display-name",
                "Alice",
            ],
            &[
                "user",
                "invite",
                "--username",
                "alice",
                "--display-name",
                "Alice",
                "--password-file",
                "/dev/stdin",
            ],
        ] {
            assert_eq!(parse(arguments), None, "{arguments:?}");
        }
    }

    #[test]
    fn serve_requires_an_explicit_command() {
        assert_eq!(parse(&[]), None);
        assert_eq!(parse(&["serve"]), Some(Command::Serve));
    }

    #[test]
    fn restored_takes_only_its_own_answers() {
        assert_eq!(
            parse(&["restored"]),
            Some(Command::Restored(crate::restored::Answers::default()))
        );
        assert_eq!(parse(&["restored", "now"]), None);
    }

    #[test]
    fn migrate_selects_migration_only() {
        assert_eq!(parse(&["migrate"]), Some(Command::Migrate));
    }

    #[test]
    fn maintenance_gc_once_collects_garbage() {
        assert_eq!(
            parse(&["maintenance", "gc", "--once"]),
            Some(Command::CollectGarbage)
        );
    }

    #[cfg(unix)]
    #[test]
    fn non_utf8_command_is_rejected() {
        use std::os::unix::ffi::OsStringExt;

        assert_eq!(parse_command(&[OsString::from_vec(vec![0xff])]), None);
    }

    #[test]
    fn unknown_or_partial_commands_are_rejected() {
        for arguments in [
            &["serve", "extra"][..],
            &["migrate", "extra"],
            &["maintenance", "gc"],
            &["bogus"],
            &["--once"],
        ] {
            assert_eq!(parse(arguments), None, "{arguments:?}");
        }
    }
}

#[cfg(test)]
mod middleware_tests {
    use crate::domain::LibraryId;
    use crate::http::validation::path_library_id;

    #[test]
    fn a_library_path_names_its_library_and_no_other_path_does() {
        let id = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
        let library = LibraryId::parse(id);
        assert!(library.is_some());
        for path in [
            format!("/v1/libraries/{id}"),
            format!("/v1/libraries/{id}/commands"),
        ] {
            assert_eq!(path_library_id(&path), Some(library), "{path}");
        }
        for path in ["/v1/libraries/303/commands", "/v1/libraries/"] {
            assert_eq!(path_library_id(path), Some(None), "{path}");
        }
        for path in ["/v1/libraries", "/v1/groups/303", "/users/303/items"] {
            assert_eq!(path_library_id(path), None, "{path}");
        }
    }
}
