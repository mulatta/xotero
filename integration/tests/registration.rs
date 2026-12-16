use std::time::{Duration, Instant};

use md5::{Digest, Md5};
use reqwest::{Method, StatusCode};
use serde_json::Value;
use tokio::task::JoinHandle;

use crate::support::api::{Api, Response};
use crate::support::ids::{ApiToken, GroupId, Library, LibraryId, LibraryVersion, ObjectKey};
use crate::support::s3_stub::{Event, StorageRelay};
use crate::support::seed::{self, BOB, BOB_LIBRARY};
use crate::support::server::{Server, ServerConfig, OWNER};
use crate::support::services::{Services, Session};
use crate::support::upload::Upload;

const AUTHORITY_GROUP: GroupId = GroupId::new(808);
const AUTHORITY_GROUP_LIBRARY: LibraryId = LibraryId::new(88);
const ORIGINAL_PERSONAL: i64 = 6001;
const REGISTRAR_PERSONAL: i64 = 6002;
const ORIGINAL_GROUP: i64 = 6003;
const REGISTRAR_GROUP: i64 = 6004;
const DENIED_BODY: &[u8] = b"upload access revoked";
const LOCK_WAIT_TIMEOUT: Duration = Duration::from_secs(10);
const UPLOAD_TIMEOUT: u32 = 2;
const KEY_DIGITS: &[u8] = b"23456789";

struct Authority {
    original_personal: ApiToken,
    registrar_personal: ApiToken,
    original_group: ApiToken,
    registrar_group: ApiToken,
}

enum Revoke {
    DeleteCurrentKey,
    Sql(String),
}

#[derive(Clone, Copy)]
enum Scope {
    Personal,
    Group,
}

impl Scope {
    fn library(self) -> Library {
        match self {
            Scope::Personal => Library::User(BOB),
            Scope::Group => Library::Group(AUTHORITY_GROUP),
        }
    }

    fn library_id(self) -> LibraryId {
        match self {
            Scope::Personal => BOB_LIBRARY,
            Scope::Group => AUTHORITY_GROUP_LIBRARY,
        }
    }

    fn original(self, authority: &Authority) -> &ApiToken {
        match self {
            Scope::Personal => &authority.original_personal,
            Scope::Group => &authority.original_group,
        }
    }

    fn registrar(self, authority: &Authority) -> &ApiToken {
        match self {
            Scope::Personal => &authority.registrar_personal,
            Scope::Group => &authority.registrar_group,
        }
    }
}

struct Attachment {
    scope: Scope,
    key: ObjectKey,
}

impl Attachment {
    fn create(server: &Server, scope: Scope, key: &str, filename: &str) -> Self {
        let key = ObjectKey::new(key);
        server.sql(&format!(
            r#"insert into object (library_id, kind, key, version, data)
               values ({library}, 'item', '{key}', 0,
                       '{{"key":"{key}","itemType":"attachment",
                         "linkMode":"imported_file","filename":"{filename}"}}')"#,
            library = scope.library_id()
        ));
        Self { scope, key }
    }

    fn path(&self) -> String {
        self.scope
            .library()
            .path(&format!("/items/{}/file", self.key))
    }

    fn snapshot(&self, server: &Server) -> Value {
        let (library, key) = (self.scope.library_id(), self.key);
        let snapshot = server.sql(&format!(
            "select json_build_object(
               'library_version', (select version from library where id = {library}),
               'file', (select row_to_json(f) from file f
                        where library_id = {library} and item_key = '{key}'),
               'item', (select row_to_json(o) from object o
                        where library_id = {library} and kind = 'item' and key = '{key}'),
               'pending', (select json_agg(to_jsonb(p) - 'state' order by token_hash)
                           from pending_uploads p
                           where library_id = {library} and item_key = '{key}'))"
        ));
        serde_json::from_str(&snapshot).expect("registration snapshot is JSON")
    }
}

