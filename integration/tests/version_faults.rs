use std::fmt;

use reqwest::header::CONTENT_TYPE;
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, HeaderError, Request, Response};
use crate::support::ids::{ApiToken, GroupId, Library, LibraryVersion, ObjectKey};
use crate::support::seed::{self, KeyAuth, BOB, GROUP, GROUP_LIBRARY};
use crate::support::server::{Server, OWNER, OWNER_LIBRARY};

const INSUFFICIENT_PRIVILEGE: &str = "42501";
const HELLO_MD5: &str = "5d41402abc4b2a76b9719d911017c592";
const ZERO_MD5: &str = "00000000000000000000000000000000";
const FORM: &str = "application/x-www-form-urlencoded";

const ACL: &str = "select json_build_array(
    current_user, (select rolsuper from pg_roles where rolname = current_user),
    (select pg_get_userbyid(relowner) from pg_class where oid = 'library'::regclass),
    has_table_privilege('library', 'SELECT'),
    has_column_privilege('library', 'id', 'SELECT'),
    has_column_privilege('library', 'kind', 'SELECT'),
    has_column_privilege('library', 'version', 'SELECT'),
    (select count(*) from pg_attribute a, lateral aclexplode(a.attacl)
     where attrelid = 'library'::regclass),
    (select coalesce(json_agg(a order by a::text), '[]'::json)
     from (select grantee, privilege_type, is_grantable
           from pg_class c, lateral aclexplode(c.relacl)
           where c.oid = 'library'::regclass and grantee <> c.relowner) a))";

const SNAPSHOT_TABLES: [&str; 15] = [
    "library",
    "object",
    "file",
    "setting",
    "fulltext",
    "deletion",
    "pending_uploads",
    "users",
    "personal_libraries",
    "api_keys",
    "api_key_user_permissions",
    "api_key_group_permissions",
    "api_key_all_groups_permissions",
    "groups",
    "group_memberships",
];

enum Body {
    None,
    Form(String),
    Json(Value),
}

struct Case {
    method: Method,
    path: String,
    headers: Vec<(&'static str, String)>,
    body: Body,
    status: StatusCode,
    version: LibraryVersion,
    empty_map: bool,
}

impl Case {
    fn new(method: Method, path: String, status: StatusCode, version: LibraryVersion) -> Self {
        Self {
            method,
            path,
            headers: Vec::new(),
            body: Body::None,
            status,
            version,
            empty_map: false,
        }
    }

    fn header(mut self, name: &'static str, value: impl ToString) -> Self {
        self.headers.push((name, value.to_string()));
        self
    }

    fn body(mut self, body: Body) -> Self {
        self.body = body;
        self
    }

    async fn send(&self, api: &Api, key: &ApiToken) -> Response {
        let request = self.headers.iter().fold(
            api.request(self.method.clone(), &self.path).key(key),
            |request, (name, value)| request.header(name, value),
        );
        match &self.body {
            Body::None => request,
            Body::Form(text) => form(request, text),
            Body::Json(value) => request.json(value),
        }
        .send()
        .await
    }
}

impl fmt::Display for Case {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{} {}", self.method, self.path)
    }
}

fn form(request: Request, text: &str) -> Request {
    request
        .header(CONTENT_TYPE.as_str(), FORM)
        .body(text.as_bytes().to_vec())
}

