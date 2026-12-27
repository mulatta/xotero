use reqwest::{Method, StatusCode};
use serde_json::json;

use crate::limits;
use crate::support::api::{Request, Response, CLIENT};
use crate::support::ids::ApiToken;
use crate::support::scene::{Scene, CAROL};
use crate::support::seed::{BOB, GROUP, GROUP_LIBRARY};
use crate::support::sessions::{log_in, log_out};
use crate::table::{self, Caller, Needs, Route, ROUTES};

const INVALID_TOKEN: &str = r#"Bearer error="invalid_token""#;
const UNKNOWN: &str = "0193a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b";
const MALFORMED_IDS: [&str; 2] = ["no-id", "%FF"];
const METHODS: [Method; 5] = [
    Method::GET,
    Method::POST,
    Method::PUT,
    Method::PATCH,
    Method::DELETE,
];

pub fn called(request: &Request) -> &'static Route {
    let (sent, path) = request.target();
    let path: Vec<&str> = path.split('/').collect();
    ROUTES
        .iter()
        .find(|route| {
            let named: Vec<&str> = route.path.split('/').collect();
            method(route) == sent
                && named.len() == path.len()
                && named
                    .iter()
                    .zip(&path)
                    .all(|(named, sent)| named.starts_with('{') || named == sent)
        })
        .unwrap_or_else(|| panic!("no row for {sent} {path:?}"))
}

fn method(route: &Route) -> Method {
    match route.method {
        table::Method::Get => Method::GET,
        table::Method::Post => Method::POST,
        table::Method::Put => Method::PUT,
        table::Method::Patch => Method::PATCH,
        table::Method::Delete => Method::DELETE,
    }
}

fn path(route: &Route) -> String {
    let segments: Vec<&str> = route
        .path
        .split('/')
        .map(|segment| match segment {
            "{library}" => GROUP_LIBRARY,
            "{userId}" => BOB,
            "{id}" if route.path.contains("/groups/") => GROUP,
            "{id}" if route.path.contains("/admin/users/") => BOB,
            "{id}" | "{note}" | "{upload}" | "{attachment}" | "{keyId}" => UNKNOWN,
            named if named.starts_with('{') => {
                panic!("the sweep has no value for {named} of {}", route.path)
            }
            fixed => fixed,
        })
        .collect();
    segments.join("/")
}

fn with_ids(route: &Route, id: &str) -> String {
    let segments: Vec<&str> = route
        .path
        .split('/')
        .map(|segment| match segment.starts_with('{') {
            true => id,
            false => segment,
        })
        .collect();
    segments.join("/")
}

fn request(scene: &Scene, route: &Route) -> Request {
    scene.api.request(method(route), &path(route))
}

fn changes_a_group(route: &Route) -> bool {
    route.path.contains("/groups/{id}") && route.method != table::Method::Get
}

fn size(bytes: usize) -> String {
    match bytes {
        0 => "0".to_owned(),
        bytes if bytes % limits::MIB == 0 => format!("{} MiB", bytes / limits::MIB),
        bytes => format!("{} KiB", bytes / limits::KIB),
    }
}

fn count(number: usize) -> String {
    match number {
        number if number < 1000 => number.to_string(),
        number => format!("{},{:03}", count(number / 1000), number % 1000),
    }
}

fn documented(route: &Route) -> String {
    let credential = match route.caller {
        Caller::Open => "None",
        Caller::Either => "Session or key",
        Caller::Session => "Session",
        Caller::Admin => "Administrator",
        Caller::OwnKey => "The key itself",
    };
    let needs = match route.needs {
        Needs::Nothing => "",
        Needs::SignedIn => "A session",
        Needs::Reach => "Reach",
        Needs::Files => "`files`",
        Needs::Commands => "Reach, and for each command `write`",
        Needs::WriteFiles => "`write_files`",
        Needs::Member => "Member",
        Needs::Manager => "Owner or admin",
        Needs::Owner => "Owner",
        Needs::OwnerOrSelf => "Owner, or the member of the path",
    };
    format!(
        "| `{} {}` | {credential} | {needs} | {} | {} |",
        method(route),
        route.path.replace('{', "<").replace('}', ">"),
        size(route.body),
        if route.client { "Yes" } else { "No" },
    )
}

