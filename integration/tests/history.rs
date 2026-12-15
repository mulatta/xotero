use std::collections::BTreeMap;
use std::ops::RangeInclusive;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::{Method, StatusCode, Url};
use serde_json::{json, Value};

use crate::support::api::{Api, HeaderError, Response};
use crate::support::fixtures::{
    fixture_request, listing_seed, listing_server, seed_historical_listing, seed_listing_through,
    send_fixture, Fixture, Listing, Scope, LISTING_KEY_ID,
};
use crate::support::ids::{ApiToken, Library, LibraryId, LibraryVersion, ObjectKey};
use crate::support::raw;
use crate::support::seed::{digest, BOB, BOB_LIBRARY};
use crate::support::server::{Server, OWNER, OWNER_LIBRARY};

const FIXTURE_ORIGIN: &str = "https://library.example.test";
const FIXTURE_WRITE_TIME: &str = "2024-03-02T00:00:00Z";

fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

fn assert_request_timestamp(server: &Server, value: &Value, window: &RangeInclusive<u64>) {
    let timestamp = value.as_str().expect("item timestamp is a string");
    assert!(
        timestamp.len() == 20
            && timestamp
                .bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'T' | b':' | b'Z' | b'-')),
        "invalid item timestamp {timestamp:?}"
    );
    let output = server.sql(&format!(
        r#"select to_char(ts at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
                  extract(epoch from ts)::bigint
           from (values ('{timestamp}'::timestamptz)) as parsed(ts)"#
    ));
    let (utc, seconds) = output.split_once('|').unwrap();
    assert_eq!(timestamp, utc);
    assert!(
        window.contains(&seconds.parse().unwrap()),
        "{utc} outside {window:?}"
    );
}

const LISTINGS: [&str; 42] = [
    "items.json",
    "items.keys",
    "items.versions",
    "items-top.json",
    "items-top.keys",
    "items-top.versions",
    "items-trash.json",
    "items-trash.keys",
    "items-trash.versions",
    "item-children.json",
    "item-children.keys",
    "item-children.versions",
    "collection-items.json",
    "collection-items.keys",
    "collection-items.versions",
    "collection-items-top.json",
    "collection-items-top.keys",
    "collection-items-top.versions",
    "collections.list.json",
    "collections.list.keys",
    "collections.list.versions",
    "searches.list.json",
    "searches.list.keys",
    "searches.list.versions",
    "items.stable-page",
    "items.since-refresh",
    "item.get",
    "collection.get",
    "search.get",
    "failure.absent-object",
    "items.selected-details",
    "items.query-title",
    "items.tag-or",
    "items.trash-selected",
    "tags.library",
    "tags.items",
    "tags.top",
    "tags.collection",
    "tags.trash",
    "unsupported.unknown-format",
    "unsupported.atom",
    "unsupported.invalid-sort",
];

async fn seeded(scope: Scope) -> Listing {
    let listing = listing_server().await;
    seed_historical_listing(&listing.server, scope.id());
    listing
}

fn listed_keys(format: &str, response: &Response) -> Vec<ObjectKey> {
    match format {
        "keys" => match std::str::from_utf8(&response.body).expect("key list is UTF-8") {
            "" | "\n" => Vec::new(),
            text => text
                .strip_suffix('\n')
                .expect("key list ends with a newline")
                .split('\n')
                .map(ObjectKey::new)
                .collect(),
        },
        "json" => response
            .json()
            .as_array()
            .expect("JSON listing is a list")
            .iter()
            .map(|object| ObjectKey::new(object["key"].as_str().expect("object key")))
            .collect(),
        other => panic!("no key sequence for format {other}"),
    }
}

