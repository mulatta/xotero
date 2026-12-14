use std::time::{Duration, Instant};

use reqwest::{Method, StatusCode};
use serde_json::json;

use crate::support::api::{Api, Request, Response};
use crate::support::ids::{ApiToken, Library, UserId};
use crate::support::server::{Keys, Server, ServerConfig, Uninitialized, OWNER, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::{password_session, set_password, LOGIN, PASSWORD};

const ACCEPT: &str = "/xotero/auth/accept";
const ORIGIN: &str = "https://elsewhere.example.test";
const LOCK_WAIT_TIMEOUT: Duration = Duration::from_secs(10);

async fn started() -> Server<'static> {
    Server::start(Services::shared().await, ServerConfig::new(Keys::None))
        .await
        .expect("server starts")
}

struct Invitation {
    token: String,
    expires: String,
    log: String,
}

fn line<'a>(log: &'a str, label: &str) -> &'a str {
    log.lines()
        .find_map(|line| line.strip_prefix(label))
        .unwrap_or_else(|| panic!("{label}: {log}"))
}

async fn invite(
    server: &Server<'_>,
    username: &str,
    display_name: &str,
) -> Result<Invitation, String> {
    let run = server
        .run([
            "user",
            "invite",
            "--username",
            username,
            "--display-name",
            display_name,
        ])
        .await;
    if !run.status.success() {
        return Err(run.log);
    }
    Ok(Invitation {
        token: line(&run.log, &format!("link: {ACCEPT}#")).to_owned(),
        expires: line(&run.log, "expires: ").to_owned(),
        log: run.log,
    })
}

async fn invited(server: &Server<'_>, username: &str) -> Invitation {
    invite(server, username, username)
        .await
        .unwrap_or_else(|log| panic!("invite {username}: {log}"))
}

async fn accept(api: &Api, token: &str, password: &str) -> Response {
    api.post(ACCEPT)
        .json(&json!({"token": token, "password": password}))
        .send()
        .await
}

fn accepted(response: &Response) {
    assert_eq!(response.status, StatusCode::NO_CONTENT, "{response:?}");
    assert_eq!(response.header("cache-control"), Some("no-store"));
    assert_eq!(response.header("set-cookie"), None);
    assert!(response.body.is_empty(), "{response:?}");
}

fn accounts(server: &Server<'_>) -> String {
    server.sql(
        "select (select count(*) from users) || '/' || (select count(*) from library) \
         || '/' || (select count(*) from personal_libraries)",
    )
}

fn user_named(server: &Server<'_>, username: &str) -> String {
    server.sql(&format!(
        "select coalesce(string_agg(id::text, ','), 'none') from users \
         where lower(username) = lower('{username}')"
    ))
}

fn expire(server: &Server<'_>, username: &str) {
    server.sql(&format!(
        "update invitations set created_at = created_at - interval '8 days', \
         expires_at = expires_at - interval '8 days' where username = '{username}'"
    ));
}

fn add_identity_only_admin(server: &Server<'_>, username: &str) -> String {
    let user = add_user(server, username);
    server.sql(&format!(
        "with i as (insert into external_identities(issuer, subject, user_id) \
                    values ('https://id.example.test', '{username}-subject', {user}) \
                    returning user_id), \
              a as (insert into instance_admins(user_id) select user_id from i returning user_id) \
         select user_id from a"
    ))
}

fn add_user(server: &Server<'_>, username: &str) -> String {
    server.sql(&format!(
        "with l as (insert into library(version, kind) values (0, 'personal') returning id), \
              u as (insert into users(username, display_name) \
                    values ('{username}', '{username}') returning id), \
              p as (insert into personal_libraries(user_id, library_id) \
                    select u.id, l.id from u, l returning user_id) \
         select user_id from p"
    ))
}

struct Administrator {
    api: Api,
    access: ApiToken,
}

impl Administrator {
    async fn of(server: &Server<'_>) -> Self {
        let access = password_session(server, OWNER_USERNAME).await.access;
        Self {
            api: server.api(),
            access,
        }
    }

    fn request(&self, method: Method, path: &str) -> Request {
        self.api.request(method, path).bearer(&self.access)
    }

    async fn set_disabled(&self, user: &str, disabled: bool) -> StatusCode {
        self.request(Method::PATCH, &format!("/xotero/admin/users/{user}"))
            .json(&json!({"disabled": disabled}))
            .send()
            .await
            .status
    }

