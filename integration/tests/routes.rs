use reqwest::{Method, StatusCode};
use serde_json::json;

use crate::support::api::{Request, CLIENT};
use crate::support::scene::Scene;
use crate::support::seed::{BOB, GROUP, GROUP_LIBRARY};
use crate::table::{self, Caller, Needs, Route, ROUTES};

const UNKNOWN: &str = "0193a1b2-c3d4-4e5f-8a9b-0c1d2e3f4a5b";
const METHODS: [Method; 5] = [
    Method::GET,
    Method::POST,
    Method::PUT,
    Method::PATCH,
    Method::DELETE,
];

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

fn request(scene: &Scene, route: &Route) -> Request {
    scene.api.request(method(route), &path(route))
}

fn changes_a_group(route: &Route) -> bool {
    route.path.contains("/groups/{id}") && route.method != table::Method::Get
}

fn size(bytes: usize) -> String {
    match bytes {
        0 => "0".to_owned(),
        bytes if bytes % table::MIB == 0 => format!("{} MiB", bytes / table::MIB),
        bytes => format!("{} KiB", bytes / table::KIB),
    }
}

fn refusal(status: u16) -> String {
    match status {
        0 => String::new(),
        status => format!("`{status}`"),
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
    };
    format!(
        "| `{} {}` | {credential} | {needs} | {} | {} | {} | {} |",
        method(route),
        route.path.replace('{', "<").replace('}', ">"),
        size(route.body),
        refusal(route.unsigned),
        refusal(route.other),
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

#[tokio::test]
async fn a_request_without_a_credential_gets_the_answer_of_its_row() {
    let scene = Scene::new().await;
    for route in ROUTES {
        let response = request(&scene, route).send().await;
        let status = response.status.as_u16();
        if route.caller == Caller::Open {
            assert_eq!(route.unsigned, 0, "{route:?}");
            assert!(![401, 403].contains(&status), "{route:?}: {response:?}");
        } else {
            assert!([401, 403].contains(&route.unsigned), "{route:?}");
            assert_eq!(status, route.unsigned, "{route:?}: {response:?}");
        }
    }
}

#[tokio::test]
async fn a_credential_of_the_other_kind_gets_the_answer_of_its_row() {
    let scene = Scene::new().await;
    for route in ROUTES {
        let credential = match route.caller {
            Caller::Session | Caller::Admin => &scene.keys.owner.token,
            Caller::OwnKey => &scene.alice,
            Caller::Open | Caller::Either => {
                assert_eq!(route.other, 0, "{route:?}");
                continue;
            }
        };
        let response = request(&scene, route).bearer(credential).send().await;
        assert!([401, 403].contains(&route.other), "{route:?}");
        assert_eq!(
            response.status.as_u16(),
            route.other,
            "{route:?}: {response:?}"
        );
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
                Err(_) => refused && size > 64 * table::KIB,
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
async fn no_path_of_the_first_generation_answers() {
    let scene = Scene::new().await;
    for route in ROUTES {
        let Some(rest) = path(route).strip_prefix("/v1/").map(str::to_owned) else {
            assert!(route.path.starts_with("/health/"), "{route:?}");
            continue;
        };
        for old in [format!("/xotero/{rest}"), format!("/{rest}")] {
            let response = scene
                .api
                .request(method(route), &old)
                .bearer(&scene.alice)
                .send()
                .await;
            assert_eq!(response.status, StatusCode::NOT_FOUND, "{old}");
        }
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