fn next_link(link: &str) -> Option<String> {
    link.split(", <")
        .find(|part| part.contains(r#"rel="next""#))
        .map(|part| {
            part.split('>')
                .next()
                .unwrap_or_default()
                .trim_start_matches([' ', '<'])
                .to_owned()
        })
}

fn localized_body(fixture: &Fixture, origin: &str) -> Value {
    serde_json::from_str(
        &fixture
            .response
            .body
            .to_string()
            .replace(FIXTURE_ORIGIN, origin),
    )
    .expect("localized fixture body parses")
}

pub(super) async fn replay(listing: &Listing, fixture: &Fixture) {
    let contract = &fixture.contract;
    let origin = listing.server.public_url();
    let localize = |text: &str| text.replace(FIXTURE_ORIGIN, &origin);
    let request = &fixture.request;
    assert_eq!(request.method, Method::GET, "{contract}");
    assert_eq!(request.body, Value::Null, "{contract}");
    let api = listing.server.api();
    let url = |query: &[(String, String)]| {
        Url::parse_with_params(&format!("{origin}{}", request.path), query)
            .unwrap_or_else(|error| panic!("{contract} URL: {error}"))
    };

    let response = fixture_request(&api, &url(&request.query), fixture, &listing.key)
        .send()
        .await;
    assert_eq!(
        response.status, fixture.response.status,
        "{contract}: {response:?}"
    );
    for (name, value) in &fixture.response.headers {
        assert_eq!(
            response.single(name),
            Ok(localize(value).as_str()),
            "{contract} {name}"
        );
    }
    for name in ["Link", "Total-Results", "Last-Modified-Version"] {
        if !fixture
            .response
            .headers
            .iter()
            .any(|(expected, _)| expected.eq_ignore_ascii_case(name))
        {
            assert_eq!(
                response.single(name),
                Err(HeaderError::Missing),
                "{contract} {name}"
            );
        }
    }
    match localized_body(fixture, &origin) {
        Value::String(text) => assert_eq!(
            std::str::from_utf8(&response.body),
            Ok(text.as_str()),
            "{contract}"
        ),
        body => assert_eq!(response.json(), body, "{contract}"),
    }

    let Some(sequence) = &fixture.sequence else {
        return;
    };
    let format = request
        .query
        .iter()
        .find(|(name, _)| name == "format")
        .map_or("json", |(_, value)| value.as_str());
    let mut query = request.query.clone();
    query.retain(|(name, _)| name != "start");
    query.push(("start".to_owned(), "0".to_owned()));
    let version = response.version().expect("listing version");
    let total = sequence.len().to_string();
    let limit = query
        .iter()
        .find(|(name, _)| name == "limit")
        .map(|(_, limit)| limit.parse::<usize>().expect("numeric page size"))
        .filter(|limit| *limit > 0)
        .unwrap_or(sequence.len());
    let mut page = Some(url(&query));
    let mut seen = Vec::new();
    while let Some(next) = page {
        let response = fixture_request(&api, &next, fixture, &listing.key)
            .send()
            .await;
        assert_eq!(
            response.status,
            StatusCode::OK,
            "{contract} {next}: {response:?}"
        );
        assert_eq!(response.version(), Ok(version), "{contract} {next}");
        assert_eq!(
            response.single("Total-Results"),
            Ok(total.as_str()),
            "{contract} {next}"
        );
        let keys = listed_keys(format, &response);
        assert_eq!(
            keys.len(),
            limit.min(sequence.len() - seen.len()),
            "{contract} {next}"
        );
        seen.extend(keys);
        page = next_link(response.header("Link").unwrap_or_default()).map(|next| {
            Url::parse(&next).unwrap_or_else(|error| panic!("{contract} next {next}: {error}"))
        });
        assert_eq!(
            page.is_some(),
            seen.len() < sequence.len(),
            "{contract} {next}"
        );
    }
    assert_eq!(&seen, sequence, "{contract}");
}

async fn replay_listings(scope: Scope) {
    let listing = seeded(scope).await;
    let fixtures = scope.fixtures();
    for suffix in LISTINGS {
        replay(&listing, &fixtures.get(suffix)).await;
    }
}

#[tokio::test]
async fn personal_listings_match_the_22a_fixtures() {
    replay_listings(Scope::Personal).await;
}

#[tokio::test]
async fn private_group_listings_match_the_22a_fixtures() {
    replay_listings(Scope::PrivateGroup).await;
}

#[tokio::test]
async fn child_collection_listings_match_fixtures_in_both_scopes() {
    for scope in Scope::BOTH {
        let listing = seeded(scope).await;
        replay(&listing, &scope.fixtures().get("collections.children")).await;
        let api = listing.server.api();
        let leaf = scope.library().path("/collections/CQLS2222/collections");
        let empty = api.get(&leaf).key(&listing.key).send().await;
        assert_eq!(empty.status, StatusCode::OK, "{empty:?}");
        assert_eq!(empty.single("Total-Results"), Ok("0"));
        assert_eq!(empty.json(), json!([]));
        let missing = scope.library().path("/collections/ABSENT22/collections");
        let absent = api.get(&missing).key(&listing.key).send().await;
        assert_eq!(absent.status, StatusCode::NOT_FOUND, "{absent:?}");
    }
}

#[tokio::test]
async fn top_collection_listings_match_fixtures_in_both_scopes() {
    for scope in Scope::BOTH {
        let listing = seeded(scope).await;
        replay(&listing, &scope.fixtures().get("collections.top")).await;
        insert_object(
            &listing.server,
            scope.id(),
            "collection",
            &json!({"key": "CQLT2222", "version": 18, "name": "Archive"}),
        );
        let api = listing.server.api();
        let top = |query: &str| scope.library().path(&format!("/collections/top?{query}"));

        let keys = api
            .get(&top("format=keys&sort=title&direction=asc"))
            .key(&listing.key)
            .send()
            .await;
        assert_eq!(keys.status, StatusCode::OK, "{keys:?}");
        assert_eq!(keys.single("Total-Results"), Ok("2"));
        assert_eq!(keys.single("Last-Modified-Version"), Ok("18"));
        assert_eq!(keys.body, b"CQLT2222\nCQLL2222\n");

        let versions = api
            .get(&top("format=versions"))
            .key(&listing.key)
            .send()
            .await;
        assert_eq!(versions.json(), json!({"CQLL2222": 15, "CQLT2222": 18}));

        let first = api
            .get(&top("format=keys&sort=title&direction=asc&limit=1"))
            .key(&listing.key)
            .send()
            .await;
        assert_eq!(first.body, b"CQLT2222\n");
        let next = next_link(first.header("Link").unwrap_or_default()).expect("next link");
        let second = api
            .url(Method::GET, &next)
            .header("Zotero-API-Version", "3")
            .key(&listing.key)
            .send()
            .await;
        assert_eq!(second.body, b"CQLL2222\n", "{next}");

        let since = api
            .get(&top("format=keys&since=15"))
            .key(&listing.key)
            .send()
            .await;
        assert_eq!(since.body, b"CQLT2222\n");

        let selected = api
            .get(&top("collectionKey=CQLS2222,CQLL2222"))
            .key(&listing.key)
            .send()
            .await;
        assert_eq!(selected.status, StatusCode::OK, "{selected:?}");
        assert_eq!(selected.single("Total-Results"), Ok("1"));
        assert_eq!(listed_keys("json", &selected), [ObjectKey::new("CQLL2222")]);

        let anonymous = api.get(&top("format=keys")).send().await;
        let library = api
            .get(&scope.library().path("/collections?format=keys"))
            .send()
            .await;
        assert_ne!(anonymous.status, StatusCode::OK, "{anonymous:?}");
        assert_eq!(anonymous.status, library.status, "{anonymous:?}");
    }
}

fn rejection_state(server: &Server) -> String {
    server.sql(
        "select json_build_array(
           (select json_agg(l order by id) from library l),
           (select json_agg(o order by library_id, kind, key) from object o),
           (select json_agg(d order by library_id, kind, key) from deletion d))",
    )
}

#[tokio::test]
async fn single_item_patch_rejections_match_the_22a_fixtures() {
    for scope in Scope::BOTH {
        let listing = seeded(scope).await;
        let server = &listing.server;
        let fixtures = scope.fixtures();
        assert_eq!(
            server.sql(&format!(
                "select l.version || ':' || o.version from library l
                 join object o on o.library_id = l.id
                 where l.id = {} and o.kind = 'item' and o.key = 'BQQK2222'",
                scope.id()
            )),
            "18:18",
            "{scope:?} library and BQQK2222 versions"
        );
        let before = rejection_state(server);
        let api = server.api();
        for suffix in [
            "failure.stale-object",
            "failure.absent-condition",
            "failure.malformed-object",
        ] {
            let fixture = fixtures.get(suffix);
            let contract = &fixture.contract;
            assert_eq!(fixture.request.method, Method::PATCH, "{contract}");
            assert!(fixture.request.query.is_empty(), "{contract}");
            let url = Url::parse(&format!("{}{}", server.public_url(), fixture.request.path))
                .unwrap_or_else(|error| panic!("{contract} URL: {error}"));
            let response = fixture_request(&api, &url, &fixture, &listing.key)
                .json(&fixture.request.body)
                .send()
                .await;
            assert_eq!(
                response.status, fixture.response.status,
                "{contract}: {response:?}"
            );
            assert_eq!(response.json(), fixture.response.body, "{contract}");
            for name in ["Content-Type", "Last-Modified-Version"] {
                assert_eq!(
                    response.single(name),
                    fixture.header(name),
                    "{contract} {name}"
                );
            }
            assert_eq!(
                rejection_state(server),
                before,
                "{contract} changed the database"
            );
        }
    }
}

#[tokio::test]
async fn tag_and_item_listings_match_the_22a_fixtures() {
    for scope in Scope::BOTH {
        let listing = seeded(scope).await;
        insert_object(
            &listing.server,
            scope.id(),
            "item",
            &json!({
                "key": "TAND2222",
                "version": 18,
                "itemType": "book",
                "title": "Both tags",
                "tags": [{"tag": "systems", "type": 0}, {"tag": "history", "type": 0}],
            }),
        );
        replay(&listing, &scope.fixtures().get("items.tag-and")).await;
    }
}

#[tokio::test]
async fn indexed_attachments_match_the_full_text_search_fixtures() {
    for (scope, key) in [
        (Scope::Personal, "FTMAT222"),
        (Scope::PrivateGroup, "FTMAT223"),
    ] {
        let listing = seeded(scope).await;
        insert_object(
            &listing.server,
            scope.id(),
            "item",
            &json!({
                "key": key,
                "version": 18,
                "itemType": "attachment",
                "linkMode": "linked_file",
                "title": "Indexed document",
                "contentType": "text/plain",
            }),
        );
        let api = listing.server.api();
        let search = api
            .get(
                &scope
                    .library()
                    .path("/items?format=json&q=mathematics&qmode=everything"),
            )
            .key(&listing.key)
            .send()
            .await;
        assert_eq!(search.status, StatusCode::OK, "{scope:?}: {search:?}");
        assert_eq!(search.json(), json!([]), "{scope:?}");
        assert_eq!(search.single("Total-Results"), Ok("0"), "{scope:?}");
        let put = api
            .request(
                Method::PUT,
                &scope.library().path(&format!("/items/{key}/fulltext")),
            )
            .key(&listing.key)
            .json(&json!({"content": "notes on mathematics"}))
            .send()
            .await;
        assert_eq!(put.status, StatusCode::NO_CONTENT, "{scope:?}: {put:?}");
        replay(&listing, &scope.fixtures().get("items.query-fulltext")).await;
    }
}

#[tokio::test]
async fn personal_my_publications_listings_match_the_fixtures() {
    let listing = seeded(Scope::Personal).await;
    listing.server.sql(&format!(
        r#"update object set data = data || '{{"inPublications":true}}'::jsonb
           where library_id = {OWNER_LIBRARY} and kind = 'item' and key = 'BQQK2222'"#
    ));
    let fixtures = Scope::Personal.fixtures();
    for suffix in [
        "publications.json",
        "publications-top.json",
        "publications-top.keys",
        "tags.publications",
        "publications.keys",
        "publications.versions",
        "publications-top.versions",
    ] {
        replay(&listing, &fixtures.get(suffix)).await;
    }
}

#[tokio::test]
async fn group_publications_routes_return_not_found() {
    let listing = seeded(Scope::PrivateGroup).await;
    let fixtures = Scope::PrivateGroup.fixtures();
    for suffix in [
        "publications.json",
        "publications.keys",
        "publications.versions",
        "publications-top.json",
        "publications-top.keys",
        "publications-top.versions",
        "tags.publications",
    ] {
        replay(&listing, &fixtures.get(suffix)).await;
    }
}

#[tokio::test]
async fn personal_publications_top_excludes_published_children() {
    let listing = listing_server().await;
    let server = &listing.server;
    for data in [
        json!({"key": "PUBPAR22", "version": 17, "itemType": "book", "inPublications": true}),
        json!({"key": "PUBNTE22", "version": 18, "itemType": "note", "inPublications": true,
               "parentItem": "PUBPAR22", "note": "Published note"}),
        json!({"key": "PUBDEL22", "version": 19, "itemType": "note", "inPublications": true,
               "parentItem": "PUBPAR22", "deleted": true}),
        json!({"key": "PUBPRV22", "version": 20, "itemType": "note", "inPublications": false,
               "parentItem": "PUBPAR22"}),
    ] {
        insert_object(server, OWNER_LIBRARY, "item", &data);
    }
    server.sql(&format!(
        "update library set version = 20 where id = {OWNER_LIBRARY}"
    ));
    for (suffix, expected, total) in [
        ("", json!({"PUBPAR22": 17, "PUBNTE22": 18}), "2"),
        ("/top", json!({"PUBPAR22": 17}), "1"),
    ] {
        let path = format!("/users/{OWNER}/publications/items{suffix}?format=versions&since=0");
        let response = server.api().get(&path).key(&listing.key).send().await;
        assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
        assert_eq!(response.single("Total-Results"), Ok(total), "{path}");
        assert_eq!(response.single("Last-Modified-Version"), Ok("20"), "{path}");
        assert_eq!(response.json(), expected, "{path}");
    }
}

#[tokio::test]
async fn personal_and_private_group_item_listings_respect_trash_filters() {
    let seed = listing_seed();
    let mut all: Vec<ObjectKey> = seed["writes"]
        .as_array()
        .expect("seed writes")
        .iter()
        .filter(|write| write["path_suffix"] == "/items")
        .flat_map(|write| write["body"].as_array().expect("seed write body"))
        .map(|item| ObjectKey::new(item["key"].as_str().expect("seed item key")))
        .collect();
    all.sort_unstable();
    all.dedup();
    let trash = vec![ObjectKey::new("TRSH2222")];
    let active: Vec<ObjectKey> = all
        .iter()
        .copied()
        .filter(|key| !trash.contains(key))
        .collect();
    for scope in Scope::BOTH {
        let listing = seeded(scope).await;
        let api = listing.server.api();
        for (suffix, expected) in [
            ("/items?format=keys", &active),
            ("/items?format=keys&includeTrashed=0", &active),
            ("/items?format=keys&includeTrashed=1", &all),
            ("/items/trash?format=keys&includeTrashed=1", &trash),
        ] {
            let response = api
                .get(&scope.library().path(suffix))
                .key(&listing.key)
                .send()
                .await;
            assert_eq!(
                response.status,
                StatusCode::OK,
                "{scope:?} {suffix}: {response:?}"
            );
            let mut keys = listed_keys("keys", &response);
            keys.sort_unstable();
            assert_eq!(&keys, expected, "{scope:?} {suffix}");
            assert_eq!(
                response.single("Total-Results"),
                Ok(expected.len().to_string().as_str()),
                "{scope:?} {suffix}"
            );
        }
    }
}

#[derive(Debug, PartialEq)]
struct Changes {
    total: usize,
    version: LibraryVersion,
    body: Value,
}

async fn personal_changes(api: &Api, key: &ApiToken, since: LibraryVersion) -> Changes {
    let response = api
        .get(&Library::User(OWNER).path(&format!("/items?since={since}")))
        .key(key)
        .send()
        .await;
    assert_eq!(
        response.status,
        StatusCode::OK,
        "since {since}: {response:?}"
    );
    Changes {
        total: response
            .single("Total-Results")
            .expect("one Total-Results")
            .parse()
            .expect("Total-Results is a count"),
        version: response.version().expect("one Last-Modified-Version"),
        body: response.json(),
    }
}

const SNAPSHOT_GATE: i64 = 22022;

#[tokio::test]
async fn a_concurrent_item_write_leaves_the_in_flight_listing_and_its_version_consistent() {
    let listing = seeded(Scope::Personal).await;
    let server = &listing.server;
    let api = server.api();
    let since = LibraryVersion::new(17);
    let old = personal_changes(&api, &listing.key, since).await;
    assert_eq!(
        (
            old.total,
            old.version,
            &old.body[0]["key"],
            &old.body[0]["meta"]["numChildren"]
        ),
        (1, LibraryVersion::new(18), &json!("BQQK2222"), &json!(1)),
        "{old:?}"
    );
    assert_eq!(old.body.as_array().map(Vec::len), Some(1), "{old:?}");

    let shadow = server.sql("select current_user");
    server.sql(&format!(
        "create schema {shadow};
         create table {shadow}.library as select * from public.library;
         create table {shadow}.snapshot_items (like public.object including generated);
         insert into {shadow}.snapshot_items (library_id, kind, key, version, data)
         select library_id, kind, key, version, data from public.object
         where library_id = {OWNER_LIBRARY};
         create view {shadow}.object as select i.* from {shadow}.snapshot_items i
         cross join pg_advisory_xact_lock_shared({SNAPSHOT_GATE})"
    ));

    let mut writer = server.session();
    let writer_pid = writer.query("select pg_backend_pid();");
    assert_eq!(
        writer.query(&format!(
            "begin; select 'held' from pg_advisory_xact_lock({SNAPSHOT_GATE});"
        )),
        "held"
    );
    let pending = {
        let (api, key) = (server.api(), listing.key.clone());
        tokio::spawn(async move { personal_changes(&api, &key, since).await })
    };
    let deadline = Instant::now() + Duration::from_secs(20);
    while server.sql(&format!(
        "select exists (select from pg_locks where locktype = 'advisory' and not granted
                        and {writer_pid} = any(pg_blocking_pids(pid)))"
    )) != "t"
    {
        assert!(!pending.is_finished(), "the listing bypassed the gate");
        assert!(
            Instant::now() < deadline,
            "the listing did not wait for the writer"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(
        writer.query(&format!(
            r#"update {shadow}.library set version = 19 where id = {OWNER_LIBRARY};
               insert into {shadow}.snapshot_items (library_id, kind, key, version, data)
               values ({OWNER_LIBRARY}, 'item', 'SNAP2222', 19,
                       '{{"key":"SNAP2222","version":19,"itemType":"note","parentItem":"BQQK2222"}}');
               commit; select 'released';"#
        )),
        "released"
    );
    let first = pending.await.expect("listing task");
    assert_eq!(first, old, "the in-flight listing kept its snapshot");

    let now = personal_changes(&api, &listing.key, since).await;
    let by_key: BTreeMap<&str, &Value> = now
        .body
        .as_array()
        .expect("listing is a list")
        .iter()
        .map(|item| (item["key"].as_str().expect("item key"), item))
        .collect();
    assert_eq!(
        (
            now.total,
            now.version,
            by_key.keys().copied().collect::<Vec<_>>()
        ),
        (2, LibraryVersion::new(19), vec!["BQQK2222", "SNAP2222"]),
        "{now:?}"
    );
    assert_eq!(by_key["BQQK2222"]["meta"]["numChildren"], 2, "{now:?}");
    assert_eq!(by_key["SNAP2222"]["version"], 19, "{now:?}");
    let refresh = personal_changes(&api, &listing.key, first.version).await;
    assert_eq!(
        refresh,
        Changes {
            total: 1,
            version: LibraryVersion::new(19),
            body: json!([by_key["SNAP2222"]]),
        }
    );
}

struct Reader<'a> {
    api: Api,
    address: String,
    key: &'a ApiToken,
}

impl Reader<'_> {
    async fn get(&self, path: &str, modified_since: Option<&str>) -> Response {
        let request = self.api.get(path).key(self.key);
        match modified_since {
            Some(cursor) => request.header("If-Modified-Since-Version", cursor),
            None => request,
        }
        .send()
        .await
    }

    fn raw(
        &self,
        method: &str,
        path: &str,
        key: &ApiToken,
        modified_since: Option<&str>,
    ) -> (raw::Head, Vec<u8>) {
        let mut headers = vec![
            ("Zotero-API-Key", key.as_str()),
            ("Zotero-API-Version", "3"),
        ];
        headers.extend(modified_since.map(|cursor| ("If-Modified-Since-Version", cursor)));
        raw::exchange(&self.address, method, path, &headers)
    }
}

