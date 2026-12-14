use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, Request, Response};
use crate::support::fixtures::{bob, listing_server, LISTING_KEY_ID};
use crate::support::ids::ApiToken;
use crate::support::login::web_session;
use crate::support::seed::{BOB, GROUP};
use crate::support::server::{Server, OWNER};
use crate::support::sessions::{log_in, log_out, password_session, renew, set_password, PASSWORD};

const ELSEWHERE: &str = "https://elsewhere.example.test";

enum Caller {
    Login(ApiToken),
    Cookie {
        origin: String,
        cookies: String,
        csrf: String,
    },
}

impl Caller {
    fn sign(&self, request: Request) -> Request {
        match self {
            Self::Login(token) => request.bearer(token),
            Self::Cookie {
                origin,
                cookies,
                csrf,
            } => request
                .header("Origin", origin)
                .header("Cookie", cookies)
                .header("X-Xotero-CSRF", csrf),
        }
    }
}

struct Call {
    method: Method,
    path: String,
    version: Option<i64>,
    body: Option<Value>,
}

fn call(method: Method, path: &str) -> Call {
    Call {
        method,
        path: path.to_owned(),
        version: None,
        body: None,
    }
}

impl Call {
    fn at(mut self, version: i64) -> Self {
        self.version = Some(version);
        self
    }

    fn json(mut self, body: Value) -> Self {
        self.body = Some(body);
        self
    }

    fn what(&self) -> String {
        format!("{} {}", self.method, self.path)
    }

    fn request(&self, api: &Api) -> Request {
        let mut request = api.request(self.method.clone(), &self.path);
        if let Some(version) = self.version {
            request = request.header("If-Match", &format!("\"{version}\""));
        }
        if let Some(body) = &self.body {
            request = request.json(body);
        }
        request
    }

    async fn by(&self, api: &Api, caller: &Caller) -> Response {
        caller.sign(self.request(api)).send().await
    }
}

fn identity() -> Value {
    json!({"issuer": "https://id.example.test", "subject": "bob-subject"})
}

fn every_route() -> Vec<Call> {
    let group = format!("/xotero/groups/{GROUP}");
    let admin_group = format!("/xotero/admin/groups/{GROUP}");
    let user = format!("/xotero/admin/users/{BOB}");
    vec![
        call(Method::GET, "/xotero/groups"),
        call(Method::POST, "/xotero/groups").json(json!({"name": "Refused"})),
        call(Method::GET, &group),
        call(Method::PATCH, &group)
            .at(1)
            .json(json!({"name": "Refused"})),
        call(Method::DELETE, &group).at(1),
        call(Method::PUT, &format!("{group}/members/{BOB}"))
            .at(1)
            .json(json!({"role": "member"})),
        call(Method::DELETE, &format!("{group}/members/{BOB}")).at(1),
        call(Method::POST, &format!("{group}/owner"))
            .at(1)
            .json(json!({"ownerUserID": BOB.get()})),
        call(Method::GET, "/xotero/admin/groups"),
        call(Method::POST, "/xotero/admin/groups")
            .json(json!({"name": "Refused", "ownerUserID": BOB.get()})),
        call(Method::GET, &admin_group),
        call(Method::PATCH, &admin_group)
            .at(1)
            .json(json!({"name": "Refused"})),
        call(Method::DELETE, &admin_group).at(1),
        call(Method::PUT, &format!("{admin_group}/members/{BOB}"))
            .at(1)
            .json(json!({"role": "member"})),
        call(Method::DELETE, &format!("{admin_group}/members/{BOB}")).at(1),
        call(Method::POST, &format!("{admin_group}/owner"))
            .at(1)
            .json(json!({"ownerUserID": BOB.get()})),
        call(Method::GET, "/xotero/admin/users"),
        call(Method::POST, "/xotero/admin/users").json(json!({
            "username": "refused",
            "displayName": "Refused",
            "issuer": "https://id.example.test",
            "subject": "refused-subject",
        })),
        call(Method::PATCH, &user).json(json!({"displayName": "Refused"})),
        call(Method::PUT, &format!("{user}/instance-admin")).json(json!({"enabled": true})),
        call(Method::POST, &format!("{user}/identities")).json(identity()),
        call(Method::DELETE, &format!("{user}/identities")).json(identity()),
        call(Method::GET, &format!("/xotero/admin/users/{OWNER}/keys")),
        call(
            Method::DELETE,
            &format!("/xotero/admin/users/{OWNER}/keys/{LISTING_KEY_ID}"),
        ),
    ]
}