fn library_version(snapshot: &Value) -> LibraryVersion {
    LibraryVersion::new(
        snapshot["library_version"]
            .as_i64()
            .expect("snapshot has a library version"),
    )
}

fn group_grant_restore() -> String {
    format!(
        "insert into api_key_group_permissions (api_key_id, user_id, group_id, library, write)
         values ({ORIGINAL_GROUP}, {BOB}, {AUTHORITY_GROUP}, true, true)"
    )
}

async fn authority_server() -> (Server<'static>, Authority) {
    let (server, _) = seed::key_auth_server().await;
    let authority = Authority {
        original_personal: ApiToken::new("Task6PersonalOriginal2345"),
        registrar_personal: ApiToken::new("Task6PersonalRegistrar23"),
        original_group: ApiToken::new("Task6GroupOriginal234567"),
        registrar_group: ApiToken::new("Task6GroupRegistrar23456"),
    };
    for (id, user, token, personal) in [
        (ORIGINAL_PERSONAL, BOB, &authority.original_personal, true),
        (REGISTRAR_PERSONAL, BOB, &authority.registrar_personal, true),
        (ORIGINAL_GROUP, BOB, &authority.original_group, false),
        (REGISTRAR_GROUP, OWNER, &authority.registrar_group, false),
    ] {
        server.sql(&format!(
            "insert into api_keys (id, user_id, name, token_hash)
             values ({id}, {user}, 'registration authority fixture', decode('{}', 'hex'));
             insert into api_key_user_permissions (api_key_id, library, notes, write, files)
             values ({id}, {personal}, {personal}, {personal}, {personal})",
            seed::digest(token)
        ));
    }
    server.sql(&format!(
        "insert into library (id, version, kind) values ({AUTHORITY_GROUP_LIBRARY}, 0, 'group');
         insert into groups (id, library_id, owner_user_id, name, library_editing, file_editing)
         values ({AUTHORITY_GROUP}, {AUTHORITY_GROUP_LIBRARY}, {OWNER},
                 'Registration authority fixture', 'admins', 'members');
         insert into group_memberships (group_id, user_id, role)
         values ({AUTHORITY_GROUP}, {OWNER}, 'owner'), ({AUTHORITY_GROUP}, {BOB}, 'member');
         insert into api_key_group_permissions (api_key_id, user_id, group_id, library, write)
         values ({ORIGINAL_GROUP}, {BOB}, {AUTHORITY_GROUP}, true, true),
                ({REGISTRAR_GROUP}, {OWNER}, {AUTHORITY_GROUP}, true, true)"
    ));
    (server, authority)
}

fn md5_hex(payload: &str) -> String {
    format!("{:x}", Md5::digest(payload.as_bytes()))
}

async fn authorize(
    api: &Api,
    path: &str,
    key: &ApiToken,
    payload: &str,
    previous: Option<&str>,
) -> String {
    let (condition, value) = match previous {
        None => ("If-None-Match", "*"),
        Some(md5) => ("If-Match", md5),
    };
    let authorized = api
        .post(path)
        .key(key)
        .header(condition, value)
        .form(&[
            ("md5", md5_hex(payload).as_str()),
            ("filename", "authority.txt"),
            ("filesize", payload.len().to_string().as_str()),
            ("mtime", "1"),
        ])
        .send()
        .await;
    assert_eq!(authorized.status, StatusCode::OK, "{path}: {authorized:?}");
    let upload = Upload::parse(&authorized.json());
    let uploaded = upload.send(api, payload.as_bytes()).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{path}: {uploaded:?}");
    upload.key
}

fn published(server: &Server, blob: &str) -> String {
    server.sql(&format!(
        "select count(*) from file where blob_key = '{blob}'"
    ))
}

async fn register(api: &Api, path: &str, key: &ApiToken, upload: &str) -> Response {
    api.post(path)
        .key(key)
        .form(&[("upload", upload)])
        .send()
        .await
}