#[tokio::test]
async fn single_object_get_and_head_use_the_authorized_library_and_object_version() {
    let listing = listing_server().await;
    let server = &listing.server;
    for scope in Scope::BOTH {
        seed_historical_listing(server, scope.id());
    }
    let bob = ApiToken::new("bob-desktop-key");
    let bob_no_notes = ApiToken::new("bob-no-notes-writer");
    server.sql(&format!(
        r#"insert into users (id, username, display_name) values ({BOB}, 'bob', 'Bob');
           insert into library (id, version, kind) values ({BOB_LIBRARY}, 3, 'personal');
           insert into personal_libraries (user_id, library_id) values ({BOB}, {BOB_LIBRARY});
           insert into object (library_id, kind, key, version, data)
           values ({BOB_LIBRARY}, 'item', 'NTEDEL23', 3,
                   '{{"key":"NTEDEL23","version":3,"itemType":"note","note":"visible"}}');
           insert into api_keys (id, user_id, name, token_hash) values
           (7201, {BOB}, 'Bob desktop', decode('{bob_hash}', 'hex')),
           (7202, {BOB}, 'Bob no-notes writer', decode('{no_notes_hash}', 'hex'));
           insert into api_key_user_permissions (api_key_id, library, notes, write, files)
           values (7201, true, true, true, true), (7202, true, false, true, false)"#,
        bob_hash = digest(&bob),
        no_notes_hash = digest(&bob_no_notes),
    ));
    let reader = Reader {
        api: server.api(),
        address: server.address(),
        key: &listing.key,
    };
    let personal = Scope::Personal.library();
    let group = Scope::PrivateGroup.library();

    let before = reader.get(&personal.path("/items/BQQK2222"), None).await;
    assert_eq!(before.status, StatusCode::OK, "{before:?}");
    assert_eq!(before.json()["data"]["title"], "Private research");
    let group_before = reader.get(&group.path("/items/BQQK2222"), None).await;
    assert_eq!(group_before.status, StatusCode::OK, "{group_before:?}");
    assert_eq!(group_before.json()["data"]["title"], "Private research");
    let versions = reader
        .get(&personal.path("/items?format=versions"), None)
        .await;
    assert_eq!(versions.status, StatusCode::OK, "{versions:?}");
    let retitled = reader
        .api
        .patch(&personal.path("/items"))
        .key(&listing.key)
        .unmodified_since(versions.version().expect("library version"))
        .json(&json!([{"key": "BQQK2222", "title": "Personal research"}]))
        .send()
        .await;
    assert_eq!(retitled.status, StatusCode::OK, "{retitled:?}");

    let origin = server.public_url();
    for (scope, kind, id, title) in [
        (Scope::Personal, "user", 101, "Personal research"),
        (Scope::PrivateGroup, "group", 303, "Private research"),
    ] {
        for (plural, singular, key) in [
            ("items", "item", "BQQK2222"),
            ("collections", "collection", "CQLL2222"),
            ("searches", "search", "SRCH2222"),
        ] {
            let collection = scope.library().path(&format!("/{plural}"));
            let path = format!("{collection}/{key}");
            let response = reader.get(&path, None).await;
            assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
            let object = response.json();
            let version = response.version().expect("object version");
            assert_eq!(object["key"], key, "{path}");
            assert_eq!(object["version"], version.get(), "{path}");
            assert_eq!(
                (&object["library"]["id"], &object["library"]["type"]),
                (&json!(id), &json!(kind)),
                "{path}"
            );
            assert_eq!(
                object["links"]["self"]["href"],
                format!("{origin}{path}"),
                "{path}"
            );
            let library_url = format!("{origin}/library/{kind}s/{id}");
            assert_eq!(
                object["library"]["links"]["alternate"],
                json!({"href": library_url, "type": "text/html"}),
                "{path}"
            );
            if plural == "searches" {
                assert!(object["links"].get("alternate").is_none());
            } else {
                assert_eq!(
                    object["links"]["alternate"],
                    json!({"href": format!("{library_url}/{plural}/{key}"), "type": "text/html"}),
                    "{path}"
                );
            }
            assert_eq!(
                response.single("Content-Type"),
                Ok("application/json"),
                "{path}"
            );
            for name in ["Total-Results", "Link"] {
                assert_eq!(response.single(name), Err(HeaderError::Missing), "{path}");
            }
            if plural == "items" {
                assert_eq!(object["data"]["title"], title, "{path}");
            }
            if plural == "searches" {
                assert_eq!(object.get("meta"), None, "{path}");
            }

            let batch = reader
                .get(&format!("{collection}?{singular}Key={key}"), None)
                .await;
            assert_eq!(batch.status, StatusCode::OK, "{path}: {batch:?}");
            assert!(
                batch.version().expect("batch version").get() >= version.get(),
                "{path}: {batch:?}"
            );
            let selected = if plural == "items" {
                object.clone()
            } else {
                json!({"key": key, "version": version.get(), "data": object["data"]})
            };
            assert_eq!(batch.json(), json!([selected]), "{path}");
            let page = reader.get(&format!("{collection}?limit=100"), None).await;
            assert_eq!(page.status, StatusCode::OK, "{path}: {page:?}");
            let listed: Vec<Value> = page
                .json()
                .as_array()
                .expect("page is a list")
                .iter()
                .filter(|entry| entry["key"] == key)
                .cloned()
                .collect();
            assert_eq!(listed, vec![object.clone()], "{path}");

            let (head, body) = reader.raw("HEAD", &path, &listing.key, None);
            let version_text = version.to_string();
            assert_eq!(
                (
                    head.status,
                    head.header("Last-Modified-Version"),
                    head.header("Content-Type"),
                    body.as_slice(),
                ),
                (
                    200,
                    Some(version_text.as_str()),
                    Some("application/json"),
                    &b""[..],
                ),
                "HEAD {path}: {:?}",
                head.headers
            );
            for name in ["Total-Results", "Link"] {
                assert_eq!(head.header(name), None, "HEAD {path}");
            }

            for cursor in [
                (version.get() - 1).to_string(),
                version_text.clone(),
                (version.get() + 1).to_string(),
                "invalid".to_owned(),
            ] {
                let fresh = reader.get(&path, Some(&cursor)).await;
                assert_eq!(
                    (fresh.status, fresh.version(), fresh.json()),
                    (StatusCode::OK, Ok(version), object.clone()),
                    "{path} since {cursor}"
                );
            }

            for method in ["GET", "HEAD"] {
                let missing = format!("{collection}/MISSING2");
                let (head, _) = reader.raw(method, &missing, &listing.key, Some("99999"));
                assert_eq!(
                    (head.status, head.header("Last-Modified-Version")),
                    (404, None),
                    "{method} {missing}"
                );
                let invalid = format!("{collection}/invalid");
                let (head, _) = reader.raw(method, &invalid, &listing.key, None);
                assert_eq!(head.status, 404, "{method} {invalid}");
                let (head, _) = reader.raw(method, &path, &bob, None);
                assert_eq!(head.status, 403, "{method} {path} with Bob's key");
            }
        }
    }

    let group_after = reader.get(&group.path("/items/BQQK2222"), None).await;
    assert_eq!(
        (group_after.status, group_after.version(), &group_after.body),
        (StatusCode::OK, group_before.version(), &group_before.body),
        "the personal PATCH left the group copy alone"
    );

    let note = Library::User(BOB).path("/items/NTEDEL23");
    let visible = reader.api.get(&note).key(&bob).send().await;
    assert_eq!(visible.status, StatusCode::OK, "{note}: {visible:?}");
    assert_eq!(visible.json()["data"]["itemType"], "note", "{note}");
    for method in ["GET", "HEAD"] {
        let (head, body) = reader.raw(method, &note, &bob_no_notes, Some("99999"));
        assert_eq!(
            (head.status, head.header("Last-Modified-Version")),
            (404, None),
            "{method} {note} without notes access: {}",
            String::from_utf8_lossy(&body)
        );
    }
}