fn audit(server: &Server<'_>) -> String {
    server.sql(
        "select coalesce(string_agg(concat_ws(' ', action, outcome, actor_user_id, \
         subject_user_id, subject_group_id, subject_key_id), E'\\n' order by id), '') \
         from audit_events \
         where action::text ~ '^(groups|admin|keys)\\.' \
            or action = 'authority.unlink-identity'",
    )
}

fn private(response: &Response, what: &str) {
    assert_eq!(
        response.header("Cache-Control"),
        Some("no-store"),
        "{what}: {response:?}"
    );
}

fn invalid_token(response: &Response, what: &str) {
    assert_eq!(
        response.status,
        StatusCode::UNAUTHORIZED,
        "{what}: {response:?}"
    );
    assert_eq!(
        response.single("WWW-Authenticate"),
        Ok(r#"Bearer error="invalid_token""#),
        "{what}"
    );
    private(response, what);
}

fn listed(response: &Response, name: &str) -> Vec<String> {
    response
        .headers
        .get_all(name)
        .iter()
        .flat_map(|value| value.to_str().expect("ASCII header value").split(','))
        .map(|entry| entry.trim().to_ascii_lowercase())
        .filter(|entry| !entry.is_empty())
        .collect()
}

fn any_origin(response: &Response, what: &str) {
    assert_eq!(
        response.single("Access-Control-Allow-Origin"),
        Ok("*"),
        "{what}: {response:?}"
    );
    assert_eq!(
        response.header("Access-Control-Allow-Credentials"),
        None,
        "{what}: {response:?}"
    );
}

fn group_version(server: &Server<'_>, group: i64) -> i64 {
    server
        .sql(&format!("select version from groups where id = {group}"))
        .parse()
        .expect("group version")
}

#[tokio::test]
async fn a_session_manages_groups_with_its_users_roles() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    bob(server, &[]);
    let alice = Caller::Login(password_session(server, "alice").await.access);
    let robert = Caller::Login(password_session(server, "bob").await.access);

    let groups = call(Method::GET, "/xotero/groups").by(&api, &alice).await;
    assert_eq!(groups.status, StatusCode::OK, "{groups:?}");
    private(&groups, "list");
    assert_eq!(groups.single("Total-Results"), Ok("1"), "{groups:?}");
    assert_eq!(
        groups.json()[0]["groupID"].to_string(),
        GROUP.to_string(),
        "{groups:?}"
    );
    let none = call(Method::GET, "/xotero/groups").by(&api, &robert).await;
    assert_eq!(none.status, StatusCode::OK, "{none:?}");
    assert_eq!(none.json(), json!([]));

    let path = format!("/xotero/groups/{GROUP}");
    let read = call(Method::GET, &path).by(&api, &alice).await;
    assert_eq!(read.status, StatusCode::OK, "{read:?}");
    assert_eq!(read.single("ETag"), Ok("\"1\""), "{read:?}");
    assert_eq!(read.json()["ownerUserID"], OWNER.get());
    for attempt in [
        call(Method::GET, &path),
        call(Method::PATCH, &path)
            .at(1)
            .json(json!({"name": "Taken"})),
        call(Method::DELETE, &path).at(1),
    ] {
        let refused = attempt.by(&api, &robert).await;
        assert_eq!(
            refused.status,
            StatusCode::FORBIDDEN,
            "another user's group, {}: {refused:?}",
            attempt.what()
        );
        private(&refused, &attempt.what());
    }

    let created = call(Method::POST, "/xotero/groups")
        .json(json!({"name": "Reading circle"}))
        .by(&api, &alice)
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{created:?}");
    let id = created.json()["groupID"].as_i64().expect("group ID");
    let path = format!("/xotero/groups/{id}");
    let member = format!("{path}/members/{BOB}");
    assert_eq!(
        server.sql(&format!(
            "select user_id || ' ' || role from group_memberships where group_id = {id}"
        )),
        format!("{OWNER} owner")
    );

    let unguarded = call(Method::PATCH, &path)
        .json(json!({"description": "Weekly"}))
        .by(&api, &alice)
        .await;
    assert_eq!(unguarded.status, StatusCode::PRECONDITION_REQUIRED);
    let patched = call(Method::PATCH, &path)
        .at(1)
        .json(json!({"description": "Weekly"}))
        .by(&api, &alice)
        .await;
    assert_eq!(patched.status, StatusCode::NO_CONTENT, "{patched:?}");
    let stale = call(Method::PATCH, &path)
        .at(1)
        .json(json!({"description": "Stale"}))
        .by(&api, &alice)
        .await;
    assert_eq!(stale.status, StatusCode::PRECONDITION_FAILED, "{stale:?}");

    let joined = call(Method::PUT, &member)
        .at(group_version(server, id))
        .json(json!({"role": "member"}))
        .by(&api, &alice)
        .await;
    assert_eq!(joined.status, StatusCode::NO_CONTENT, "{joined:?}");
    let seen = call(Method::GET, &path).by(&api, &robert).await;
    assert_eq!(seen.status, StatusCode::OK, "{seen:?}");
    let version = group_version(server, id);
    for attempt in [
        call(Method::PATCH, &path)
            .at(version)
            .json(json!({"name": "Mine"})),
        call(Method::DELETE, &path).at(version),
        call(Method::POST, &format!("{path}/owner"))
            .at(version)
            .json(json!({"ownerUserID": BOB.get()})),
    ] {
        let refused = attempt.by(&api, &robert).await;
        assert_eq!(
            refused.status,
            StatusCode::FORBIDDEN,
            "member, {}: {refused:?}",
            attempt.what()
        );
    }
    let left = call(Method::DELETE, &member)
        .at(version)
        .by(&api, &alice)
        .await;
    assert_eq!(left.status, StatusCode::NO_CONTENT, "{left:?}");
    let gone = call(Method::GET, &path).by(&api, &robert).await;
    assert_eq!(gone.status, StatusCode::FORBIDDEN, "{gone:?}");

    let promoted = call(Method::PUT, &member)
        .at(group_version(server, id))
        .json(json!({"role": "admin"}))
        .by(&api, &alice)
        .await;
    assert_eq!(promoted.status, StatusCode::NO_CONTENT, "{promoted:?}");
    let renamed = call(Method::PATCH, &path)
        .at(group_version(server, id))
        .json(json!({"name": "Robert's circle"}))
        .by(&api, &robert)
        .await;
    assert_eq!(renamed.status, StatusCode::NO_CONTENT, "{renamed:?}");
    let deleted = call(Method::DELETE, &path)
        .at(group_version(server, id))
        .by(&api, &robert)
        .await;
    assert_eq!(deleted.status, StatusCode::FORBIDDEN, "admin: {deleted:?}");

    let handed = call(Method::POST, &format!("{path}/owner"))
        .at(group_version(server, id))
        .json(json!({"ownerUserID": BOB.get()}))
        .by(&api, &alice)
        .await;
    assert_eq!(handed.status, StatusCode::NO_CONTENT, "{handed:?}");
    let deleted = call(Method::DELETE, &path)
        .at(group_version(server, id))
        .by(&api, &robert)
        .await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{deleted:?}");
    assert_eq!(
        server.sql(&format!("select count(*) from groups where id = {id}")),
        "0"
    );

    let recorded = server.sql(&format!(
        "select string_agg(concat_ws(' ', action, outcome, actor_user_id), ',' order by id) \
         from audit_events where action::text like 'groups.%' and subject_group_id = {id}"
    ));
    assert_eq!(
        recorded,
        format!(
            "groups.create success {OWNER},\
             groups.update denied,\
             groups.update success {OWNER},\
             groups.update denied {OWNER},\
             groups.set-member success {OWNER},\
             groups.read success {BOB},\
             groups.update denied {BOB},\
             groups.delete denied {BOB},\
             groups.transfer-owner denied {BOB},\
             groups.remove-member success {OWNER},\
             groups.read denied {BOB},\
             groups.set-member success {OWNER},\
             groups.update success {BOB},\
             groups.delete denied {BOB},\
             groups.transfer-owner success {OWNER},\
             groups.delete success {BOB}"
        )
    );
}