fn library_cases(library: Library, version: LibraryVersion, item: ObjectKey) -> Vec<Case> {
    let get = |rest: String, status| Case::new(Method::GET, library.path(&rest), status, version);
    let mut cases = vec![
        get("/settings?since=0".into(), StatusCode::OK),
        get("/settings".into(), StatusCode::NOT_MODIFIED)
            .header("If-Modified-Since-Version", version),
        Case {
            empty_map: true,
            ..get(format!("/settings?since={version}"), StatusCode::OK)
        },
        get(format!("/items?itemKey={item}&format=json"), StatusCode::OK),
        get(
            "/collections?collectionKey=MISS2222&format=json".into(),
            StatusCode::OK,
        ),
        get(
            "/searches?searchKey=MISS2222&format=json".into(),
            StatusCode::OK,
        ),
        get("/items?limit=1".into(), StatusCode::OK),
        get("/items?format=keys".into(), StatusCode::OK),
        get("/tags".into(), StatusCode::OK),
        get("/deleted?since=0".into(), StatusCode::OK),
    ];
    for endpoint in ["items", "items/top", "collections", "searches", "fulltext"] {
        for since in [LibraryVersion::new(0), version] {
            cases.push(Case {
                empty_map: since == version,
                ..get(
                    format!("/{endpoint}?format=versions&since={since}"),
                    StatusCode::OK,
                )
            });
        }
    }
    cases.push(
        Case::new(
            Method::POST,
            library.path("/items"),
            StatusCode::OK,
            version,
        )
        .body(Body::Form("[]".into())),
    );
    for (method, rest, body, status) in [
        (Method::POST, "/items", Some(json!([])), StatusCode::OK),
        (
            Method::POST,
            "/settings",
            Some(json!({})),
            StatusCode::NO_CONTENT,
        ),
        (
            Method::DELETE,
            "/settings?settingKey=",
            None,
            StatusCode::NO_CONTENT,
        ),
        (Method::DELETE, "/tags?tags=", None, StatusCode::NO_CONTENT),
        (Method::POST, "/fulltext", Some(json!([])), StatusCode::OK),
        (
            Method::DELETE,
            "/items?itemKey=",
            None,
            StatusCode::NO_CONTENT,
        ),
        (
            Method::POST,
            "/items",
            Some(json!([{"key": "FAULT222", "itemType": "book"}])),
            StatusCode::PRECONDITION_FAILED,
        ),
    ] {
        let guard = if status == StatusCode::PRECONDITION_FAILED {
            LibraryVersion::new(version.get() - 1)
        } else {
            version
        };
        cases.push(
            Case::new(method, library.path(rest), status, version)
                .header("If-Unmodified-Since-Version", guard)
                .body(body.map_or(Body::None, Body::Json)),
        );
    }
    cases
}

fn file_cases(library: Library, version: LibraryVersion, item: ObjectKey) -> Vec<Case> {
    [
        ("If-None-Match", "*", HELLO_MD5, StatusCode::OK),
        (
            "If-None-Match",
            "*",
            ZERO_MD5,
            StatusCode::PRECONDITION_FAILED,
        ),
        (
            "If-Match",
            ZERO_MD5,
            HELLO_MD5,
            StatusCode::PRECONDITION_FAILED,
        ),
    ]
    .into_iter()
    .map(|(precondition, value, md5, status)| {
        Case::new(
            Method::POST,
            library.path(&format!("/items/{item}/file")),
            status,
            version,
        )
        .header(precondition, value)
        .body(Body::Form(format!(
            "filename=fixture.pdf&filesize=5&mtime=1700000000000&md5={md5}"
        )))
    })
    .collect()
}

async fn expect_versions(api: &Api, key: &ApiToken, cases: &[Case]) {
    for case in cases {
        let response = case.send(api, key).await;
        assert_eq!(response.status, case.status, "{case}: {response:?}");
        assert_eq!(response.version(), Ok(case.version), "{case}");
        if case.empty_map {
            assert_eq!(response.json(), json!({}), "{case}");
        }
    }
}

