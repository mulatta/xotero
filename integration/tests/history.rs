use std::collections::BTreeMap;

use reqwest::{Method, StatusCode, Url};
use serde_json::{json, Map, Value};

use crate::support::api::{Api, HeaderError, Request, Response};
use crate::support::fixtures::{Fixture, Fixtures};
use crate::support::ids::{ApiToken, Library, LibraryId, LibraryVersion, ObjectKey};
use crate::support::seed::{digest, GROUP, GROUP_LIBRARY};
use crate::support::server::{Keys, Server, ServerConfig, OWNER, OWNER_LIBRARY};
use crate::support::services::Services;

const LISTING_SEED: &str = include_str!("../../contracts/data/listing-seed.json");
const PERSONAL_FIXTURES: &str = include_str!("../../contracts/data/personal.json");
const GROUP_FIXTURES: &str = include_str!("../../contracts/data/private-group.json");
const FIXTURE_ORIGIN: &str = "https://library.example.test";
const LISTING_KEY_ID: i64 = 7101;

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

struct Listing {
    server: Server<'static>,
    key: ApiToken,
}

async fn listing_server() -> Listing {
    let server = Server::start(Services::shared().await, ServerConfig { keys: Keys::None })
        .await
        .expect("server starts");
    let key = ApiToken::new("listing-fixture-key");
    let start = seed_start();
    server.sql(&format!(
        "update users set username = 'alice', display_name = 'Alice' where id = {OWNER};
         update library set version = {start} where id = {OWNER_LIBRARY};
         insert into library (id, version, kind) values ({GROUP_LIBRARY}, {start}, 'group');
         insert into groups (id, library_id, owner_user_id, name)
         values ({GROUP}, {GROUP_LIBRARY}, {OWNER}, 'Research group');
         insert into group_memberships (group_id, user_id, role) values ({GROUP}, {OWNER}, 'owner');
         insert into api_keys (id, user_id, name, token_hash)
         values ({LISTING_KEY_ID}, {OWNER}, 'listing fixture', decode('{hash}', 'hex'));
         insert into api_key_user_permissions (api_key_id, library, notes, write, files)
         values ({LISTING_KEY_ID}, true, true, true, true);
         insert into api_key_group_permissions (api_key_id, user_id, group_id, library, write)
         values ({LISTING_KEY_ID}, {OWNER}, {GROUP}, true, true)",
        hash = digest(&key),
    ));
    Listing { server, key }
}

fn listing_seed() -> Value {
    serde_json::from_str(LISTING_SEED).expect("listing-seed.json parses")
}

fn seed_start() -> LibraryVersion {
    LibraryVersion::new(
        listing_seed()["library_version_start"]
            .as_i64()
            .expect("library_version_start is an integer"),
    )
}

fn seed_historical_listing(server: &Server, library: LibraryId) {
    let seed = listing_seed();
    let mut version = seed_start().get();
    let mut records: BTreeMap<(&str, String), Map<String, Value>> = BTreeMap::new();
    for write in seed["writes"].as_array().expect("seed writes") {
        version += 1;
        let kind = match write["path_suffix"].as_str() {
            Some("/collections") => "collection",
            Some("/searches") => "search",
            Some("/items") => "item",
            other => panic!("seed write path {other:?}"),
        };
        for fields in write["body"].as_array().expect("seed write body") {
            let fields = fields.as_object().expect("seed object");
            let key = fields["key"].as_str().expect("seed object key").to_owned();
            let data = records.entry((kind, key)).or_default();
            data.extend(fields.clone());
            data.insert("version".to_owned(), version.into());
        }
    }
    let snapshot = Value::Array(
        records
            .into_iter()
            .map(|((kind, key), data)| {
                json!({"kind": kind, "key": key, "version": data["version"], "data": data})
            })
            .collect(),
    );
    server.sql(&format!(
        "insert into object (library_id, kind, key, version, data)
         select {library}, kind, key, version, data
         from jsonb_to_recordset('{snapshot}')
           as record(kind text, key text, version bigint, data jsonb);
         update library set version = {version} where id = {library}",
        snapshot = snapshot.to_string().replace('\'', "''"),
    ));
}

fn get(api: &Api, url: &Url, fixture: &Fixture, key: &ApiToken) -> Request {
    fixture.request.headers.iter().fold(
        api.url(Method::GET, url.as_str()),
        |request, (name, value)| {
            if name.eq_ignore_ascii_case("Zotero-API-Key") {
                request.key(key)
            } else {
                request.header(name, value)
            }
        },
    )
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

async fn replay(listing: &Listing, fixture: &Fixture) {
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

    let response = get(&api, &url(&request.query), fixture, &listing.key)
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
    for name in ["Link", "Total-Results"] {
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
    let body: Value = serde_json::from_str(&localize(&fixture.response.body.to_string()))
        .expect("localized fixture body parses");
    match body {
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
    let mut page = Some(url(&query));
    let mut seen = Vec::new();
    while let Some(next) = page {
        let response = get(&api, &next, fixture, &listing.key).send().await;
        assert_eq!(
            response.status,
            StatusCode::OK,
            "{contract} {next}: {response:?}"
        );
        seen.extend(listed_keys(format, &response));
        page = next_link(response.header("Link").unwrap_or_default()).map(|next| {
            Url::parse(&next).unwrap_or_else(|error| panic!("{contract} next {next}: {error}"))
        });
    }
    assert_eq!(&seen, sequence, "{contract}");
}

async fn replay_listings(library: Library, id: LibraryId, scope: &'static str, text: &str) {
    let listing = listing_server().await;
    seed_historical_listing(&listing.server, id);
    let fixtures = Fixtures::new(scope, text);
    for suffix in LISTINGS {
        let fixture = fixtures.get(suffix);
        assert!(
            fixture.request.path.starts_with(&library.path("/")),
            "{} requests {}",
            fixture.contract,
            fixture.request.path
        );
        replay(&listing, &fixture).await;
    }
}

#[tokio::test]
async fn personal_listings_match_the_22a_fixtures() {
    replay_listings(
        Library::User(OWNER),
        OWNER_LIBRARY,
        "personal",
        PERSONAL_FIXTURES,
    )
    .await;
}

#[tokio::test]
async fn private_group_listings_match_the_22a_fixtures() {
    replay_listings(
        Library::Group(GROUP),
        GROUP_LIBRARY,
        "private-group",
        GROUP_FIXTURES,
    )
    .await;
}