#[tokio::test]
async fn a_session_administers_only_as_an_instance_admin() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    bob(server, &[]);
    let alice = Caller::Login(password_session(server, "alice").await.access);
    let robert = Caller::Login(password_session(server, "bob").await.access);

    for attempt in every_route()
        .into_iter()
        .filter(|attempt| attempt.path.starts_with("/xotero/admin/"))
    {
        let refused = attempt.by(&api, &robert).await;
        assert_eq!(
            refused.status,
            StatusCode::FORBIDDEN,
            "not an instance admin, {}: {refused:?}",
            attempt.what()
        );
        private(&refused, &attempt.what());
    }
    assert_eq!(
        server.sql(&format!(
            "select count(*) from audit_events \
             where actor_user_id = {BOB} and outcome = 'denied' \
               and action::text ~ '^(groups|admin|keys)\\.|^authority\\.unlink'"
        )),
        "16"
    );

    let users = call(Method::GET, "/xotero/admin/users")
        .by(&api, &alice)
        .await;
    assert_eq!(users.status, StatusCode::OK, "{users:?}");
    private(&users, "users");
    let listed: Vec<i64> = users
        .json()
        .as_array()
        .expect("users")
        .iter()
        .map(|user| user["userID"].as_i64().expect("user ID"))
        .collect();
    assert!(listed.contains(&BOB.get()), "{users:?}");
    let created = call(Method::POST, "/xotero/admin/users")
        .json(json!({
            "username": "carol",
            "displayName": "Carol",
            "issuer": "https://id.example.test",
            "subject": "carol-subject",
        }))
        .by(&api, &alice)
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{created:?}");
    let user = format!("/xotero/admin/users/{BOB}");
    for attempt in [
        call(Method::PATCH, &user).json(json!({"displayName": "Robert"})),
        call(Method::POST, &format!("{user}/identities")).json(identity()),
        call(Method::DELETE, &format!("{user}/identities")).json(identity()),
        call(Method::PUT, &format!("{user}/instance-admin")).json(json!({"enabled": true})),
    ] {
        let done = attempt.by(&api, &alice).await;
        assert_eq!(
            done.status,
            StatusCode::NO_CONTENT,
            "{}: {done:?}",
            attempt.what()
        );
    }
    assert_eq!(
        server.sql(&format!(
            "select display_name || ' ' || exists(select 1 from instance_admins where user_id = {BOB}) \
             from users where id = {BOB}"
        )),
        "Robert true"
    );

    let groups = call(Method::GET, "/xotero/admin/groups")
        .by(&api, &alice)
        .await;
    assert_eq!(groups.status, StatusCode::OK, "{groups:?}");
    assert_eq!(groups.single("Total-Results"), Ok("1"), "{groups:?}");
    let allocated = call(Method::POST, "/xotero/admin/groups")
        .json(json!({"name": "Allocated", "ownerUserID": BOB.get()}))
        .by(&api, &alice)
        .await;
    assert_eq!(allocated.status, StatusCode::CREATED, "{allocated:?}");
    let id = allocated.json()["groupID"].as_i64().expect("group ID");
    let read = call(Method::GET, &format!("/xotero/admin/groups/{id}"))
        .by(&api, &alice)
        .await;
    assert_eq!(read.status, StatusCode::OK, "{read:?}");
    assert_eq!(read.json()["ownerUserID"], BOB.get());

    let keys = call(Method::GET, &format!("/xotero/admin/users/{OWNER}/keys"))
        .by(&api, &alice)
        .await;
    assert_eq!(keys.status, StatusCode::OK, "{keys:?}");
    private(&keys, "keys");
    assert_eq!(keys.json()[0]["id"], LISTING_KEY_ID, "{keys:?}");
    let revoked = call(
        Method::DELETE,
        &format!("/xotero/admin/users/{OWNER}/keys/{LISTING_KEY_ID}"),
    )
    .by(&api, &alice)
    .await;
    assert_eq!(revoked.status, StatusCode::NO_CONTENT, "{revoked:?}");
    assert_eq!(
        server.sql(&format!(
            "select revoked_at is not null from api_keys where id = {LISTING_KEY_ID}"
        )),
        "t"
    );
    assert_eq!(
        server.sql(&format!(
            "select count(*) from audit_events \
             where actor_user_id = {OWNER} and outcome = 'success' \
               and action in ('admin.users', 'admin.create-user', 'admin.update-user', \
                              'admin.set-role', 'admin.link-identity', \
                              'authority.unlink-identity', 'groups.list', 'groups.create', \
                              'groups.read', 'keys.list', 'keys.revoke')"
        )),
        "11"
    );
}

