use std::collections::BTreeMap;

use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::support::api::{Api, Response};
use crate::support::fixtures::{listing_server, Scope};
use crate::support::ids::{ApiToken, Library, LibraryVersion};
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER, OWNER_LIBRARY};
use crate::support::services::Services;
use crate::support::write_report::{Outcome, WriteReport};

const PERSONAL: Library = Library::User(OWNER);
const PAGE_LIMIT: usize = 20;

fn owner() -> ApiToken {
    ApiToken::new("testtoken")
}

fn reader() -> ApiToken {
    ApiToken::new("readonlytoken")
}

async fn start() -> Server<'static> {
    let config = ServerConfig::owner_keys(
        KeySpec::read_write(&owner()),
        vec![KeySpec::read_only(&reader())],
    );
    Server::start(Services::shared().await, config)
        .await
        .expect("server starts")
}

fn current(server: &Server) -> LibraryVersion {
    server.library_version(OWNER_LIBRARY)
}

fn stored(server: &Server<'_>, key: &str, data: &str) {
    server.sql(&format!(
        "insert into object (library_id, kind, key, version, data)
         select id, 'item', '{key}', version + 1,
                '{data}'::jsonb || jsonb_build_object('key', '{key}', 'version', version + 1)
         from library where id = {OWNER_LIBRARY};
         update library set version = version + 1 where id = {OWNER_LIBRARY}"
    ));
}

async fn write(server: &Server<'_>, path: &str, submitted: Value) {
    let before = current(server);
    let response = server
        .api()
        .post(&PERSONAL.path(path))
        .key(&owner())
        .unmodified_since(before)
        .json(&submitted)
        .send()
        .await;
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    let report = WriteReport::parse(&submitted, &response)
        .unwrap_or_else(|error| panic!("{path}: {error}: {response:?}"));
    let count = submitted.as_array().expect("submitted list").len();
    assert_eq!(report.outcomes.len(), count, "{report:?}");
    for outcome in &report.outcomes {
        assert!(matches!(outcome, Outcome::Changed { .. }), "{report:?}");
    }
    assert_eq!(report.version, current(server), "{report:?}");
}

async fn write_full_text(server: &Server<'_>, key: &str, content: &str) {
    let before = current(server);
    let response = server
        .api()
        .post(&PERSONAL.path("/fulltext"))
        .key(&owner())
        .unmodified_since(before)
        .json(&json!([{"key": key, "content": content}]))
        .send()
        .await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    assert_eq!(
        response.json()["success"],
        json!({"0": key}),
        "{response:?}"
    );
}

async fn get(api: &Api, path: &str, key: &ApiToken) -> Response {
    let response = api.get(&PERSONAL.path(path)).key(key).send().await;
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    response
}

fn listed(response: &Response) -> Vec<String> {
    response
        .json()
        .as_array()
        .unwrap_or_else(|| panic!("listing: {response:?}"))
        .iter()
        .map(|entry| entry["key"].as_str().expect("listed key").to_owned())
        .collect()
}

async fn keys(api: &Api, path: &str, key: &ApiToken) -> Vec<String> {
    listed(&get(api, path, key).await)
}

fn total(response: &Response) -> usize {
    response
        .single("Total-Results")
        .unwrap_or_else(|error| panic!("Total-Results {error:?}: {response:?}"))
        .parse()
        .expect("Total-Results is a count")
}