#[tokio::test]
async fn catalog_tag_exclusions_and_item_type_unions_match_fixtures() {
    for scope in Scope::BOTH {
        let listing = listing_server().await;
        for item in [
            json!({
                "key": "NBKK2222",
                "version": 17,
                "itemType": "book",
                "title": "Systems book",
                "dateModified": "2025-01-03T00:00:00Z",
                "tags": [{"tag": "systems", "type": 0}],
            }),
            json!({
                "key": "NJUR2222",
                "version": 16,
                "itemType": "journalArticle",
                "title": "History article",
                "dateModified": "2025-01-02T00:00:00Z",
                "tags": [{"tag": "history", "type": 0}],
            }),
            json!({
                "key": "NATCH222",
                "version": 15,
                "itemType": "attachment",
                "linkMode": "linked_file",
                "title": "Linked attachment",
                "dateModified": "2025-01-01T00:00:00Z",
            }),
        ] {
            insert_object(&listing.server, scope.id(), "item", &item);
        }
        listing.server.sql(&format!(
            "update library set version = 18 where id = {}",
            scope.id()
        ));
        let fixtures = scope.fixtures();
        for suffix in ["items.tag-negation", "items.types"] {
            replay(&listing, &fixtures.get(suffix)).await;
        }
    }
}