#[test]
fn the_reference_lists_every_row_as_the_table_has_it() {
    let reference = include_str!("../../docs/API.md");
    let (_, section) = reference.split_once("\n## Routes\n").expect("the section");
    let (section, _) = section.split_once("\n## ").expect("the next section");
    let listed: Vec<&str> = section
        .lines()
        .filter(|line| line.starts_with("| `"))
        .collect();
    let rows: Vec<String> = ROUTES.iter().map(documented).collect();
    assert_eq!(
        listed,
        rows,
        "the section should hold:\n{}",
        rows.join("\n")
    );
}

#[test]
fn the_reference_names_the_limits_of_the_code() {
    use limits::*;

    assert_eq!(CONVERT_ANSWER, EXPORT_ANSWER, "one row holds both");
    let reference = include_str!("../../docs/API.md").replace('\n', " ");
    for named in [
        format!("| Commands in a request | {} |", count(MAX_COMMANDS)),
        format!(
            "| Commands, the second cells of renames, entries of `values` and creators in a request, counted together | {} |",
            count(MAX_NAMES_AND_CELLS)
        ),
        format!(
            "| Cells of the records that the commands of a request purge, the records below them included | {} |",
            count(MAX_CELLS_READ)
        ),
        format!(
            "| Records above the records that the commands of a request move or create | {} |",
            count(MAX_CELLS_READ)
        ),
        format!(
            "| Cells of one record, those of removed tags, collections and links included | {} |",
            count(MAX_CELLS_READ)
        ),
        format!("| A text value | {} |", size(MAX_VALUE)),
        format!("| The text of a note | {} |", size(MAX_NOTE)),
        format!(
            "| `creators` | {} creators, and {} for their roles and names together |",
            count(MAX_CREATORS),
            size(MAX_CREATORS_BYTES)
        ),
        format!(
            "| `values` of one creation | {} entries and {} |",
            count(MAX_COMMAND_CELLS),
            size(MAX_COMMAND_BYTES)
        ),
        format!("| The name of a tag | {} bytes |", count(MAX_NAME)),
        format!(
            "| `size` of `attachment.set_file` | 1 to {} |",
            count(MAX_FILE as usize)
        ),
        format!(
            "| `filename` and `content_type` | {} bytes and {} bytes |",
            count(MAX_NAME),
            count(MAX_CONTENT_TYPE)
        ),
        format!("the text of a note that is above {} in", size(LARGE_TEXT)),
        format!(
            "before the entry that would be its {}st",
            count(PAGE_ENTRIES + 1)
        ),
        format!("the encoded entries past {}.", size(PAGE_BYTES)),
        format!("`q` is 1 to {} bytes.", count(MAX_QUERY)),
        format!(
            "The answer holds at most {} attachments",
            count(MAX_RESULTS)
        ),
        format!("| Records of an export | {} |", count(EXPORT_RECORDS)),
        format!(
            "| Cells of the items of an export | {} |",
            count(EXPORT_CELLS)
        ),
        format!(
            "| Names and values of these cells, the values in their JSON form | {} |",
            size(EXPORT_VALUES)
        ),
        format!(
            "| Answer of the translation process to a lookup | {} |",
            size(LOOKUP_ANSWER)
        ),
        format!(
            "| Answer of the translation process to a conversion or an export | {} |",
            size(CONVERT_ANSWER)
        ),
        format!(
            "| Items, notes, fields, creators and tags in an answer, counted together | {} |",
            count(ANSWER_ENTRIES)
        ),
        format!(
            "| A list of libraries, groups, members, sessions, keys or users, in its JSON form | {} |",
            size(MAX_LIST)
        ),
        format!("| Groups in a list of groups | {} |", count(MAX_GROUPS)),
        format!(
            "| Files with different bytes in a group that is deleted | {} |",
            count(MAX_FILES_DELETED)
        ),
    ] {
        assert!(reference.contains(&named), "docs/API.md lacks: {named}");
    }
}