fn link(response: &Response, rel: &str) -> Option<String> {
    let header = response.header("Link")?;
    let suffix = format!(r#">; rel="{rel}""#);
    header.split(", ").find_map(|part| {
        part.strip_suffix(&suffix)
            .and_then(|url| url.strip_prefix('<'))
            .map(str::to_owned)
    })
}

struct Page {
    keys: Vec<String>,
    total: usize,
}

async fn pages(server: &Server<'_>, path: &str) -> Vec<Page> {
    let api = server.api();
    let mut url = format!("{}{}", server.public_url(), PERSONAL.path(path));
    let mut pages = Vec::new();
    loop {
        assert!(pages.len() < PAGE_LIMIT, "{path}: Link never ends");
        let response = api
            .url(reqwest::Method::GET, &url)
            .key(&owner())
            .header("Zotero-API-Version", "3")
            .send()
            .await;
        assert_eq!(response.status, StatusCode::OK, "{url}: {response:?}");
        pages.push(Page {
            keys: listed(&response),
            total: total(&response),
        });
        match link(&response, "next") {
            Some(next) => url = next,
            None => return pages,
        }
    }
}

async fn version_keys(api: &Api, path: &str) -> Vec<String> {
    let map = get(api, path, &owner()).await.json();
    let mut keys: Vec<String> = map
        .as_object()
        .unwrap_or_else(|| panic!("{path}: {map}"))
        .keys()
        .cloned()
        .collect();
    keys.sort();
    keys
}

async fn tag_meta(api: &Api, path: &str) -> Vec<Value> {
    let tags = get(api, path, &owner()).await.json();
    tags.as_array()
        .unwrap_or_else(|| panic!("{path}: {tags}"))
        .iter()
        .map(|entry| json!({"tag": entry["tag"], "meta": entry["meta"]}))
        .collect()
}

fn strings(keys: &[&str]) -> Vec<String> {
    keys.iter().map(|key| (*key).to_owned()).collect()
}

#[tokio::test]
async fn query_filters_select_exactly_the_matching_items() {
    let server = start().await;
    write(
        &server,
        "/items",
        json!([
            {"key": "QBQQK223", "itemType": "book", "title": "Borrow Checker",
             "creators": [{"creatorType": "author", "lastName": "Klabnik", "firstName": "Steve"}],
             "tags": [{"tag": "rustlang"}, {"tag": "systems"}]},
            {"key": "QART2223", "itemType": "journalArticle", "title": "Unrelated",
             "tags": [{"tag": "rustlang"}]},
            {"key": "ATTACH22", "itemType": "attachment", "linkMode": "imported_file",
             "filename": "t.pdf"},
            {"key": "CQVRA223", "itemType": "book", "title": "Aaa", "tags": [{"tag": "aa"}]},
            {"key": "CQVRB223", "itemType": "journalArticle", "title": "Bbb",
             "tags": [{"tag": "bb"}]},
            {"key": "CQVRT223", "itemType": "book", "title": "Ccc", "deleted": 1,
             "tags": [{"tag": "aa"}]},
        ]),
    )
    .await;
    write_full_text(&server, "ATTACH22", "hello world").await;

    let cases: &[(&str, &[&str])] = &[
        ("q=borrow", &["QBQQK223"]),
        ("q=klabnik", &["QBQQK223"]),
        ("itemType=book", &["CQVRA223", "QBQQK223"]),
        ("itemType=-book", &["ATTACH22", "CQVRB223", "QART2223"]),
        ("tag=rustlang&tag=systems", &["QBQQK223"]),
        ("tag=rustlang", &["QBQQK223", "QART2223"]),
        ("q=world", &[]),
        ("q=world&qmode=everything", &["ATTACH22"]),
        (
            "tag=aa%20||%20bb&itemType=book||journalArticle",
            &["CQVRA223", "CQVRB223"],
        ),
        ("tag=aa%20||%20bb&direction=desc", &["CQVRB223", "CQVRA223"]),
        (
            "tag=aa&direction=desc&includeTrashed=1",
            &["CQVRT223", "CQVRA223"],
        ),
        ("tag=aa", &["CQVRA223"]),
    ];
    let api = server.api();
    for token in [owner(), reader()] {
        for (query, expected) in cases {
            let path = format!("/items?sort=title&{query}");
            assert_eq!(
                keys(&api, &path, &token).await,
                strings(expected),
                "{query} as {token:?}"
            );
        }
    }
}

#[tokio::test]
async fn filtered_pages_preserve_order_and_report_totals() {
    let server = start().await;
    write(
        &server,
        "/items",
        json!([
            {"key": "DATE2QLD", "itemType": "book", "title": "old", "date": "circa 1850",
             "tags": [{"tag": "era"}]},
            {"key": "DATE2MID", "itemType": "book", "title": "mid", "date": "January 1960",
             "tags": [{"tag": "era"}]},
            {"key": "DATE2NEW", "itemType": "book", "title": "new", "date": "2020-05-01",
             "tags": [{"tag": "era"}]},
            {"key": "FILL2AAA", "itemType": "book", "title": "aaa", "date": "1700"},
            {"key": "FILL2MMM", "itemType": "book", "title": "mmm", "date": "1900"},
            {"key": "FILL2ZZZ", "itemType": "book", "title": "zzz", "date": "2100"},
        ]),
    )
    .await;
    let api = server.api();
    let by_year = ["DATE2QLD", "DATE2MID", "DATE2NEW"];
    assert_eq!(
        keys(&api, "/items?tag=era&sort=date&direction=asc", &owner()).await,
        strings(&by_year)
    );
    assert_eq!(
        keys(&api, "/items?tag=era&sort=date", &owner()).await,
        strings(&["DATE2NEW", "DATE2MID", "DATE2QLD"])
    );

    let paged: &[(&str, &[&[&str]])] = &[
        (
            "/items?tag=era&sort=date&direction=asc&limit=1",
            &[&["DATE2QLD"], &["DATE2MID"], &["DATE2NEW"]],
        ),
        (
            "/items?tag=era&sort=title&limit=2",
            &[&["DATE2MID", "DATE2NEW"], &["DATE2QLD"]],
        ),
        (
            "/items?tag=era&sort=date&limit=2",
            &[&["DATE2NEW", "DATE2MID"], &["DATE2QLD"]],
        ),
    ];
    for (path, expected) in paged {
        let walked = pages(&server, path).await;
        let walked_keys: Vec<Vec<String>> = walked.iter().map(|page| page.keys.clone()).collect();
        let expected: Vec<Vec<String>> = expected.iter().map(|page| strings(page)).collect();
        assert_eq!(walked_keys, expected, "{path}");
        for page in &walked {
            assert_eq!(page.total, 3, "{path}");
        }
    }

    let first = get(
        &api,
        "/items?tag=era&sort=date&direction=asc&limit=1",
        &owner(),
    )
    .await;
    let library = format!("{}{}", server.public_url(), PERSONAL.path("/items"));
    assert_eq!(
        first.header("Link"),
        Some(
            format!(
                "<{library}?direction=asc&limit=1&sort=date&start=1&tag=era>; rel=\"next\", \
                 <{library}?direction=asc&limit=1&sort=date&start=2&tag=era>; rel=\"last\""
            )
            .as_str()
        )
    );

    let unfiltered = get(&api, "/items?limit=1&sort=title&direction=asc", &owner()).await;
    assert_eq!(listed(&unfiltered), strings(&["FILL2AAA"]));
    assert_eq!(total(&unfiltered), 6);
    assert_eq!(
        link(&unfiltered, "next"),
        Some(format!("{library}?limit=1&sort=title&start=1"))
    );

    for (path, expected) in [
        ("/items?limit=1&start=100000", 6),
        ("/items?tag=era&limit=1&start=100000", 3),
    ] {
        let past = get(&api, path, &owner()).await;
        assert_eq!(listed(&past), Vec::<String>::new(), "{path}");
        assert_eq!(total(&past), expected, "{path}");
        assert_eq!(link(&past, "next"), None, "{path}");
    }
}

#[tokio::test]
async fn convenience_listings_scope_top_trash_collections_and_tags() {
    let server = start().await;
    write(
        &server,
        "/collections",
        json!([
            {"key": "CQLLXXXX", "name": "Shelf"},
            {"key": "CQLLYYYY", "name": "Other"},
        ]),
    )
    .await;
    write(
        &server,
        "/items",
        json!([
            {"key": "TQPITEM3", "itemType": "book", "title": "Shelf Book",
             "collections": ["CQLLXXXX"], "tags": [{"tag": "shelf"}]},
            {"key": "CHILDNQ3", "itemType": "note", "note": "child", "parentItem": "TQPITEM3",
             "tags": [{"tag": "childtag"}]},
            {"key": "TRASHED3", "itemType": "book", "title": "Gone", "deleted": 1,
             "collections": ["CQLLXXXX"]},
            {"key": "TQPFALS3", "itemType": "book", "title": "pf"},
            {"key": "ELSEITM3", "itemType": "book", "title": "Other Book",
             "collections": ["CQLLYYYY"], "tags": [{"tag": "other"}]},
        ]),
    )
    .await;
    let api = server.api();
    let version = current(&server);

    assert_eq!(
        keys(&api, "/items/top?sort=title", &owner()).await,
        strings(&["ELSEITM3", "TQPFALS3", "TQPITEM3"])
    );
    assert_eq!(
        keys(&api, "/items/trash", &owner()).await,
        strings(&["TRASHED3"])
    );
    assert_eq!(
        keys(&api, "/collections/CQLLXXXX/items", &owner()).await,
        strings(&["TQPITEM3"])
    );

    let top_keys = get(
        &api,
        "/collections/CQLLXXXX/items/top?format=keys",
        &owner(),
    )
    .await;
    assert_eq!(String::from_utf8_lossy(&top_keys.body).trim(), "TQPITEM3");
    assert!(
        top_keys
            .header("Content-Type")
            .is_some_and(|value| value.starts_with("text/plain")),
        "{:?}",
        top_keys.headers
    );
    assert_eq!(top_keys.version(), Ok(version));

    let tags = get(&api, "/tags", &owner()).await.json();
    let counts: BTreeMap<&str, &Value> = tags
        .as_array()
        .expect("tag listing")
        .iter()
        .map(|entry| (entry["tag"].as_str().expect("tag name"), &entry["numItems"]))
        .collect();
    assert_eq!(
        counts,
        BTreeMap::from([
            ("childtag", &json!(1)),
            ("other", &json!(1)),
            ("shelf", &json!(1)),
        ])
    );

    assert_eq!(
        tag_meta(&api, "/items/top/tags?sort=title&itemQ=Shelf").await,
        vec![json!({"tag": "shelf", "meta": {"type": 0, "numItems": 1}})]
    );
    assert_eq!(
        tag_meta(&api, "/items/top/tags?sort=title").await,
        vec![
            json!({"tag": "other", "meta": {"type": 0, "numItems": 1}}),
            json!({"tag": "shelf", "meta": {"type": 0, "numItems": 1}}),
        ]
    );

    assert_eq!(
        version_keys(&api, "/items/top?format=versions&since=0").await,
        strings(&["ELSEITM3", "TQPFALS3", "TQPITEM3"])
    );
    assert_eq!(
        version_keys(&api, "/items?format=versions&since=0").await,
        strings(&["CHILDNQ3", "ELSEITM3", "TQPFALS3", "TQPITEM3"])
    );
    assert_eq!(
        version_keys(&api, "/items?format=versions&since=0&includeTrashed=1").await,
        strings(&["CHILDNQ3", "ELSEITM3", "TQPFALS3", "TQPITEM3", "TRASHED3"])
    );
}

#[tokio::test]
async fn malformed_item_data_does_not_break_queries() {
    let server = start().await;
    stored(
        &server,
        "MALFQRM3",
        r#"{"itemType":"book","title":"weird","creators":"notarray","tags":"x","collections":"y"}"#,
    );
    let api = server.api();
    assert_eq!(get(&api, "/tags", &owner()).await.json(), json!([]));
    for path in [
        "/items?q=zzz",
        "/items?q=zzz&qmode=everything",
        "/items?tag=zzz",
        "/collections/y/items",
    ] {
        assert_eq!(
            keys(&api, path, &owner()).await,
            Vec::<String>::new(),
            "{path}"
        );
    }
    assert_eq!(
        keys(&api, "/items?q=weird", &owner()).await,
        strings(&["MALFQRM3"])
    );

    stored(
        &server,
        "BADTAGS3",
        r#"{"itemType":"book","title":"bt","tags":[{"tag":"good"},123,"junk"]}"#,
    );
    let tags = get(&api, "/tags", &owner()).await.json();
    let names: Vec<(&Value, &Value)> = tags
        .as_array()
        .expect("tag listing")
        .iter()
        .map(|entry| (&entry["tag"], &entry["numItems"]))
        .collect();
    assert_eq!(names, vec![(&json!("good"), &json!(1))]);
    assert_eq!(
        keys(&api, "/items?tag=good", &owner()).await,
        strings(&["BADTAGS3"])
    );
}

#[tokio::test]
async fn item_version_maps_include_trashed_versions_only_when_requested() {
    let listing = listing_server().await;
    let server = &listing.server;
    let api = server.api();
    for (scope, older, visible, trashed) in [
        (Scope::Personal, "VERSAA22", "VERSBB22", "VERSCC22"),
        (Scope::PrivateGroup, "VERSDD22", "VERSEE22", "VERSFF22"),
    ] {
        let library = scope.id();
        server.sql(&format!(
            "insert into object (library_id, kind, key, version, data) values
             ({library}, 'item', '{older}', 15, '{{\"itemType\":\"book\"}}'),
             ({library}, 'item', '{visible}', 16, '{{\"itemType\":\"book\"}}'),
             ({library}, 'item', '{trashed}', 17, '{{\"itemType\":\"book\",\"deleted\":1}}');
             update library set version = 17 where id = {library}"
        ));
        for (trash_filter, total, expected) in [
            ("", "1", json!({(visible): 16})),
            ("&includeTrashed=0", "1", json!({(visible): 16})),
            (
                "&includeTrashed=1",
                "2",
                json!({(visible): 16, (trashed): 17}),
            ),
        ] {
            let path = scope
                .library()
                .path(&format!("/items?format=versions&since=15{trash_filter}"));
            let response = api.get(&path).key(&listing.key).send().await;
            assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
            assert_eq!(
                response.single("Content-Type"),
                Ok("application/json"),
                "{path}"
            );
            assert_eq!(response.version(), Ok(LibraryVersion::new(17)), "{path}");
            assert_eq!(response.single("Total-Results"), Ok(total), "{path}");
            assert_eq!(response.json(), expected, "{path}");
        }
    }
}

#[tokio::test]
async fn versions_reads_with_nothing_newer_return_an_empty_map() {
    let server = start().await;
    write(
        &server,
        "/items",
        json!([{"key": "VERSATT2", "itemType": "attachment", "linkMode": "imported_file",
                "filename": "v.pdf"}]),
    )
    .await;
    write(
        &server,
        "/collections",
        json!([{"key": "VERSCLL2", "name": "Versions"}]),
    )
    .await;
    write(
        &server,
        "/searches",
        json!([{"key": "VERSSRC2", "name": "Versions", "conditions": [{"condition": "tag", "operator": "is", "value": "x"}]}]),
    )
    .await;
    write_full_text(&server, "VERSATT2", "versioned").await;
    let before = current(&server);
    let response = server
        .api()
        .post(&PERSONAL.path("/settings"))
        .key(&owner())
        .unmodified_since(before)
        .json(&json!({"tagColors": {"value": [{"name": "aa", "color": "#ff0000"}]}}))
        .send()
        .await;
    assert_eq!(response.status, StatusCode::NO_CONTENT, "{response:?}");
    let version = current(&server);
    assert_eq!(version.get(), before.get() + 1);
    let api = server.api();

    for (path, written) in [
        ("/items", "VERSATT2"),
        ("/items/top", "VERSATT2"),
        ("/collections", "VERSCLL2"),
        ("/searches", "VERSSRC2"),
        ("/fulltext", "VERSATT2"),
    ] {
        assert_eq!(
            version_keys(&api, &format!("{path}?format=versions&since=0")).await,
            [written],
            "{path}"
        );
        let newer = get(
            &api,
            &format!("{path}?format=versions&since={version}"),
            &owner(),
        )
        .await;
        assert_eq!(newer.json(), json!({}), "{path}");
        assert_eq!(newer.version(), Ok(version), "{path}");
    }

    let settings = |since: LibraryVersion| {
        let api = server.api();
        async move {
            api.get(&PERSONAL.path("/settings"))
                .key(&owner())
                .header("If-Modified-Since-Version", &since.to_string())
                .send()
                .await
        }
    };
    let unchanged = settings(version).await;
    assert_eq!(unchanged.status, StatusCode::NOT_MODIFIED, "{unchanged:?}");
    let changed = settings(before).await;
    assert_eq!(changed.status, StatusCode::OK, "{changed:?}");
}