#[tokio::test]
async fn escaped_tag_listings_match_the_fixtures_in_both_scopes() {
    for scope in Scope::BOTH {
        let listing = listing_server().await;
        for (key, version, title, tag) in [
            ("ESCT2222", 17, "Literal", "-literal || delimiter"),
            ("ESCH2222", 16, "Hyphen", "-literal"),
            ("ESCD2222", 15, "Delimiter", "delimiter"),
            ("ESCB2222", 14, "Backslash", r"-literal \|| delimiter"),
            ("ESCA2222", 13, "Alpha", "aa"),
            ("ESCU2222", 12, "Unspaced", "aa||bb"),
        ] {
            insert_object(
                &listing.server,
                scope.id(),
                "item",
                &json!({
                    "key": key,
                    "version": version,
                    "itemType": "book",
                    "title": title,
                    "tags": [{"tag": tag, "type": 0}],
                }),
            );
        }
        listing.server.sql(&format!(
            "update library set version = 18 where id = {}",
            scope.id()
        ));
        replay(&listing, &scope.fixtures().get("items.escaped-tag")).await;

        let api = listing.server.api();
        for (tag, expected) in [
            ("aa%7C%7Cbb", &["ESCU2222"][..]),
            ("aa%20%7C%7C%20aa%7C%7Cbb", &["ESCA2222", "ESCU2222"]),
        ] {
            let path = scope
                .library()
                .path(&format!("/items?format=keys&sort=title&tag={tag}"));
            let response = api.get(&path).key(&listing.key).send().await;
            assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
            assert_eq!(
                listed_keys("keys", &response),
                expected
                    .iter()
                    .copied()
                    .map(ObjectKey::new)
                    .collect::<Vec<_>>(),
                "{path}"
            );
        }
    }
}

fn merged(base: &Value, overlay: &Value) -> Value {
    let mut object = base.as_object().expect("object data").clone();
    object.extend(overlay.as_object().expect("object data").clone());
    Value::Object(object)
}

fn object_state(server: &Server, library: LibraryId, kind: &str, key: &str) -> Value {
    serde_json::from_str(&server.sql(&format!(
        "select jsonb_build_object('library', l.version,
           'version', o.version, 'data', o.data, 'deleted', d.version)
         from library l
         left join object o on o.library_id = l.id and o.kind = '{kind}' and o.key = '{key}'
         left join deletion d on d.library_id = l.id and d.kind = '{kind}' and d.key = '{key}'
         where l.id = {library}"
    )))
    .expect("object state is JSON")
}

fn insert_object(server: &Server, library: LibraryId, kind: &str, data: &Value) {
    server.sql(&format!(
        "insert into object (library_id, kind, key, version, data)
         values ({library}, '{kind}', '{key}', {version}, '{data}')",
        key = data["key"].as_str().expect("object key"),
        version = data["version"].as_i64().expect("object version"),
        data = data.to_string().replace('\'', "''"),
    ));
}

fn unmodified_since(fixture: &Fixture) -> i64 {
    fixture
        .request
        .headers
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case("If-Unmodified-Since-Version"))
        .map(|(_, value)| value.parse().expect("version condition is an integer"))
        .unwrap_or_else(|| panic!("{} has no version condition", fixture.contract))
}

struct ObjectWrite {
    kind: &'static str,
    seed: Value,
    collections: Vec<Value>,
    library_version: i64,
}

async fn replay_object_write(
    listing: &Listing,
    scope: Scope,
    fixture: &Fixture,
    write: ObjectWrite,
) -> Value {
    let server = &listing.server;
    let contract = &fixture.contract;
    let operation = contract.rsplit('.').next().expect("contract operation");
    assert_eq!(
        fixture.request.method.as_str(),
        operation.to_ascii_uppercase(),
        "{contract}"
    );
    assert!(fixture.request.query.is_empty(), "{contract}");
    let key = fixture.path_key();
    assert_eq!(write.seed["key"], key, "{contract}");
    insert_object(server, scope.id(), write.kind, &write.seed);
    for collection in &write.collections {
        insert_object(server, scope.id(), "collection", collection);
    }
    server.sql(&format!(
        "update library set version = {} where id = {}",
        write.library_version,
        scope.id()
    ));

    let start = unix_seconds();
    let response = send_fixture(server, fixture, &listing.key).await;
    let window = start..=unix_seconds();
    assert_eq!(
        response.status, fixture.response.status,
        "{contract}: {response:?}"
    );
    assert_eq!(fixture.response.body, Value::Null, "{contract}");
    assert!(response.body.is_empty(), "{contract}: {response:?}");
    for name in ["Content-Type", "Last-Modified-Version"] {
        assert_eq!(
            response.single(name),
            fixture.header(name),
            "{contract} {name}"
        );
    }
    let written = fixture.response_version();
    let version = json!({"version": written});
    let mut expected = match operation {
        "put" => json!({
            "library": written,
            "version": written,
            "data": merged(&fixture.request.body, &version),
            "deleted": null,
        }),
        "patch" => json!({
            "library": written,
            "version": written,
            "data": merged(&merged(&write.seed, &fixture.request.body), &version),
            "deleted": null,
        }),
        "delete" => json!({
            "library": written,
            "version": null,
            "data": null,
            "deleted": written,
        }),
        other => panic!("{contract}: no write operation {other}"),
    };
    let state = object_state(server, scope.id(), write.kind, key);
    if operation == "patch" && write.kind == "item" {
        assert_request_timestamp(server, &state["data"]["dateModified"], &window);
        expected["data"]["dateModified"] = state["data"]["dateModified"].clone();
    }
    assert_eq!(state, expected, "{contract}");
    expected
}