async fn download(api: &Api, path: &str, key: &ApiToken) -> Vec<u8> {
    let redirect = api.get(path).key(key).send().await;
    assert_eq!(redirect.status, StatusCode::FOUND, "{path}: {redirect:?}");
    let location = redirect.header("Location").expect("signed download URL");
    let downloaded = api.url(Method::GET, location).send().await;
    assert_eq!(downloaded.status, StatusCode::OK, "{path}: {downloaded:?}");
    downloaded.body
}

fn spawn_register(
    server: &Server,
    path: &str,
    key: &ApiToken,
    upload: &str,
) -> JoinHandle<Response> {
    let api = server.api();
    let (path, key, upload) = (path.to_owned(), key.clone(), upload.to_owned());
    tokio::spawn(async move { register(&api, &path, &key, &upload).await })
}

fn backend_pid(session: &mut Session) -> i32 {
    session
        .query("select pg_backend_pid();")
        .parse()
        .expect("backend PID is an integer")
}

async fn lock_waiter(server: &Server<'_>, blocker: i32, query: &str, waiter: Option<i32>) -> i32 {
    let waiter = waiter.map_or(String::new(), |pid| format!(" and pid = {pid}"));
    let waiting = format!(
        "select pid from pg_stat_activity \
         where datname = current_database() and wait_event_type = 'Lock' \
         and {blocker} = any(pg_blocking_pids(pid)) and query like '%{query}%'{waiter}"
    );
    let deadline = Instant::now() + LOCK_WAIT_TIMEOUT;
    loop {
        let pids = server.sql(&waiting);
        if !pids.is_empty() {
            return pids
                .parse()
                .unwrap_or_else(|_| panic!("one backend waits: {pids}"));
        }
        assert!(
            Instant::now() < deadline,
            "no backend{waiter} blocked by {blocker} ran {query:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

async fn revocation_race(
    server: &Server<'_>,
    path: &str,
    registrar: &ApiToken,
    upload: &str,
    revoke: &str,
) -> Response {
    let mut blocker = server.session();
    let blocker_pid = backend_pid(&mut blocker);
    assert_eq!(
        blocker.query(&format!("begin; {revoke}; select 'held';")),
        "held"
    );
    let request = spawn_register(server, path, registrar, upload);
    lock_waiter(server, blocker_pid, "for share", None).await;
    assert!(
        !request.is_finished(),
        "registration answered during the lock wait"
    );
    assert_eq!(blocker.query("commit; select 'released';"), "released");
    request.await.expect("registration task")
}

#[tokio::test]
async fn registration_revalidates_original_authority_with_a_different_live_caller() {
    let (server, authority) = authority_server().await;
    let api = server.api();
    let cases = [
        (
            "original-key-revoked",
            Scope::Personal,
            Revoke::DeleteCurrentKey,
            format!("update api_keys set revoked_at = null where id = {ORIGINAL_PERSONAL}"),
        ),
        (
            "original-personal-files-removed",
            Scope::Personal,
            Revoke::Sql(format!(
                "update api_key_user_permissions set files = false \
                 where api_key_id = {ORIGINAL_PERSONAL}"
            )),
            format!(
                "update api_key_user_permissions set files = true \
                 where api_key_id = {ORIGINAL_PERSONAL}"
            ),
        ),
        (
            "original-membership-removed",
            Scope::Group,
            Revoke::Sql(format!(
                "delete from group_memberships where group_id = {AUTHORITY_GROUP} and user_id = {BOB}"
            )),
            format!(
                "insert into group_memberships (group_id, user_id, role)
                 values ({AUTHORITY_GROUP}, {BOB}, 'member'); {}",
                group_grant_restore()
            ),
        ),
        (
            "original-group-grant-removed",
            Scope::Group,
            Revoke::Sql(format!(
                "delete from api_key_group_permissions where api_key_id = {ORIGINAL_GROUP}"
            )),
            group_grant_restore(),
        ),
        (
            "original-group-file-policy-denied",
            Scope::Group,
            Revoke::Sql(format!(
                "update groups set file_editing = 'admins' where id = {AUTHORITY_GROUP}"
            )),
            format!("update groups set file_editing = 'members' where id = {AUTHORITY_GROUP}"),
        ),
        (
            "original-key-owner-disabled",
            Scope::Group,
            Revoke::Sql(format!("update users set disabled_at = now() where id = {BOB}")),
            format!("update users set disabled_at = null where id = {BOB}"),
        ),
    ];
    for (index, (label, scope, revoke, restore)) in cases.into_iter().enumerate() {
        let attachment = Attachment::create(
            &server,
            scope,
            &format!("T6AUTH{}2", char::from(KEY_DIGITS[index])),
            "authority.txt",
        );
        let path = attachment.path();
        let (baseline_bytes, replacement) = (format!("hello {index}"), format!("world {index}"));
        let (original, registrar) = (scope.original(&authority), scope.registrar(&authority));
        let baseline = authorize(&api, &path, registrar, &baseline_bytes, None).await;
        let registered = register(&api, &path, registrar, &baseline).await;
        assert_eq!(
            registered.status,
            StatusCode::NO_CONTENT,
            "{label}: {registered:?}"
        );
        let pending = authorize(
            &api,
            &path,
            original,
            &replacement,
            Some(&md5_hex(&baseline_bytes)),
        )
        .await;

        match revoke {
            Revoke::DeleteCurrentKey => {
                let deleted = api.delete("/keys/current").key(original).send().await;
                assert_eq!(
                    deleted.status,
                    StatusCode::NO_CONTENT,
                    "{label}: {deleted:?}"
                );
            }
            Revoke::Sql(revoke) => {
                server.sql(&revoke);
            }
        }
        let current = api.get("/keys/current").key(registrar).send().await;
        assert_eq!(current.status, StatusCode::OK, "{label}: {current:?}");
        let signed = api.get(&path).key(registrar).send().await;
        assert_eq!(signed.status, StatusCode::FOUND, "{label}: {signed:?}");

        let before = attachment.snapshot(&server);
        let refused = register(&api, &path, registrar, &pending).await;
        assert_eq!(
            refused.status,
            StatusCode::FORBIDDEN,
            "{label}: {refused:?}"
        );
        assert_eq!(refused.body, DENIED_BODY, "{label}: {refused:?}");
        assert_eq!(attachment.snapshot(&server), before, "{label}");

        server.sql(&restore);
        let registered = register(&api, &path, registrar, &pending).await;
        assert_eq!(
            registered.status,
            StatusCode::NO_CONTENT,
            "{label}: {registered:?}"
        );
        assert_eq!(
            registered.version(),
            Ok(LibraryVersion::new(library_version(&before).get() + 1)),
            "{label}"
        );
        assert_eq!(
            download(&api, &path, registrar).await,
            replacement.as_bytes(),
            "{label}"
        );
    }
}

#[tokio::test]
async fn revoked_original_authority_is_refused_before_the_upload_is_copied() {
    let (server, authority) = authority_server().await;
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let server = server
        .restart(ServerConfig {
            s3_endpoint: Some(relay.endpoint()),
            ..seed::key_auth_config()
        })
        .await
        .expect("server restarts behind the storage relay");
    let api = server.api();
    let cases = [
        (
            "original-personal-files-removed",
            Scope::Personal,
            format!(
                "update api_key_user_permissions set files = false \
                 where api_key_id = {ORIGINAL_PERSONAL}"
            ),
            format!(
                "update api_key_user_permissions set files = true \
                 where api_key_id = {ORIGINAL_PERSONAL}"
            ),
        ),
        (
            "original-group-file-policy-denied",
            Scope::Group,
            format!("update groups set file_editing = 'admins' where id = {AUTHORITY_GROUP}"),
            format!("update groups set file_editing = 'members' where id = {AUTHORITY_GROUP}"),
        ),
    ];
    for (index, (label, scope, revoke, restore)) in cases.into_iter().enumerate() {
        let attachment = Attachment::create(
            &server,
            scope,
            &format!("T6SEAL{}2", char::from(KEY_DIGITS[index])),
            "authority.txt",
        );
        let path = attachment.path();
        let payload = format!("hello {index}");
        let registrar = scope.registrar(&authority);
        let pending = authorize(&api, &path, scope.original(&authority), &payload, None).await;
        let blob = server.sql(&format!(
            "select blob_key from pending_uploads where token_hash = decode('{}', 'hex')",
            seed::sha256_hex(pending.as_bytes())
        ));
        let check = Event::Request {
            method: "HEAD".to_owned(),
            key: blob.clone(),
        };
        server.sql(&revoke);

        let refused = register(&api, &path, registrar, &pending).await;
        assert_eq!(
            refused.status,
            StatusCode::FORBIDDEN,
            "{label}: {refused:?}"
        );
        assert_eq!(refused.body, DENIED_BODY, "{label}: {refused:?}");
        assert!(!relay.events().contains(&check), "{label}: checked {blob}");
        assert_eq!(published(&server, &blob), "0", "{label}: {blob}");

        server.sql(&restore);
        let registered = register(&api, &path, registrar, &pending).await;
        assert_eq!(
            registered.status,
            StatusCode::NO_CONTENT,
            "{label}: {registered:?}"
        );
        assert!(relay.events().contains(&check), "{label}: {blob}");
        assert_eq!(
            download(&api, &path, registrar).await,
            payload.as_bytes(),
            "{label}"
        );
    }
}

#[tokio::test]
async fn an_authority_check_past_the_upload_deadline_times_out_before_the_bucket() {
    let (server, authority) = authority_server().await;
    let relay = StorageRelay::start(Services::shared().await.s3_endpoint());
    let server = server
        .restart(ServerConfig {
            s3_endpoint: Some(relay.endpoint()),
            upload_timeout: Some(UPLOAD_TIMEOUT),
            ..seed::key_auth_config()
        })
        .await
        .expect("server restarts behind the storage relay");
    let api = server.api();
    let attachment = Attachment::create(&server, Scope::Personal, "T6WAIT22", "authority.txt");
    let path = attachment.path();
    let key = &authority.original_personal;
    let pending = authorize(&api, &path, key, "hello", None).await;
    let blob = server.sql(&format!(
        "select blob_key from pending_uploads where token_hash = decode('{}', 'hex')",
        seed::sha256_hex(pending.as_bytes())
    ));
    let state = format!("select state from pending_uploads where blob_key = '{blob}'");
    let check = Event::Request {
        method: "HEAD".to_owned(),
        key: blob.clone(),
    };

    let mut blocker = server.session();
    let blocker_pid = backend_pid(&mut blocker);
    assert_eq!(
        blocker.query(&format!(
            "begin; select 'held' from library where id = {BOB_LIBRARY} for update;"
        )),
        "held"
    );
    let request = spawn_register(&server, &path, key, &pending);
    lock_waiter(&server, blocker_pid, "from library", None).await;
    let timed_out = tokio::time::timeout(LOCK_WAIT_TIMEOUT, request)
        .await
        .unwrap_or_else(|_| panic!("registration still waited after {LOCK_WAIT_TIMEOUT:?}"))
        .expect("registration task");
    assert_eq!(
        timed_out.status,
        StatusCode::REQUEST_TIMEOUT,
        "{timed_out:?}"
    );
    assert_eq!(server.sql(&state), "authorized");
    assert!(!relay.events().contains(&check), "checked {blob}");
    assert_eq!(published(&server, &blob), "0", "{blob}");

    assert_eq!(blocker.query("rollback; select 'released';"), "released");
    let registered = register(&api, &path, key, &pending).await;
    assert_eq!(registered.status, StatusCode::NO_CONTENT, "{registered:?}");
    assert!(relay.events().contains(&check), "{blob}");
    assert_eq!(download(&api, &path, key).await, b"hello");
}

#[tokio::test]
async fn live_explicit_group_authority_registers_once_without_personal_file_permission() {
    let (server, authority) = authority_server().await;
    let api = server.api();
    assert_eq!(
        server.sql(&format!(
            "select string_agg(api_key_id || ':' || files, ',' order by api_key_id) \
             from api_key_user_permissions where api_key_id in ({ORIGINAL_GROUP}, {REGISTRAR_GROUP})"
        )),
        format!("{ORIGINAL_GROUP}:false,{REGISTRAR_GROUP}:false")
    );
    let attachment = Attachment::create(&server, Scope::Group, "T6LIVE22", "live.txt");
    let path = attachment.path();
    let pending = authorize(&api, &path, &authority.original_group, "hello", None).await;
    let before = server.library_version(AUTHORITY_GROUP_LIBRARY);

    let registered = register(&api, &path, &authority.registrar_group, &pending).await;
    assert_eq!(registered.status, StatusCode::NO_CONTENT, "{registered:?}");
    let after = LibraryVersion::new(before.get() + 1);
    assert_eq!(registered.version(), Ok(after));
    assert_eq!(server.library_version(AUTHORITY_GROUP_LIBRARY), after);
    let snapshot = attachment.snapshot(&server);
    assert_eq!(snapshot["pending"], Value::Null);

    let repeated = register(&api, &path, &authority.registrar_group, &pending).await;
    assert_eq!(repeated.status, StatusCode::BAD_REQUEST, "{repeated:?}");
    assert_eq!(attachment.snapshot(&server), snapshot);
    assert_eq!(
        download(&api, &path, &authority.registrar_group).await,
        b"hello"
    );
}

#[tokio::test]
async fn committed_revocation_wins_after_observed_registration_authority_lock_wait() {
    let (server, authority) = authority_server().await;
    let api = server.api();
    let update = |table: &str, set: &str, key: i64| {
        format!("update {table} set {set} where api_key_id = {key}")
    };
    let cases = [
        (
            "original-key",
            Scope::Personal,
            format!("update api_keys set revoked_at = now() where id = {ORIGINAL_PERSONAL}"),
            format!("update api_keys set revoked_at = null where id = {ORIGINAL_PERSONAL}"),
        ),
        (
            "current-key",
            Scope::Personal,
            format!("update api_keys set revoked_at = now() where id = {REGISTRAR_PERSONAL}"),
            format!("update api_keys set revoked_at = null where id = {REGISTRAR_PERSONAL}"),
        ),
        (
            "current-personal-files",
            Scope::Personal,
            update("api_key_user_permissions", "files = false", REGISTRAR_PERSONAL),
            update("api_key_user_permissions", "files = true", REGISTRAR_PERSONAL),
        ),
        (
            "original-group-grant",
            Scope::Group,
            update("api_key_group_permissions", "write = false", ORIGINAL_GROUP),
            update("api_key_group_permissions", "write = true", ORIGINAL_GROUP),
        ),
        (
            "current-group-grant",
            Scope::Group,
            update("api_key_group_permissions", "write = false", REGISTRAR_GROUP),
            update("api_key_group_permissions", "write = true", REGISTRAR_GROUP),
        ),
        (
            "original-membership",
            Scope::Group,
            format!(
                "delete from group_memberships where group_id = {AUTHORITY_GROUP} and user_id = {BOB}"
            ),
            format!(
                "insert into group_memberships (group_id, user_id, role)
                 values ({AUTHORITY_GROUP}, {BOB}, 'member'); {}",
                group_grant_restore()
            ),
        ),
        (
            "group-file-policy",
            Scope::Group,
            format!("update groups set file_editing = 'none' where id = {AUTHORITY_GROUP}"),
            format!("update groups set file_editing = 'members' where id = {AUTHORITY_GROUP}"),
        ),
        (
            "group-owner-disabled",
            Scope::Group,
            format!("update users set disabled_at = now() where id = {OWNER}"),
            format!("update users set disabled_at = null where id = {OWNER}"),
        ),
    ];
    for (index, (label, scope, revoke, restore)) in cases.into_iter().enumerate() {
        let attachment = Attachment::create(
            &server,
            scope,
            &format!("T6RACE{}2", char::from(KEY_DIGITS[index])),
            "race.txt",
        );
        let path = attachment.path();
        let payload = format!("hello {index}");
        let registrar = scope.registrar(&authority);
        let pending = authorize(&api, &path, scope.original(&authority), &payload, None).await;
        let before = attachment.snapshot(&server);

        let refused = revocation_race(&server, &path, registrar, &pending, &revoke).await;
        assert_eq!(
            refused.status,
            StatusCode::FORBIDDEN,
            "{label}: {refused:?}"
        );
        assert_eq!(refused.body, DENIED_BODY, "{label}: {refused:?}");
        assert_eq!(attachment.snapshot(&server), before, "{label}");

        server.sql(&restore);
        let registered = register(&api, &path, registrar, &pending).await;
        assert_eq!(
            registered.status,
            StatusCode::NO_CONTENT,
            "{label}: {registered:?}"
        );
        let snapshot = attachment.snapshot(&server);
        let repeated = register(&api, &path, registrar, &pending).await;
        assert_eq!(
            repeated.status,
            StatusCode::BAD_REQUEST,
            "{label}: {repeated:?}"
        );
        assert_eq!(attachment.snapshot(&server), snapshot, "{label}");
    }
}

#[tokio::test]
async fn locked_registration_commits_before_a_later_revocation() {
    let (server, authority) = authority_server().await;
    let api = server.api();
    let attachment = Attachment::create(&server, Scope::Personal, "T6FIRST2", "first.txt");
    let path = attachment.path();
    let original = &authority.original_personal;
    let registrar = &authority.registrar_personal;
    let pending = authorize(&api, &path, original, "hello", None).await;
    let before = attachment.snapshot(&server);

    let mut blocker = server.session();
    let blocker_pid = backend_pid(&mut blocker);
    assert_eq!(
        blocker.query(&format!(
            "begin; select 'held' from object \
             where library_id = {BOB_LIBRARY} and kind = 'item' and key = '{}' for update;",
            attachment.key
        )),
        "held"
    );
    let request = spawn_register(&server, &path, registrar, &pending);
    let registration = lock_waiter(&server, blocker_pid, "from object", None).await;
    let mut revoker = server.session();
    let revoker_pid = backend_pid(&mut revoker);
    revoker.send(&format!(
        "update api_keys set revoked_at = now() where id = {ORIGINAL_PERSONAL}; select 'revoked';"
    ));
    lock_waiter(&server, registration, "update api_keys", Some(revoker_pid)).await;
    assert!(
        !request.is_finished(),
        "registration answered during the lock wait"
    );
    assert_eq!(blocker.query("commit; select 'released';"), "released");
    let registered = request.await.expect("registration task");
    assert_eq!(revoker.receive(), "revoked");

    assert_eq!(registered.status, StatusCode::NO_CONTENT, "{registered:?}");
    let after = attachment.snapshot(&server);
    let version = LibraryVersion::new(library_version(&before).get() + 1);
    assert_eq!(registered.version(), Ok(version));
    assert_eq!(library_version(&after), version);
    assert_eq!(after["pending"], Value::Null);
    let current = api.get("/keys/current").key(original).send().await;
    assert_eq!(current.status, StatusCode::FORBIDDEN, "{current:?}");

    let repeated = register(&api, &path, registrar, &pending).await;
    assert_eq!(repeated.status, StatusCode::BAD_REQUEST, "{repeated:?}");
    assert_eq!(attachment.snapshot(&server), after);
    assert_eq!(download(&api, &path, registrar).await, b"hello");
}