#[tokio::test]
async fn an_ended_session_or_a_key_answers_401_on_every_management_route() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    bob(server, &[]);
    set_password(server, "alice", PASSWORD).await;
    let first = log_in(&api, "alice").await;
    let renewed = renew(&api, &first).await;
    let expired = log_in(&api, "alice").await;
    server.sql(&format!(
        "update sessions set expires_at = now() - interval '1 second' \
         where access_hash = sha256('{}'::bytea)",
        expired.access.as_str()
    ));
    let logged_out = log_in(&api, "alice").await;
    log_out(&api, &logged_out).await;
    let before = (
        server.sql("select count(*) from groups"),
        server.sql("select count(*) from users"),
        server.sql("select count(*) from api_keys where revoked_at is null"),
    );

    let ended = [
        ("unknown", ApiToken::new(&format!("xoa{}", "0".repeat(64)))),
        ("malformed", ApiToken::new("xoa123")),
        ("superseded", first.access.clone()),
        ("expired", expired.access.clone()),
        ("logged out", logged_out.access.clone()),
    ];
    for attempt in every_route() {
        for (what, token) in &ended {
            let refused = attempt.by(&api, &Caller::Login(token.clone())).await;
            invalid_token(&refused, &format!("{what}, {}", attempt.what()));
        }
        for refused in [
            attempt.request(&api).bearer(&listing.key).send().await,
            attempt.request(&api).key(&listing.key).send().await,
        ] {
            assert_eq!(
                refused.status,
                StatusCode::UNAUTHORIZED,
                "API key, {}: {refused:?}",
                attempt.what()
            );
            private(&refused, &attempt.what());
        }
    }
    let alive = call(Method::GET, "/xotero/groups")
        .by(&api, &Caller::Login(renewed.access.clone()))
        .await;
    assert_eq!(alive.status, StatusCode::OK, "{alive:?}");

    let disabled = log_in(&api, "alice").await;
    server.sql(&format!(
        "update users set disabled_at = now() where id = {OWNER}"
    ));
    let refused = call(Method::GET, "/xotero/admin/users")
        .by(&api, &Caller::Login(disabled.access.clone()))
        .await;
    invalid_token(&refused, "disabled user");
    server.sql(&format!(
        "update users set disabled_at = null where id = {OWNER}"
    ));

    assert_eq!(
        (
            server.sql("select count(*) from groups"),
            server.sql("select count(*) from users"),
            server.sql("select count(*) from api_keys where revoked_at is null"),
        ),
        before
    );
    assert_eq!(
        server.sql(
            "select count(*) from audit_events \
             where actor_user_id is not null and outcome <> 'denied' \
               and action::text ~ '^(groups|admin|keys)\\.'"
        ),
        "1"
    );
}