#[tokio::test]
async fn new_items_share_the_write_timestamp_on_read() {
    let listing = listing_server().await;
    let path = Scope::Personal.library().path("/items");
    listing.server.sql(
        "create function delay_second_item() returns trigger language plpgsql as $$
           begin perform pg_sleep(1); return new; end $$;
         create trigger delay_second_item after insert on object
           for each row when (new.key = 'BQQKAA22') execute function delay_second_item()",
    );
    let start = unix_seconds();
    let response = bulk_request(
        &listing,
        Method::POST,
        &path,
        Some(&json!([
            {"key": "BQQKAA22", "version": 0, "itemType": "book", "title": "First"},
            {"key": "NQTEAA22", "version": 0, "itemType": "note", "note": "Second"},
            {"key": "LINKAA22", "version": 0, "itemType": "attachment", "parentItem": "BQQKAA22",
             "linkMode": "linked_url", "url": "https://example.test/"},
            {"key": "IMAGEA22", "version": 0, "itemType": "attachment", "parentItem": "NQTEAA22",
             "linkMode": "embedded_image", "filename": "figure.png", "contentType": "image/png"}
        ])),
        None,
    )
    .await;
    let window = start..=unix_seconds();
    assert_eq!(response.status, StatusCode::OK);
    let report = response.json();
    assert_eq!(report["failed"], json!({}));
    let timestamp = &report["successful"]["0"]["data"]["dateAdded"];
    assert_request_timestamp(&listing.server, timestamp, &window);
    for (index, key) in [
        ("0", "BQQKAA22"),
        ("1", "NQTEAA22"),
        ("2", "LINKAA22"),
        ("3", "IMAGEA22"),
    ] {
        let read = listing
            .server
            .api()
            .get(&format!("{path}/{key}"))
            .key(&listing.key)
            .send()
            .await;
        assert_eq!(read.status, StatusCode::OK);
        let object = read.json();
        let data = &object["data"];
        assert_eq!(data, &report["successful"][index]["data"]);
        assert_eq!(&data["dateAdded"], timestamp);
        assert_eq!(&data["dateModified"], timestamp);
        if key == "IMAGEA22" {
            assert!(data.get("tags").is_none());
            assert!(data.get("relations").is_none());
        } else {
            assert_eq!(data["tags"], json!([]));
            assert_eq!(data["relations"], json!({}));
        }
        if key == "BQQKAA22" || key == "NQTEAA22" {
            assert_eq!(data["collections"], json!([]));
        } else {
            assert!(data.get("collections").is_none());
        }
    }
}

#[tokio::test]
async fn item_updates_keep_or_advance_dates_as_fields_change() {
    let listing = listing_server().await;
    seed_listing_through(&listing.server, Scope::Personal.id(), Some(17));
    let path = Scope::Personal.library().path("/items");
    let old = "2024-01-01T00:00:00Z";
    let report = bulk_request(
        &listing,
        Method::POST,
        &path,
        Some(&json!([
            {"key": "BQQK2222", "inPublications": true, "collections": [],
             "relations": {"dc:relation": "http://zotero.org/users/1/items/RELATED2"}},
            {"key": "BQQK2222", "title": "Revised", "dateModified": old},
            {"key": "BQQK2222", "title": "Revised"}
        ])),
        Some("17"),
    )
    .await;
    assert_eq!(report.status, StatusCode::OK);
    let body = report.json();
    assert_eq!(body["failed"], json!({}));
    for index in ["0", "1"] {
        assert_eq!(body["successful"][index]["data"]["dateAdded"], old);
        assert_eq!(body["successful"][index]["data"]["dateModified"], old);
    }
    assert_eq!(body["unchanged"], json!({"2": "BQQK2222"}));

    let item = format!("{path}/BQQK2222");
    let start = unix_seconds();
    let put = bulk_request(
        &listing,
        Method::PUT,
        &item,
        Some(&json!({"itemType": "book", "title": "Revised",
                     "tags": [], "relations": {}, "collections": []})),
        Some(report.single("Last-Modified-Version").unwrap()),
    )
    .await;
    let window = start..=unix_seconds();
    assert_eq!(put.status, StatusCode::NO_CONTENT);
    let read = listing
        .server
        .api()
        .get(&item)
        .key(&listing.key)
        .send()
        .await;
    assert_eq!(read.status, StatusCode::OK);
    let data = &read.json()["data"];
    assert_eq!(data["dateAdded"], old);
    assert_request_timestamp(&listing.server, &data["dateModified"], &window);
    assert!(data.get("date").is_none());
}

#[tokio::test]
async fn bulk_item_success_metadata_excludes_later_children() {
    for (scope, parent, parent_field) in [
        (Scope::Personal, "BQQKAA22", json!("BQQKAA22")),
        (Scope::PrivateGroup, "BQQKAA22", json!("BQQKAA22")),
        (Scope::PrivateGroup, "22222222", json!(22222222)),
    ] {
        let listing = listing_server().await;
        let api = listing.server.api();
        let path = scope.library().path("/items");
        let response = api
            .post(&path)
            .key(&listing.key)
            .unmodified_since(listing.server.library_version(scope.id()))
            .json(&json!([
                {"key": parent, "itemType": "book", "title": "First"},
                {"key": "LINKAA22", "itemType": "attachment", "parentItem": parent_field,
                 "linkMode": "linked_url", "url": "https://example.test/"},
                {"key": parent, "title": "Last"},
            ]))
            .send()
            .await;
        assert_eq!(response.status, StatusCode::OK);
        let report = response.json();
        assert_eq!(report["failed"], json!({}), "{report}");
        assert_eq!(report["successful"]["0"]["data"]["title"], "First");
        assert_eq!(report["successful"]["0"]["meta"]["numChildren"], 0);
        assert_eq!(report["successful"]["2"]["data"]["title"], "Last");
        assert_eq!(report["successful"]["2"]["meta"]["numChildren"], 1);
    }
}

#[tokio::test]
async fn bulk_collection_counts_reflect_each_write() {
    let scope = Scope::Personal;
    let listing = seeded(scope).await;
    let path = scope.library().path("/collections");
    let batch = json!([
        {"key": "CQLL2222", "name": "First"},
        {"key": "EXTRA222", "name": "New child", "parentCollection": "CQLL2222"},
        {"key": "CQLL2222", "name": "Last"}
    ]);
    let response = bulk_request(&listing, Method::POST, &path, Some(&batch), Some("18")).await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    let report = response.json();
    assert_eq!(report["failed"], json!({}), "{report}");
    let written = &report["successful"];
    assert_eq!(
        written["0"]["meta"],
        json!({"numCollections": 1, "numItems": 3})
    );
    assert_eq!(written["1"]["links"]["up"], written["0"]["links"]["self"]);
    assert_eq!(
        written["2"]["meta"],
        json!({"numCollections": 2, "numItems": 3})
    );
}

#[tokio::test]
async fn personal_and_private_group_bulk_trash_matches_fixtures() {
    assert_bulk_trash_fixture("items.bulk.trash", 0).await;
}