fn refused_credential(response: &Response, challenge: &str, what: &str) {
    assert_eq!(
        response.status,
        StatusCode::UNAUTHORIZED,
        "{what}: {response:?}"
    );
    assert_eq!(response.single("WWW-Authenticate"), Ok(challenge), "{what}");
    assert_eq!(response.single("Cache-Control"), Ok("no-store"), "{what}");
    assert!(response.body.is_empty(), "{what}: {response:?}");
}

fn refused_kind(response: &Response, what: &str) {
    assert_eq!(
        response.status,
        StatusCode::FORBIDDEN,
        "{what}: {response:?}"
    );
    assert_eq!(response.json(), json!({"code": "denied"}), "{what}");
    assert_eq!(response.header("WWW-Authenticate"), None, "{what}");
    assert_eq!(response.single("Cache-Control"), Ok("no-store"), "{what}");
}

fn other_kind<'a>(scene: &'a Scene, route: &Route) -> Option<&'a ApiToken> {
    match (route.caller, route.needs) {
        (Caller::Session | Caller::Admin, _) | (Caller::Either, Needs::SignedIn) => {
            Some(&scene.keys.owner.token)
        }
        (Caller::OwnKey, _) => Some(&scene.alice),
        (Caller::Open | Caller::Either, _) => None,
    }
}

async fn dead_tokens(scene: &Scene) -> Vec<(&'static str, ApiToken)> {
    let session_with = |what: &'static str, change: &'static str| async move {
        let token = log_in(&scene.api, "bob").await.access;
        scene.server.sql(&format!(
            "update sessions set {change} where access_hash = sha256('{}'::bytea)",
            token.as_str()
        ));
        (what, token)
    };
    let expired_key = scene.key(BOB, "Expired", &[]);
    scene
        .server
        .sql("update api_keys set expires_at = now() - interval '1 second' where name = 'Expired'");
    let disabled_key = scene.key(CAROL, "Disabled", &[]);
    scene.server.sql(&format!(
        "update users set disabled_at = now() where id = '{CAROL}'"
    ));
    let ended = log_in(&scene.api, "bob").await;
    log_out(&scene.api, &ended).await;
    vec![
        ("a malformed access token", ApiToken::new("xoa123")),
        ("a malformed key", ApiToken::new("not-a-key")),
        (
            "an unknown access token",
            ApiToken::new(&format!("xoa{}", "0".repeat(64))),
        ),
        ("an unknown key", ApiToken::new("unknowntoken")),
        session_with(
            "an expired access token",
            "access_expires_at = now() - interval '1 second'",
        )
        .await,
        session_with(
            "an expired session",
            "expires_at = now() - interval '1 second'",
        )
        .await,
        ("an ended session", ended.access),
        ("a session of a disabled account", scene.carol.clone()),
        ("an expired key", expired_key),
        ("a revoked key", scene.keys.revoked.token.clone()),
        ("a key of a disabled account", disabled_key),
    ]
}