struct Script<'c> {
    api: Api,
    caller: &'c Caller,
    answers: Vec<String>,
}

impl Script<'_> {
    async fn run(&mut self, step: Call) -> Response {
        let response = step.by(&self.api, self.caller).await;
        let mut body = if response.body.is_empty() {
            Value::Null
        } else {
            response.json()
        };
        if let Some(rows) = body.as_array_mut() {
            for row in rows.iter_mut().filter_map(Value::as_object_mut) {
                row.retain(|name, _| !name.ends_with("At"));
            }
        }
        self.answers.push(format!(
            "{} -> {} {body} etag={:?} total={:?} cache={:?}",
            step.what(),
            response.status,
            response.header("ETag"),
            response.header("Total-Results"),
            response.header("Cache-Control"),
        ));
        response
    }
}

async fn steps(server: &Server<'_>, caller: &Caller) -> Vec<String> {
    let mut script = Script {
        api: server.api(),
        caller,
        answers: Vec::new(),
    };
    script.run(call(Method::GET, "/xotero/groups")).await;
    script
        .run(call(Method::GET, &format!("/xotero/groups/{GROUP}")))
        .await;
    let created = script
        .run(call(Method::POST, "/xotero/groups").json(json!({"name": "Reading circle"})))
        .await;
    let id = created.json()["groupID"].as_i64().expect("group ID");
    let path = format!("/xotero/groups/{id}");
    let member = format!("{path}/members/{BOB}");
    for step in [
        call(Method::PATCH, &path)
            .at(1)
            .json(json!({"description": "Weekly"})),
        call(Method::PATCH, &path)
            .at(1)
            .json(json!({"description": "Stale"})),
        call(Method::PUT, &member)
            .at(2)
            .json(json!({"role": "member"})),
        call(Method::DELETE, &member).at(3),
        call(Method::PUT, &member)
            .at(4)
            .json(json!({"role": "admin"})),
        call(Method::POST, &format!("{path}/owner"))
            .at(5)
            .json(json!({"ownerUserID": BOB.get()})),
        call(Method::DELETE, &path).at(6),
        call(Method::GET, "/xotero/admin/groups"),
        call(Method::GET, &format!("/xotero/admin/groups/{id}")),
        call(Method::POST, "/xotero/admin/groups")
            .json(json!({"name": "Allocated", "ownerUserID": BOB.get()})),
        call(Method::GET, "/xotero/admin/users"),
        call(Method::POST, "/xotero/admin/users").json(json!({
            "username": "carol",
            "displayName": "Carol",
            "issuer": "https://id.example.test",
            "subject": "carol-subject",
        })),
    ] {
        script.run(step).await;
    }
    let user = format!("/xotero/admin/users/{BOB}");
    for step in [
        call(Method::PATCH, &user).json(json!({"displayName": "Robert"})),
        call(Method::POST, &format!("{user}/identities")).json(identity()),
        call(Method::DELETE, &format!("{user}/identities")).json(identity()),
        call(Method::PUT, &format!("{user}/instance-admin")).json(json!({"enabled": true})),
        call(Method::GET, &format!("/xotero/admin/users/{OWNER}/keys")),
        call(
            Method::DELETE,
            &format!("/xotero/admin/users/{OWNER}/keys/{LISTING_KEY_ID}"),
        ),
        call(Method::DELETE, &format!("/xotero/groups/{GROUP}")).at(1),
    ] {
        script.run(step).await;
    }
    script.answers
}