#[tokio::test]
async fn personal_and_private_group_bulk_restore_matches_fixtures() {
    assert_bulk_trash_fixture("items.bulk.restore", 1).await;
}

async fn assert_bulk_trash_fixture(suffix: &str, initially_deleted: u8) {
    for scope in Scope::BOTH {
        let listing = listing_server().await;
        let server = &listing.server;
        let fixture = scope.fixtures().get(suffix);
        insert_object(
            server,
            scope.id(),
            "item",
            &json!({"key": "BQQK2222", "version": 17, "itemType": "book",
                "title": "Private research", "date": "1843", "deleted": initially_deleted,
                "creators": [{"creatorType": "author", "firstName": "Ada", "lastName": "Lovelace"}],
                "tags": [{"tag": "systems", "type": 0}], "collections": ["CQLL2222"],
                "dateAdded": "2024-01-01T00:00:00Z", "dateModified": "2024-01-01T00:00:00Z"}),
        );
        insert_object(
            server,
            scope.id(),
            "item",
            &json!({"key": "LINK2222", "version": 17, "itemType": "attachment",
                "parentItem": "BQQK2222", "linkMode": "linked_url"}),
        );
        server.sql(&format!(
            "update library set version = 17 where id = {}",
            scope.id()
        ));
        let report = replay_bulk_post(&listing, &fixture).await;
        let state = object_state(server, scope.id(), "item", "BQQK2222");
        assert_eq!(state["library"], fixture.response_version());
        assert_eq!(state["version"], fixture.response_version());
        assert_eq!(state["data"], report["successful"]["0"]["data"]);
    }
}

fn assert_fixture_headers(response: &Response, fixture: &Fixture) {
    for (name, value) in &fixture.response.headers {
        assert_eq!(
            response.single(name),
            Ok(value.as_str()),
            "{} {name}",
            fixture.contract
        );
    }
    for name in ["Content-Type", "Last-Modified-Version"] {
        if fixture.header(name).is_err() {
            assert_eq!(
                response.single(name),
                Err(HeaderError::Missing),
                "{} {name}",
                fixture.contract
            );
        }
    }
}

async fn bulk_request(
    listing: &Listing,
    method: Method,
    path: &str,
    body: Option<&Value>,
    guard: Option<&str>,
) -> Response {
    let mut request = listing.server.api().request(method, path).key(&listing.key);
    if let Some(guard) = guard {
        request = request.header("If-Unmodified-Since-Version", guard);
    }
    if let Some(body) = body {
        request = request.json(body);
    }
    request.send().await
}

#[tokio::test]
async fn personal_and_private_group_bulk_deletes_match_fixtures_without_library_version() {
    for scope in Scope::BOTH {
        for (suffix, kind, parameter, seed) in [
            (
                "collections.bulk.delete",
                "collection",
                "collectionKey",
                json!({}),
            ),
            ("searches.bulk.delete", "search", "searchKey", json!({})),
            (
                "items.bulk.delete",
                "item",
                "itemKey",
                json!({"itemType": "book"}),
            ),
        ] {
            let listing = listing_server().await;
            let server = &listing.server;
            let fixture = scope.fixtures().get(suffix);
            let contract = &fixture.contract;
            let key = fixture
                .request
                .query
                .iter()
                .find(|(name, _)| name == parameter)
                .map(|(_, key)| key.clone())
                .unwrap_or_else(|| panic!("{contract} has no {parameter}"));
            let version = fixture.response_version();
            let previous = version - 1;
            let mut seed = seed;
            seed["key"] = json!(key);
            seed["version"] = json!(previous);
            insert_object(server, scope.id(), kind, &seed);
            server.sql(&format!(
                "update library set version = {previous} where id = {}",
                scope.id()
            ));

            let response = send_fixture(server, &fixture, &listing.key).await;
            assert_eq!(
                response.status, fixture.response.status,
                "{contract}: {response:?}"
            );
            assert!(response.body.is_empty(), "{contract}: {response:?}");
            assert_fixture_headers(&response, &fixture);
            let deleted = json!({
                "library": version, "version": null, "data": null, "deleted": version,
            });
            assert_eq!(
                object_state(server, scope.id(), kind, &key),
                deleted,
                "{contract}"
            );

            let path = format!("{}?{parameter}={key}", fixture.request.path);
            let stale = previous.to_string();
            let stale = bulk_request(&listing, Method::DELETE, &path, None, Some(&stale)).await;
            assert_eq!(
                stale.status,
                StatusCode::PRECONDITION_FAILED,
                "{contract}: {stale:?}"
            );
            assert_eq!(
                stale.version(),
                Ok(LibraryVersion::new(version)),
                "{contract}"
            );
            let invalid =
                bulk_request(&listing, Method::DELETE, &path, None, Some("invalid")).await;
            assert_eq!(
                invalid.status,
                StatusCode::BAD_REQUEST,
                "{contract}: {invalid:?}"
            );
            assert_eq!(
                object_state(server, scope.id(), kind, &key),
                deleted,
                "{contract} refused deletes changed the library"
            );
        }
    }
}

#[tokio::test]
async fn personal_and_private_group_denied_writes_match_fixtures() {
    for scope in Scope::BOTH {
        let listing = listing_server().await;
        let server = &listing.server;
        let fixture = scope.fixtures().get("failure.denied-write");
        let version = unmodified_since(&fixture);
        seed_listing_through(server, scope.id(), Some(version));
        let permissions = match scope {
            Scope::Personal => "api_key_user_permissions",
            Scope::PrivateGroup => "api_key_group_permissions",
        };
        server.sql(&format!(
            "update {permissions} set write = false where api_key_id = {LISTING_KEY_ID}"
        ));

        let key = fixture.request.body[0]["key"].as_str().expect("item key");
        let path = format!("{}/{key}", fixture.request.path);
        let api = server.api();
        let before = api.get(&path).key(&listing.key).send().await;
        assert_eq!(before.status, StatusCode::OK);
        let response = send_fixture(server, &fixture, &listing.key).await;
        assert_eq!(
            response.status, fixture.response.status,
            "{}",
            fixture.contract
        );
        assert_fixture_headers(&response, &fixture);
        assert_eq!(
            std::str::from_utf8(&response.body).expect("response text"),
            fixture.response.body.as_str().expect("fixture error text"),
            "{}",
            fixture.contract
        );
        assert_eq!(
            server.library_version(scope.id()),
            LibraryVersion::new(version)
        );
        let after = api.get(&path).key(&listing.key).send().await;
        assert_eq!(after.status, StatusCode::OK);
        assert_eq!(after.json(), before.json());
    }
}

fn expected_write_report(
    server: &Server,
    fixture: &Fixture,
    actual: &Value,
    window: &RangeInclusive<u64>,
) -> Value {
    let mut expected = localized_body(fixture, &server.public_url());
    let mut timestamp = None;
    for (index, object) in expected["successful"]
        .as_object_mut()
        .expect("successful map")
    {
        let submitted = &fixture.request.body[index.parse::<usize>().unwrap()];
        for field in ["dateAdded", "dateModified"] {
            if object["data"][field] == FIXTURE_WRITE_TIME && submitted.get(field).is_none() {
                let time = timestamp.get_or_insert_with(|| {
                    let value = &actual["successful"][index]["data"][field];
                    assert_request_timestamp(server, value, window);
                    value.clone()
                });
                object["data"][field] = time.clone();
            }
        }
    }
    expected
}