#[tokio::test]
async fn a_request_without_a_live_credential_gets_401_wherever_a_row_takes_one() {
    let scene = Scene::new().await;
    let dead = dead_tokens(&scene).await;
    for route in ROUTES {
        let anonymous = request(&scene, route).send().await;
        if route.caller == Caller::Open {
            let status = anonymous.status.as_u16();
            assert!(![401, 403].contains(&status), "{route:?}: {anonymous:?}");
            continue;
        }
        refused_credential(&anonymous, "Bearer", &format!("nothing to {route:?}"));
        for authorization in ["Basic YWxpY2U6cGFzcw==", "Bearer", "Bearer\tkey"] {
            let malformed = request(&scene, route)
                .header("Authorization", authorization)
                .send()
                .await;
            refused_credential(
                &malformed,
                INVALID_TOKEN,
                &format!("{authorization:?} to {route:?}"),
            );
        }
        for id in MALFORMED_IDS {
            let malformed = format!("{}?copy=wrong", with_ids(route, id));
            let refused = scene.api.request(method(route), &malformed).send().await;
            refused_credential(&refused, "Bearer", &format!("nothing to {malformed}"));
        }
        let twice = request(&scene, route)
            .bearer(&scene.alice)
            .bearer(&scene.keys.owner.token)
            .send()
            .await;
        refused_credential(&twice, INVALID_TOKEN, &format!("two to {route:?}"));
        for (what, token) in &dead {
            let refused = request(&scene, route).bearer(token).send().await;
            refused_credential(&refused, INVALID_TOKEN, &format!("{what} to {route:?}"));
        }
    }
}

#[tokio::test]
async fn a_live_credential_of_a_kind_that_the_row_does_not_take_gets_403() {
    let scene = Scene::new().await;
    for route in ROUTES {
        if let Some(credential) = other_kind(&scene, route) {
            let refused = request(&scene, route).bearer(credential).send().await;
            refused_kind(&refused, &format!("{route:?}"));
            for id in MALFORMED_IDS {
                let malformed = with_ids(route, id);
                let sent = scene.api.request(method(route), &malformed);
                let refused = sent.bearer(credential).send().await;
                refused_kind(&refused, &malformed);
            }
        }
    }
}

#[tokio::test]
async fn a_live_session_that_names_a_malformed_id_gets_404_for_a_session_and_400_for_a_group() {
    let scene = Scene::new().await;
    for id in MALFORMED_IDS {
        for (path, status) in [
            (format!("/v1/me/sessions/{id}"), StatusCode::NOT_FOUND),
            (
                format!("/v1/me/sessions/{id}/copy-order"),
                StatusCode::NOT_FOUND,
            ),
            (format!("/v1/groups/{id}"), StatusCode::BAD_REQUEST),
        ] {
            let sent = scene.api.delete(&path).header("If-Match", "\"1\"");
            let answer = sent.bearer(&scene.alice).send().await;
            assert_eq!(answer.status, status, "{path}: {answer:?}");
            assert_eq!(answer.single("Cache-Control"), Ok("no-store"), "{path}");
        }
    }
}

#[tokio::test]
async fn a_refused_credential_is_audited_on_the_key_group_and_administration_routes() {
    let scene = Scene::new().await;
    let unknown = ApiToken::new("unknowntoken");
    let ended = ApiToken::new(&format!("xoa{}", "0".repeat(64)));
    let denials = || {
        scene
            .server
            .sql("select count(*) from audit_events where outcome = 'denied'")
            .parse::<u32>()
            .expect("a count")
    };
    for route in ROUTES {
        if !["/v1/me/keys", "/v1/groups", "/v1/admin/"]
            .iter()
            .any(|family| route.path.starts_with(family))
        {
            continue;
        }
        for credential in [
            None,
            Some(&unknown),
            Some(&ended),
            other_kind(&scene, route),
        ] {
            let before = denials();
            let sent = request(&scene, route);
            let refused = match credential {
                Some(token) => sent.bearer(token).send().await,
                None => sent.send().await,
            };
            assert!([401, 403].contains(&refused.status.as_u16()), "{route:?}");
            assert_eq!(denials(), before + 1, "{route:?}: {refused:?}");
        }
    }
}