    async fn make_admin(&self, user: &str) -> StatusCode {
        self.set_admin(user, true).await
    }

    async fn set_admin(&self, user: &str, enabled: bool) -> StatusCode {
        self.request(
            Method::PUT,
            &format!("/xotero/admin/users/{user}/instance-admin"),
        )
        .json(&json!({"enabled": enabled}))
        .send()
        .await
        .status
    }

    async fn link(&self, user: &str, subject: &str) -> StatusCode {
        self.request(
            Method::POST,
            &format!("/xotero/admin/users/{user}/identities"),
        )
        .json(&json!({"issuer": "https://id.example.test", "subject": subject}))
        .send()
        .await
        .status
    }
}

#[tokio::test]
async fn an_invited_user_sets_a_password_logs_in_and_reads_the_new_library() {
    let server = started().await;
    let api = server.api();
    let before = accounts(&server);

    let invitation = invite(&server, "alice", "Alice Liddell").await.unwrap();
    assert!(!invitation.log.contains("token: "), "{}", invitation.log);
    assert!(invitation.token.starts_with("xoi"), "{}", invitation.token);
    assert_eq!(invitation.token.len(), 67, "{}", invitation.token);
    assert_eq!(
        server.sql(
            "select to_char(expires_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') \
             || '|' || (expires_at - created_at) from invitations"
        ),
        format!("{}|7 days", invitation.expires)
    );
    assert_eq!(
        server.sql(&format!(
            "select count(*) from invitations \
             where token_hash = sha256(convert_to('{}', 'UTF8'))",
            invitation.token
        )),
        "1"
    );
    assert_eq!(accounts(&server), before);
    assert_eq!(user_named(&server, "alice"), "none");

    accepted(&accept(&api, &invitation.token, PASSWORD).await);
    let user = user_named(&server, "alice");
    assert_eq!(
        server.sql(&format!(
            "select display_name || '|' || left(password_hash, 10) || '|' || \
             (select count(*) from external_identities where user_id = {user}) || '|' || \
             (select l.kind || ':' || l.version from personal_libraries p \
              join library l on l.id = p.library_id where p.user_id = {user}) \
             from users where id = {user} and disabled_at is null"
        )),
        "Alice Liddell|$argon2id$|0|personal:0"
    );
    assert_eq!(
        server.sql(&format!(
            "select count(*) from instance_admins where user_id = {user}"
        )),
        "0"
    );

    let login = api
        .post(LOGIN)
        .json(&json!({"username": "ALICE", "password": PASSWORD}))
        .send()
        .await;
    assert_eq!(login.status, StatusCode::OK, "{login:?}");
    let access = ApiToken::new(login.json()["accessToken"].as_str().expect("access token"));
    let library = Library::User(UserId::new(user.parse().expect("user ID")));
    let items = api
        .get(&library.path("/items"))
        .bearer(&access)
        .send()
        .await;
    assert_eq!(items.status, StatusCode::OK, "{items:?}");
    assert_eq!(items.json(), json!([]));
    let created = api
        .post(&library.path("/items"))
        .bearer(&access)
        .header("If-Unmodified-Since-Version", "0")
        .json(&json!([{"itemType": "book", "title": "Through the Looking-Glass"}]))
        .send()
        .await;
    assert_eq!(created.status, StatusCode::OK, "{created:?}");
    assert!(
        created.json()["successful"]["0"]["key"].is_string(),
        "{created:?}"
    );

    assert_eq!(
        server.sql(
            "select string_agg(action || ':' || outcome || ':' || \
             coalesce(actor_user_id::text, '-') || ':' || coalesce(subject_user_id::text, '-'), \
             ',' order by id) from audit_events \
             where action::text like '%invit%' \
             group by request_id"
        ),
        format!(
            "authority.invite-user:success:-:-,authority.accept-invitation:success:{user}:{user}"
        )
    );
    let log = server.log();
    assert!(!log.contains(&invitation.token[3..]), "{log}");
    assert!(!log.contains(PASSWORD), "{log}");
}