async fn replay_bulk_post(listing: &Listing, fixture: &Fixture) -> Value {
    let server = &listing.server;
    let contract = &fixture.contract;
    let start = unix_seconds();
    let response = send_fixture(server, fixture, &listing.key).await;
    let window = start..=unix_seconds();
    assert_eq!(
        response.status, fixture.response.status,
        "{contract}: {response:?}"
    );
    assert_fixture_headers(&response, fixture);
    let report = response.json();
    let expected = expected_write_report(server, fixture, &report, &window);
    assert_eq!(report, expected, "{contract}");
    for object in expected["successful"]
        .as_object()
        .expect("successful map")
        .values()
    {
        let key = object["key"].as_str().expect("written key");
        let path = format!("{}/{key}", fixture.request.path);
        let read = server.api().get(&path).key(&listing.key).send().await;
        assert_eq!(read.status, StatusCode::OK, "{contract} {path}: {read:?}");
        assert_eq!(
            read.version(),
            Ok(LibraryVersion::new(
                object["version"].as_i64().expect("written version")
            ))
        );
        assert_eq!(&read.json(), object, "{contract} {path}");
    }
    report
}

#[tokio::test]
async fn personal_and_private_group_item_bulk_posts_match_fixtures() {
    for scope in Scope::BOTH {
        let fixtures = scope.fixtures();
        for suffix in [
            "items.bulk.post",
            "items.bulk.create-no-condition",
            "items.bulk.update-object-version",
            "items.bulk.update-library-version",
            "items.bulk.note",
            "items.bulk.annotation",
        ] {
            let fixture = fixtures.get(suffix);
            let listing = listing_server().await;
            seed_listing_through(&listing.server, scope.id(), Some(17));
            if suffix == "items.bulk.annotation" {
                insert_object(
                    &listing.server,
                    scope.id(),
                    "item",
                    &json!({
                        "key": "PDF22222", "version": 17, "itemType": "attachment",
                        "linkMode": "imported_file", "contentType": "application/pdf", "filename": "paper.pdf"
                    }),
                );
            }
            replay_bulk_post(&listing, &fixture).await;
        }
    }
}

#[tokio::test]
async fn personal_and_private_group_bulk_posts_match_fixtures_without_library_version() {
    for scope in Scope::BOTH {
        for (suffix, kind) in [
            ("collections.bulk.post", "collection"),
            ("searches.bulk.post", "search"),
        ] {
            let listing = listing_server().await;
            let server = &listing.server;
            let fixture = scope.fixtures().get(suffix);
            let contract = &fixture.contract;
            let entry = &fixture.request.body[0];
            let key = entry["key"].as_str().expect("fixture entry key");
            let seeded = entry["version"].as_i64().expect("fixture entry version");
            insert_object(
                server,
                scope.id(),
                kind,
                &json!({"key": key, "version": seeded, "name": "Original"}),
            );
            server.sql(&format!(
                "update library set version = {seeded} where id = {}",
                scope.id()
            ));

            replay_bulk_post(&listing, &fixture).await;
            let version = fixture.response_version();
            let state = object_state(server, scope.id(), kind, key);
            assert_eq!(state["library"], version, "{contract}");
            assert_eq!(state["version"], version, "{contract}");
            assert_eq!(
                state["data"], fixture.response.body["successful"]["0"]["data"],
                "{contract}"
            );

            let path = &fixture.request.path;
            for (entry, code) in [
                (json!({"key": key, "name": "Unversioned"}), 428),
                (json!({"key": key, "version": seeded, "name": "Stale"}), 412),
            ] {
                let response =
                    bulk_request(&listing, Method::POST, path, Some(&json!([entry])), None).await;
                assert_eq!(
                    response.status,
                    StatusCode::OK,
                    "{contract} {entry}: {response:?}"
                );
                assert_eq!(response.version(), Ok(LibraryVersion::new(version)));
                let report = response.json();
                assert_eq!(report["successful"], json!({}), "{contract} {entry}");
                assert_eq!(
                    report["failed"]["0"]["code"], code,
                    "{contract} {entry}: {report}"
                );
            }
            let late = json!([{"key": key, "version": version, "name": "Late"}]);
            let refused = bulk_request(
                &listing,
                Method::POST,
                path,
                Some(&late),
                Some(&seeded.to_string()),
            )
            .await;
            assert_eq!(
                refused.status,
                StatusCode::PRECONDITION_FAILED,
                "{contract}: {refused:?}"
            );
            assert_eq!(refused.version(), Ok(LibraryVersion::new(version)));
            assert_eq!(
                object_state(server, scope.id(), kind, key),
                state,
                "{contract} refused writes changed the object"
            );
        }
    }
}

#[tokio::test]
async fn personal_and_private_group_item_patch_success_matches_fixtures() {
    for scope in Scope::BOTH {
        let listing = listing_server().await;
        let fixture = scope.fixtures().get("item.patch");
        let body = &fixture.request.body;
        let version = body["version"].as_i64().expect("patch body version");
        let seed = json!({
            "key": body["key"],
            "version": version,
            "itemType": "book",
            "title": "Original research",
            "date": "2024",
            "dateAdded": "2024-01-01T00:00:00Z",
            "dateModified": "2024-01-02T00:00:00Z",
            "collections": [], "tags": [], "relations": {},
        });
        let expected = replay_object_write(
            &listing,
            scope,
            &fixture,
            ObjectWrite {
                kind: "item",
                seed,
                collections: vec![],
                library_version: version,
            },
        )
        .await;
        let read = listing
            .server
            .api()
            .get(&fixture.request.path)
            .key(&listing.key)
            .send()
            .await;
        assert_eq!(read.status, StatusCode::OK, "{scope:?}: {read:?}");
        assert_eq!(
            read.single("Last-Modified-Version"),
            fixture.header("Last-Modified-Version"),
            "{scope:?}"
        );
        assert_eq!(read.json()["data"], expected["data"], "{scope:?}");
    }
}

#[tokio::test]
async fn personal_and_private_group_item_put_and_delete_success_match_fixtures() {
    for scope in Scope::BOTH {
        let fixtures = scope.fixtures();
        for suffix in ["item.put", "item.delete"] {
            let listing = listing_server().await;
            let fixture = fixtures.get(suffix);
            let version = unmodified_since(&fixture);
            let seed = json!({
                "key": fixture.path_key(),
                "version": version,
                "itemType": "book",
                "title": "Original research",
                "abstractNote": "Removed by replacement",
            });
            replay_object_write(
                &listing,
                scope,
                &fixture,
                ObjectWrite {
                    kind: "item",
                    seed,
                    collections: vec![
                        json!({"key": "CQLL2222", "version": version, "name": "Research"}),
                    ],
                    library_version: version,
                },
            )
            .await;
        }
    }
}

async fn replay_named_object_writes(kind: &'static str, original: Value) {
    for scope in Scope::BOTH {
        let fixtures = scope.fixtures();
        for operation in ["put", "patch", "delete"] {
            let listing = listing_server().await;
            let fixture = fixtures.get(&format!("{kind}.{operation}"));
            let seed = merged(
                &json!({
                    "key": fixture.path_key(),
                    "version": unmodified_since(&fixture),
                    "name": "Original research",
                }),
                &original,
            );
            replay_object_write(
                &listing,
                scope,
                &fixture,
                ObjectWrite {
                    kind,
                    seed,
                    collections: vec![],
                    library_version: 18,
                },
            )
            .await;
        }
    }
}

#[tokio::test]
async fn personal_and_private_group_collection_put_patch_and_delete_success_match_fixtures() {
    replay_named_object_writes(
        "collection",
        json!({
            "parentCollection": false,
            "relations": {"dc:relation": "https://example.org/collection"},
            "dateModified": "2025-01-01T00:00:00Z",
        }),
    )
    .await;
}

#[tokio::test]
async fn personal_and_private_group_search_put_patch_and_delete_success_match_fixtures() {
    replay_named_object_writes(
        "search",
        json!({
            "conditions": [{"condition": "tag", "operator": "is", "value": "research"}],
        }),
    )
    .await;
}