#[tokio::test]
async fn a_body_over_the_limit_of_its_row_is_refused_and_one_at_the_limit_is_read() {
    let scene = Scene::new().await;
    let version = scene.version().await;
    for route in ROUTES {
        let read_by_the_handler = !matches!(route.caller, Caller::Open | Caller::Either);
        if read_by_the_handler && route.body == 0 {
            continue;
        }
        for (size, refused) in [(route.body + 1, true), (route.body, false)] {
            let mut request = scene
                .server
                .api()
                .request(method(route), &path(route))
                .bytes(vec![b'x'; size]);
            if route.caller != Caller::Open {
                request = request.bearer(&scene.alice);
            }
            if changes_a_group(route) {
                request = request.header("If-Match", &version);
            }
            let answered = request.try_send().await.map(|response| response.status);
            let held = match answered {
                Ok(status) => (status == StatusCode::PAYLOAD_TOO_LARGE) == refused,
                Err(_) => refused && size > 64 * limits::KIB,
            };
            assert!(held, "{size} bytes to {route:?}: {answered:?}");
        }
    }
}

#[tokio::test]
async fn a_request_that_names_no_accepted_protocol_gets_426_where_its_row_asks_for_one() {
    let scene = Scene::new().await;
    let lowest = table::OLDEST_CLIENT;
    let (older, newer) = ((lowest - 1).to_string(), (lowest + 1).to_string());
    let lowest = lowest.to_string();
    for route in ROUTES {
        for (named, accepted) in [
            (None, false),
            (Some(older.as_str()), false),
            (Some("one"), false),
            (Some("+1"), false),
            (Some("1.0"), false),
            (Some(""), false),
            (Some("4294967296"), false),
            (Some(lowest.as_str()), true),
            (Some(newer.as_str()), true),
        ] {
            let request = scene.api.bare(method(route), &path(route));
            let response = match named {
                Some(number) => request.header(CLIENT, number).send().await,
                None => request.send().await,
            };
            let refused = response.status == StatusCode::UPGRADE_REQUIRED;
            assert_eq!(
                refused,
                route.client && !accepted,
                "{named:?} to {route:?}: {response:?}"
            );
            if refused {
                assert_eq!(
                    response.json(),
                    json!({"code": "client_too_old", "lowest": table::OLDEST_CLIENT})
                );
                assert_eq!(
                    response.single("Upgrade"),
                    Ok(format!("xotero/{lowest}").as_str())
                );
            }
        }
    }
}

#[tokio::test]
async fn the_pages_of_the_server_name_a_protocol_that_it_accepts() {
    let scene = Scene::new().await;
    for (script, before) in [
        ("/v1/auth/account.js", "headers.set(\"Xotero-Client\", \""),
        ("/v1/auth/accept.js", "\"xotero-client\": \""),
    ] {
        let served = scene.api.bare(Method::GET, script).send().await;
        assert_eq!(served.status, StatusCode::OK, "{script}");
        let text = String::from_utf8_lossy(&served.body).into_owned();
        let (_, after) = text.split_once(before).expect("the header of the page");
        let (number, _) = after.split_once('"').expect("the end of the number");
        let number: u32 = number.parse().expect("a protocol number");
        assert!(number >= table::OLDEST_CLIENT, "{script} names {number}");
    }
}

#[tokio::test]
async fn a_path_outside_the_table_is_not_served() {
    let scene = Scene::new().await;
    for outside in ["/libraries", "/xotero/libraries", "/v2/libraries"] {
        let response = scene
            .api
            .request(Method::GET, outside)
            .bearer(&scene.alice)
            .send()
            .await;
        assert_eq!(response.status, StatusCode::NOT_FOUND, "{outside}");
    }
}

#[tokio::test]
async fn a_method_without_a_row_is_not_served() {
    let scene = Scene::new().await;
    for route in ROUTES {
        let listed: Vec<Method> = ROUTES
            .iter()
            .filter(|other| other.path == route.path)
            .map(method)
            .collect();
        for unlisted in METHODS.iter().filter(|method| !listed.contains(method)) {
            let response = scene
                .api
                .request(unlisted.clone(), &path(route))
                .bearer(&scene.alice)
                .send()
                .await;
            assert_eq!(
                response.status,
                StatusCode::METHOD_NOT_ALLOWED,
                "{unlisted} {}",
                route.path
            );
        }
    }
}