#[tokio::test]
async fn every_refused_invitation_answers_alike_and_a_weak_password_keeps_it_open() {
    let server = started().await;
    let api = server.api();
    let open = invited(&server, "invitee").await;
    let expired = invited(&server, "expired").await;
    expire(&server, "expired");
    let used = invited(&server, "used").await;
    accepted(&accept(&api, &used.token, PASSWORD).await);
    let before = accounts(&server);

    let unknown = format!("xoi{}", "0".repeat(64));
    let mut answers = Vec::new();
    for (what, token) in [
        ("unknown", unknown.as_str()),
        ("malformed", "not-an-invitation"),
        ("upper case", &open.token.to_uppercase()),
        ("expired", &expired.token),
        ("accepted", &used.token),
    ] {
        let answer = accept(&api, token, PASSWORD).await;
        assert_eq!(
            answer.status,
            StatusCode::UNAUTHORIZED,
            "{what}: {answer:?}"
        );
        assert_eq!(answer.header("cache-control"), Some("no-store"), "{what}");
        answers.push(answer.json());
    }
    assert!(
        answers.windows(2).all(|pair| pair[0] == pair[1]),
        "{answers:?}"
    );
    assert_eq!(accounts(&server), before);

    for (what, password) in [("short", "a".repeat(11)), ("long", "a".repeat(129))] {
        let answer = accept(&api, &open.token, &password).await;
        assert_eq!(answer.status, StatusCode::BAD_REQUEST, "{what}: {answer:?}");
        assert_eq!(answer.header("cache-control"), Some("no-store"), "{what}");
        let reason = answer.json()["error"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        assert!(reason.contains("characters"), "{what}: {reason}");
    }
    for body in [
        json!({"token": open.token}),
        json!({"token": open.token, "password": PASSWORD, "username": "other"}),
    ] {
        let answer = api.post(ACCEPT).json(&body).send().await;
        assert_eq!(answer.status, StatusCode::BAD_REQUEST, "{body}: {answer:?}");
    }
    assert_eq!(accounts(&server), before);
    accepted(&accept(&api, &open.token, &"é".repeat(12)).await);
    assert_ne!(user_named(&server, "invitee"), "none");
}

#[tokio::test]
async fn the_accept_route_answers_no_other_origin() {
    let server = started().await;
    let api = server.api();
    let preflight = api
        .request(Method::OPTIONS, ACCEPT)
        .header("Origin", ORIGIN)
        .header("Access-Control-Request-Method", "POST")
        .header("Access-Control-Request-Headers", "content-type")
        .send()
        .await;
    assert_eq!(
        preflight.header("access-control-allow-origin"),
        None,
        "{preflight:?}"
    );
    let invitation = invited(&server, "crossing").await;
    let answer = api
        .post(ACCEPT)
        .header("Origin", ORIGIN)
        .json(&json!({"token": invitation.token, "password": PASSWORD}))
        .send()
        .await;
    accepted(&answer);
    assert_eq!(answer.header("access-control-allow-origin"), None);
}

#[tokio::test]
async fn an_account_or_an_open_invitation_holds_a_username() {
    let server = started().await;

    let taken = invite(&server, &OWNER_USERNAME.to_uppercase(), "Owner").await;
    assert!(taken.is_err(), "an account holds the name");
    assert_eq!(server.sql("select count(*) from invitations"), "0");

    let first = invited(&server, "carol").await;
    let again = invite(&server, "CAROL", "Carol").await;
    assert!(again.is_err(), "an open invitation holds the name");
    assert_eq!(user_named(&server, "carol"), "none");

    expire(&server, "carol");
    let second = invited(&server, "Carol").await;
    assert_ne!(second.token, first.token);
    assert_eq!(
        accept(&server.api(), &first.token, PASSWORD).await.status,
        StatusCode::UNAUTHORIZED
    );

    add_user(&server, "dave");
    assert!(invite(&server, "DAVE", "Dave").await.is_err());
    assert_eq!(
        server.sql("select count(*) from invitations where lower(username) = 'dave'"),
        "0"
    );
}

#[tokio::test]
async fn an_invitation_that_is_never_accepted_leaves_nothing_behind() {
    let server = started().await;
    let before = accounts(&server);
    let invitation = invited(&server, "frank").await;
    expire(&server, "frank");
    assert_eq!(
        accept(&server.api(), &invitation.token, PASSWORD)
            .await
            .status,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(accounts(&server), before);
    assert_eq!(user_named(&server, "frank"), "none");
    assert_eq!(
        server.sql(
            "select count(*) from audit_events \
             where action = 'authority.accept-invitation'"
        ),
        "0"
    );
}

async fn lock_waiters(server: &Server<'_>, count: usize) {
    let deadline = Instant::now() + LOCK_WAIT_TIMEOUT;
    loop {
        let waiting: usize = server
            .sql(
                "select count(*) from pg_stat_activity \
                 where datname = current_database() and wait_event_type = 'Lock'",
            )
            .parse()
            .expect("count");
        if waiting >= count {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "{waiting} of {count} accepts wait"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn two_accepts_of_one_token_create_one_account() {
    let server = started().await;
    let invitation = invited(&server, "erin").await;
    let before = accounts(&server);

    let mut blocker = server.session();
    assert_eq!(
        blocker.query("begin; select 'held' from invitations where username = 'erin' for update;"),
        "held"
    );
    let requests = ["first password", "second password"].map(|password| {
        let api = server.api();
        let token = invitation.token.clone();
        tokio::spawn(async move { accept(&api, &token, password).await.status })
    });
    lock_waiters(&server, 2).await;
    assert_eq!(blocker.query("commit; select 'released';"), "released");
    let mut statuses = Vec::new();
    for request in requests {
        statuses.push(request.await.expect("accept task"));
    }
    statuses.sort();
    assert_eq!(statuses, [StatusCode::NO_CONTENT, StatusCode::UNAUTHORIZED]);

    let user = user_named(&server, "erin");
    assert!(!user.contains(','), "{user}");
    assert_eq!(
        server.sql(&format!(
            "select count(*) from personal_libraries where user_id = {user}"
        )),
        "1"
    );
    let (users, rest) = before.split_once('/').expect("account counts");
    let users: u32 = users.parse().expect("user count");
    let (libraries, personal) = rest.split_once('/').expect("account counts");
    assert_eq!(
        accounts(&server),
        format!(
            "{}/{}/{}",
            users + 1,
            libraries.parse::<u32>().expect("library count") + 1,
            personal.parse::<u32>().expect("personal count") + 1
        )
    );
    assert_eq!(
        server.sql(
            "select count(*) from audit_events \
             where action = 'authority.accept-invitation'"
        ),
        "1"
    );
}

#[tokio::test]
async fn a_password_counts_as_a_credential_for_administrators() {
    let server = started().await;
    let administrator = Administrator::of(&server).await;
    let password_only = add_user(&server, "grace");
    set_password(&server, "grace", PASSWORD).await;
    let without_credential = add_user(&server, "henry");
    let identity_only = add_user(&server, "iris");
    assert_eq!(
        administrator.link(&identity_only, "iris-subject").await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        administrator.link(&password_only, "grace-subject").await,
        StatusCode::NO_CONTENT
    );

    assert_eq!(
        administrator.make_admin(&password_only).await,
        StatusCode::NO_CONTENT
    );
    for user in [&without_credential, &identity_only] {
        assert_eq!(
            administrator.make_admin(user).await,
            StatusCode::CONFLICT,
            "{user}"
        );
    }
    for (user, enabled) in [
        (&password_only, StatusCode::NO_CONTENT),
        (&without_credential, StatusCode::CONFLICT),
        (&identity_only, StatusCode::CONFLICT),
    ] {
        assert_eq!(
            administrator.set_disabled(user, true).await,
            StatusCode::NO_CONTENT,
            "{user}"
        );
        assert_eq!(
            administrator.set_disabled(user, false).await,
            enabled,
            "{user}"
        );
    }
    assert_eq!(
        server.sql(&format!(
            "select string_agg(u.id || ':' || (u.disabled_at is null) || ':' || \
             (a.user_id is not null), ',' order by u.id) from users u \
             left join instance_admins a on a.user_id = u.id \
             where u.id in ({password_only}, {without_credential}, {identity_only})"
        )),
        format!(
            "{password_only}:true:true,{without_credential}:false:false,\
             {identity_only}:false:false"
        )
    );
    assert_eq!(
        server.sql(&format!(
            "select count(*) from external_identities \
             where user_id in ({password_only}, {identity_only})"
        )),
        "2"
    );
}

fn observable(response: &Response) -> (StatusCode, Vec<(String, String)>, Vec<u8>) {
    let mut headers: Vec<_> = response
        .headers
        .iter()
        .filter(|(name, _)| *name != "date")
        .map(|(name, value)| {
            (
                name.to_string(),
                value.to_str().expect("ASCII header value").to_owned(),
            )
        })
        .collect();
    headers.sort();
    (response.status, headers, response.body.clone())
}

#[tokio::test]
async fn the_users_path_answers_post_like_any_method_it_does_not_support() {
    let server = started().await;
    let administrator = Administrator::of(&server).await;
    let before = accounts(&server);
    let events = server.sql("select count(*) from audit_events");
    let body = json!({
        "username": "judy",
        "displayName": "judy",
        "issuer": "https://id.example.test",
        "subject": "judy-subject",
    });

    for credential in [Some(&administrator.access), None] {
        let send = |method: Method| {
            let request = administrator
                .api
                .request(method, "/xotero/admin/users")
                .json(&body);
            match credential {
                Some(access) => request.bearer(access),
                None => request,
            }
            .send()
        };
        let posted = observable(&send(Method::POST).await);
        for method in [Method::PUT, Method::DELETE] {
            let unsupported = observable(&send(method.clone()).await);
            assert_eq!(unsupported.0, StatusCode::METHOD_NOT_ALLOWED, "{method}");
            assert_eq!(
                posted,
                unsupported,
                "{method}, credential {}",
                credential.is_some()
            );
        }
    }
    assert_eq!(accounts(&server), before);
    assert_eq!(user_named(&server, "judy"), "none");
    assert_eq!(
        server.sql("select count(*) from external_identities where subject = 'judy-subject'"),
        "0"
    );
    assert_eq!(server.sql("select count(*) from audit_events"), events);
}

#[tokio::test]
async fn only_administrators_who_can_sign_in_keep_the_last_one() {
    let server = started().await;
    let administrator = Administrator::of(&server).await;
    let owner = OWNER.to_string();
    let first = add_identity_only_admin(&server, "kim");
    let second = add_identity_only_admin(&server, "lee");

    assert_eq!(
        administrator.set_disabled(&owner, true).await,
        StatusCode::CONFLICT
    );
    assert_eq!(
        administrator.set_admin(&owner, false).await,
        StatusCode::CONFLICT
    );
    assert_eq!(
        administrator.set_admin(&first, false).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        administrator.set_disabled(&second, true).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        server.sql(&format!(
            "select string_agg(u.id || ':' || (u.disabled_at is null) || ':' || \
             (a.user_id is not null), ',' order by u.id) from users u \
             left join instance_admins a on a.user_id = u.id \
             where u.id in ({owner}, {first}, {second})"
        )),
        format!("{owner}:true:true,{first}:true:false,{second}:false:true")
    );

    set_password(&server, "kim", PASSWORD).await;
    assert_eq!(
        administrator.make_admin(&first).await,
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        administrator.set_disabled(&owner, true).await,
        StatusCode::NO_CONTENT
    );
}

#[tokio::test]
async fn a_database_with_only_an_identity_only_administrator_still_serves() {
    let services = Services::shared().await;
    let fresh = Uninitialized::new(services).await;
    let migrate = fresh.run(["migrate"]).await;
    assert!(migrate.status.success(), "{}", migrate.log);
    fresh.sql(
        "insert into users (id, username, display_name) values (1, 'legacy', 'Legacy'); \
         insert into library (kind) values ('personal'); \
         insert into personal_libraries (user_id, library_id) values (1, 1); \
         insert into external_identities (issuer, subject, user_id) \
             values ('https://id.example.test', 'legacy-subject', 1); \
         insert into instance_admins (user_id) values (1); \
         insert into bootstrap_state (name) values ('identity'), ('instance-admin'); \
         select setval(pg_get_serial_sequence('users', 'id'), 1)",
    );

    let server = fresh
        .start(ServerConfig::new(Keys::None))
        .await
        .expect("an identity-only administrator does not block startup");
    let api = server.api();
    let refused = api
        .post(LOGIN)
        .json(&json!({"username": "legacy", "password": PASSWORD}))
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::UNAUTHORIZED, "{refused:?}");

    let legacy = password_session(&server, "legacy").await.access;
    let users = api.get("/xotero/admin/users").bearer(&legacy).send().await;
    assert_eq!(users.status, StatusCode::OK, "{users:?}");
}