async fn compared(cookie: bool) -> (Vec<String>, String) {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    bob(server, &[]);
    let access = password_session(server, "alice").await.access;
    let origin = server.public_url();
    let (cookies, csrf) = web_session(&api, &origin).await;
    let caller = if cookie {
        Caller::Cookie {
            origin,
            cookies,
            csrf,
        }
    } else {
        Caller::Login(access)
    };
    let answers = steps(server, &caller).await;
    (answers, audit(server))
}

#[tokio::test]
async fn a_session_gets_the_answers_and_audit_of_the_same_users_cookie() {
    let (cookie_answers, cookie_audit) = compared(true).await;
    let (login_answers, login_audit) = compared(false).await;
    assert_eq!(login_answers, cookie_answers);
    assert_eq!(login_audit, cookie_audit);
    assert!(
        cookie_answers
            .iter()
            .all(|answer| !answer.contains("-> 401")),
        "{cookie_answers:#?}"
    );
}

#[tokio::test]
async fn the_management_routes_answer_any_origin_without_credentials() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    let alice = password_session(server, "alice").await;

    for attempt in every_route() {
        let what = attempt.what();
        let method = attempt.method.as_str();
        let answer = api
            .request(Method::OPTIONS, &attempt.path)
            .header("Origin", ELSEWHERE)
            .header("Access-Control-Request-Method", method)
            .header(
                "Access-Control-Request-Headers",
                "authorization,content-type,if-match",
            )
            .send()
            .await;
        assert!(answer.status.is_success(), "{what}: {answer:?}");
        any_origin(&answer, &what);
        assert!(
            listed(&answer, "Access-Control-Allow-Methods").contains(&method.to_ascii_lowercase()),
            "{what}: {answer:?}"
        );
        let headers = listed(&answer, "Access-Control-Allow-Headers");
        for header in ["authorization", "content-type", "if-match"] {
            assert!(headers.contains(&header.to_owned()), "{what}: {answer:?}");
        }
    }

    let read = api
        .get(&format!("/xotero/groups/{GROUP}"))
        .bearer(&alice.access)
        .header("Origin", ELSEWHERE)
        .send()
        .await;
    assert_eq!(read.status, StatusCode::OK, "{read:?}");
    any_origin(&read, "read");
    let exposed = listed(&read, "Access-Control-Expose-Headers");
    assert!(exposed.contains(&"etag".to_owned()), "{read:?}");
    let created = api
        .post("/xotero/groups")
        .bearer(&alice.access)
        .header("Origin", ELSEWHERE)
        .json(&json!({"name": "From elsewhere"}))
        .send()
        .await;
    assert_eq!(created.status, StatusCode::CREATED, "{created:?}");
    any_origin(&created, "create");
    let users = api
        .get("/xotero/admin/users")
        .bearer(&alice.access)
        .header("Origin", ELSEWHERE)
        .send()
        .await;
    assert_eq!(users.status, StatusCode::OK, "{users:?}");
    any_origin(&users, "users");
    let refused = api
        .get("/xotero/admin/users")
        .bearer(&ApiToken::new(&format!("xoa{}", "0".repeat(64))))
        .header("Origin", ELSEWHERE)
        .send()
        .await;
    invalid_token(&refused, "unknown");
    any_origin(&refused, "unknown");
    assert!(
        listed(&refused, "Access-Control-Expose-Headers").contains(&"www-authenticate".to_owned()),
        "{refused:?}"
    );
}