async fn expect_controls(api: &Api, keys: &KeyAuth) {
    let recovery = seed::recovery();
    for (key, user) in [
        (&keys.owner.token, OWNER),
        (&keys.bob_reader.token, BOB),
        (&recovery, OWNER),
    ] {
        let current = api.get("/keys/current").key(key).send().await;
        assert_eq!(current.status, StatusCode::OK, "{current:?}");
        assert_eq!(current.json()["userID"], user.get(), "{current:?}");
    }
    let owner = Library::User(OWNER);
    let owner_key = &keys.owner.token;
    for (label, request, status) in [
        (
            "unknown key",
            api.get("/keys/current").key(&ApiToken::new("invalidkey")),
            StatusCode::FORBIDDEN,
        ),
        (
            "another user's settings",
            api.get(&owner.path("/settings"))
                .key(&keys.bob_reader.token),
            StatusCode::FORBIDDEN,
        ),
        (
            "group without a grant",
            api.get(&Library::Group(GROUP).path("/items?format=versions"))
                .key(&keys.bob_full.token),
            StatusCode::FORBIDDEN,
        ),
        (
            "absent group",
            api.get(&Library::Group(GroupId::new(999)).path("/items?format=versions"))
                .key(owner_key),
            StatusCode::NOT_FOUND,
        ),
        (
            "invalid item key",
            form(
                api.post(&owner.path("/items/bad!/file"))
                    .key(owner_key)
                    .header("If-None-Match", "*"),
                "md5=0",
            ),
            StatusCode::BAD_REQUEST,
        ),
        (
            "invalid JSON",
            form(
                api.post(&owner.path("/items")).key(owner_key),
                "invalid-json",
            ),
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let response = request.send().await;
        assert_eq!(response.status, status, "{label}: {response:?}");
    }
    let groups = api
        .get(&owner.path("/groups?format=versions"))
        .key(owner_key)
        .send()
        .await;
    assert_eq!(groups.json(), json!({GROUP.to_string(): 4}), "{groups:?}");
}

fn acl(server: &Server) -> Vec<Value> {
    serde_json::from_str(&server.sql(ACL)).expect("ACL row is a JSON array")
}

fn snapshot(server: &Server) -> String {
    server.sql(
        &SNAPSHOT_TABLES
            .map(|table| {
                format!(
                    "select '{table}', md5(coalesce(string_agg(row_to_json(t)::text, \
                     '' order by row_to_json(t)::text), '')) from {table} t"
                )
            })
            .join(" union all "),
    )
}

fn denials(server: &Server) -> Vec<String> {
    server.sql_errors(INSUFFICIENT_PRIVILEGE)
}

#[tokio::test]
async fn library_version_lookup_failures_return_500_without_version_headers() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let owner_key = &keys.owner.token;

    let acl_before = acl(&server);
    let role = acl_before[0].clone();
    assert_eq!(
        acl_before[..8],
        [
            role.clone(),
            json!(false),
            role.clone(),
            json!(true),
            json!(true),
            json!(true),
            json!(true),
            json!(0)
        ]
    );
    let snapshot_before = snapshot(&server);
    let versions = "select id, version from library order by id";
    let versions_before = server.sql(versions);

    let owner = Library::User(OWNER);
    let owner_version = server.library_version(OWNER_LIBRARY);
    let group_version = server.library_version(GROUP_LIBRARY);
    let mut cases = library_cases(owner, owner_version, ObjectKey::new("CHKATT22"));
    cases.extend(library_cases(
        Library::Group(GROUP),
        group_version,
        ObjectKey::new("GRPBKK22"),
    ));
    cases.extend(file_cases(owner, owner_version, ObjectKey::new("CHKATT22")));

    expect_versions(&api, owner_key, &cases).await;
    expect_controls(&api, &keys).await;
    assert_eq!(denials(&server), Vec::<String>::new());

    server.sql(
        "begin;
         revoke select on table public.library from current_user;
         grant select (id, kind) on table public.library to current_user;
         commit",
    );
    assert_eq!(
        acl(&server)[..7],
        [
            role.clone(),
            json!(false),
            role.clone(),
            json!(false),
            json!(true),
            json!(true),
            json!(false)
        ]
    );
    assert_eq!(
        server.sql(&format!(
            "select id, kind from library where id = {OWNER_LIBRARY}"
        )),
        format!("{OWNER_LIBRARY}|personal")
    );
    expect_controls(&api, &keys).await;
    for case in &cases {
        let seen = denials(&server).len();
        let response = case.send(&api, owner_key).await;
        assert_eq!(
            response.status,
            StatusCode::INTERNAL_SERVER_ERROR,
            "{case}: {response:?}"
        );
        assert_eq!(response.version(), Err(HeaderError::Missing), "{case}");
        let logged = denials(&server);
        assert!(
            logged.len() > seen
                && logged[seen..]
                    .iter()
                    .all(|message| message == "permission denied for table library"),
            "{case}: {:?}",
            &logged[seen..]
        );
    }
    let fault_denials = denials(&server).len();

    server.sql(
        "begin;
         revoke select (id, kind) on table public.library from current_user;
         grant select on table public.library to current_user;
         commit",
    );
    assert_eq!(acl(&server), acl_before);
    assert_eq!(snapshot(&server), snapshot_before);
    assert_eq!(server.sql(versions), versions_before);
    expect_controls(&api, &keys).await;
    expect_versions(&api, owner_key, &cases).await;
    assert_eq!(snapshot(&server), snapshot_before);
    assert_eq!(denials(&server).len(), fault_denials);
}
