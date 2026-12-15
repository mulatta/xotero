use std::collections::BTreeMap;

use reqwest::{Method, StatusCode, Url};
use serde_json::{json, Value};

use crate::support::api::{HeaderError, Response};
use crate::support::fixtures::{bob, listing_server, with_recovery_key, BobKey, Listing, Scope};
use crate::support::ids::{ApiToken, Library, LibraryVersion};
use crate::support::seed::{digest, BOB};
use crate::support::server::{Server, OWNER, OWNER_LIBRARY};
use crate::support::write_report::{Outcome, WriteReport};

const PERSONAL: Library = Library::User(OWNER);
const SHARED: &str = "r2 shared";
const ENCODED: &str = "r2 café +/*?#";
const TAGGED_COLLECTION: &str = "R2CLL222";
const EMPTY_COLLECTION: &str = "R2EMPTY2";
const SELECTED: &str = "SELCCC22,SELBBB22,SELAAA22,SELAAA22,SELDDD22,ABSENT22";

type Query<'a> = &'a [(&'a str, &'a str)];

#[derive(Clone, Copy, Debug)]
enum Format {
    Json,
    Keys,
    Versions,
}

impl Format {
    const ALL: [Format; 3] = [Format::Json, Format::Keys, Format::Versions];

    fn param(self) -> &'static str {
        match self {
            Format::Json => "json",
            Format::Keys => "keys",
            Format::Versions => "versions",
        }
    }

    fn content_type(self) -> &'static str {
        match self {
            Format::Keys => "text/plain",
            Format::Json | Format::Versions => "application/json",
        }
    }
}

fn listed(format: Format, response: &Response) -> Vec<String> {
    match format {
        Format::Keys => {
            let text = std::str::from_utf8(&response.body).expect("key list is UTF-8");
            let lines = text
                .strip_suffix('\n')
                .unwrap_or_else(|| panic!("key list without a final newline: {response:?}"));
            if lines.is_empty() {
                vec![]
            } else {
                lines.split('\n').map(str::to_owned).collect()
            }
        }
        Format::Json => match response.json() {
            Value::Array(entries) => entries
                .iter()
                .map(|entry| entry["key"].as_str().expect("listed key").to_owned())
                .collect(),
            other => panic!("JSON listing is not a list: {other}"),
        },
        Format::Versions => match response.json() {
            Value::Object(versions) => versions.keys().cloned().collect(),
            other => panic!("version listing is not an object: {other}"),
        },
    }
}

fn total(response: &Response) -> usize {
    response
        .single("Total-Results")
        .unwrap_or_else(|error| panic!("Total-Results {error:?}: {response:?}"))
        .parse()
        .expect("Total-Results is a count")
}

fn link(response: &Response, rel: &str) -> Option<String> {
    let header = match response.single("Link") {
        Ok(header) => header,
        Err(HeaderError::Missing) => return None,
        Err(error) => panic!("Link {error:?}: {response:?}"),
    };
    let suffix = format!(r#">; rel="{rel}""#);
    let found: Vec<&str> = header
        .split(", <")
        .filter_map(|part| part.trim_start_matches('<').strip_suffix(suffix.as_str()))
        .collect();
    match found[..] {
        [] => None,
        [url] => Some(url.to_owned()),
        _ => panic!("two {rel} links: {header}"),
    }
}

fn query_values(url: &str, name: &str) -> Vec<String> {
    Url::parse(url)
        .unwrap_or_else(|error| panic!("{url}: {error}"))
        .query_pairs()
        .filter(|(param, _)| param == name)
        .map(|(_, value)| value.into_owned())
        .collect()
}

fn url(server: &Server, path: &str, params: &[(&str, &str)]) -> String {
    let mut url = Url::parse(&format!("{}{path}", server.public_url()))
        .unwrap_or_else(|error| panic!("{path}: {error}"));
    if !params.is_empty() {
        url.query_pairs_mut().extend_pairs(params);
    }
    url.into()
}

async fn fetch(server: &Server<'_>, url: &str, key: &ApiToken) -> Response {
    server
        .api()
        .url(Method::GET, url)
        .header("Zotero-API-Version", "3")
        .key(key)
        .send()
        .await
}

async fn ok(server: &Server<'_>, url: &str, key: &ApiToken) -> Response {
    let response = fetch(server, url, key).await;
    assert_eq!(response.status, StatusCode::OK, "{url}: {response:?}");
    response
}

async fn status(
    server: &Server<'_>,
    path: &str,
    params: &[(&str, &str)],
    key: &ApiToken,
) -> StatusCode {
    fetch(server, &url(server, path, params), key).await.status
}

async fn write(
    server: &Server<'_>,
    key: &ApiToken,
    scope: Scope,
    endpoint: &str,
    rows: &Value,
    guard: Option<LibraryVersion>,
) -> LibraryVersion {
    let request = server.api().post(&scope.library().path(endpoint)).key(key);
    let response = match guard {
        Some(version) => request.unmodified_since(version),
        None => request,
    }
    .json(rows)
    .send()
    .await;
    assert_eq!(response.status, StatusCode::OK, "{endpoint}: {response:?}");
    let report = WriteReport::parse(rows, &response)
        .unwrap_or_else(|error| panic!("{endpoint}: {error}: {response:?}"));
    for outcome in &report.outcomes {
        assert!(matches!(outcome, Outcome::Changed { .. }), "{report:?}");
    }
    assert_eq!(
        report.version,
        server.library_version(scope.id()),
        "{report:?}"
    );
    report.version
}

async fn guarded_write(
    server: &Server<'_>,
    key: &ApiToken,
    scope: Scope,
    endpoint: &str,
    rows: &Value,
) -> LibraryVersion {
    let before = server.library_version(scope.id());
    write(server, key, scope, endpoint, rows, Some(before)).await
}

fn no_notes_reader(server: &Server) -> ApiToken {
    let token = ApiToken::new("selected-items-no-notes");
    server.sql(&format!(
        "insert into api_keys (id, user_id, name, token_hash)
         values (7102, {OWNER}, 'selected items no notes', decode('{hash}', 'hex'));
         insert into api_key_user_permissions (api_key_id, library, notes, write, files)
         values (7102, true, false, false, false)",
        hash = digest(&token),
    ));
    token
}

struct Outsiders {
    listing: Listing,
    configured: ApiToken,
    database: ApiToken,
}

async fn with_outsiders() -> Outsiders {
    let listing = listing_server().await;
    let database = ApiToken::new("outsider-key");
    bob(
        &listing.server,
        &[BobKey {
            id: 7202,
            token: &database,
            notes: true,
            files: true,
        }],
    );
    let configured = ApiToken::new("testtoken");
    let listing = with_recovery_key(listing, BOB, &configured).await;
    Outsiders {
        listing,
        configured,
        database,
    }
}

fn owner_id(scope: Scope) -> String {
    match scope.library() {
        Library::User(user) => user.to_string(),
        Library::Group(group) => group.to_string(),
    }
}

#[tokio::test]
async fn selected_collection_and_search_queries_preserve_the_key_order() {
    let listing = listing_server().await;
    let server = &listing.server;
    let key = &listing.key;
    for (scope, collections, searches) in [
        (
            Scope::Personal,
            ["SRTCLL22", "SRTCLL23", "SRTCLL24"],
            ["SRTSRC22", "SRTSRC23", "SRTSRC24"],
        ),
        (
            Scope::PrivateGroup,
            ["SRTCLL32", "SRTCLL33", "SRTCLL34"],
            ["SRTSRC32", "SRTSRC33", "SRTSRC34"],
        ),
    ] {
        for (param, order, resource, keys) in [
            (
                "collectionKey",
                "collectionKeyList",
                "/collections",
                collections,
            ),
            ("searchKey", "searchKeyList", "/searches", searches),
        ] {
            let path = scope.library().path(resource);
            let rows: Vec<Value> = keys
                .iter()
                .enumerate()
                .map(|(index, object)| {
                    let mut row =
                        json!({"key": object, "name": format!("Ordered {index}"), "version": 0});
                    if param == "searchKey" {
                        row["conditions"] =
                            json!([{"condition": "tag", "operator": "is", "value": "x"}]);
                    }
                    row
                })
                .collect();
            write(server, key, scope, resource, &Value::Array(rows), None).await;

            let selected = format!(
                "{last},ABSENT22,{first},{last}",
                first = keys[0],
                last = keys[2]
            );
            let first = url(
                server,
                &path,
                &[
                    (param, &selected),
                    (param, keys[1]),
                    ("sort", order),
                    ("limit", "1"),
                ],
            );
            let response = ok(server, &first, key).await;
            assert_eq!(total(&response), 2, "{first}");
            assert_eq!(listed(Format::Json, &response), [keys[2]], "{first}");
            let next = link(&response, "next").unwrap_or_else(|| panic!("{first}: {response:?}"));
            assert_eq!(query_values(&next, param), [selected.as_str()], "{next}");
            let response = ok(server, &next, key).await;
            assert_eq!(total(&response), 2, "{next}");
            assert_eq!(listed(Format::Json, &response), [keys[0]], "{next}");
            assert_eq!(link(&response, "next"), None, "{next}");

            let descending = url(
                server,
                &path,
                &[
                    (param, &selected),
                    ("order", order),
                    ("sort", "desc"),
                    ("format", "keys"),
                ],
            );
            let response = ok(server, &descending, key).await;
            assert_eq!(
                listed(Format::Keys, &response),
                [keys[0], keys[2]],
                "{descending}"
            );
            assert_eq!(total(&response), 2, "{descending}");
            assert_eq!(
                status(server, &path, &[("sort", order)], key).await,
                StatusCode::BAD_REQUEST,
                "{path}?sort={order}"
            );
        }
    }
}

#[tokio::test]
async fn selected_item_key_order_survives_the_fixed_page_boundary() {
    let listing = listing_server().await;
    let server = &listing.server;
    let key = &listing.key;
    let keys: Vec<_> = (0..101)
        .rev()
        .map(|index| {
            let first = char::from(b'A' + index / 11);
            let last = char::from(b'A' + index % 11);
            format!("PAGEAA{first}{last}")
        })
        .collect();
    let rows: Vec<_> = keys
        .iter()
        .map(|item| json!({"key": item, "itemType": "book"}))
        .collect();
    let selected = keys.join(",");
    for scope in Scope::BOTH {
        for batch in rows.chunks(50) {
            guarded_write(server, key, scope, "/items", &json!(batch)).await;
        }
        let version = server.library_version(scope.id());
        let first = url(
            server,
            &scope.library().path("/items"),
            &[
                ("itemKey", &selected),
                ("sort", "itemKeyList"),
                ("limit", "1"),
            ],
        );
        let response = ok(server, &first, key).await;
        assert_eq!(response.version(), Ok(version), "{first}");
        assert_eq!(total(&response), keys.len(), "{first}");
        assert_eq!(listed(Format::Json, &response), keys[..100], "{first}");
        let next = link(&response, "next").expect("second selected-item page");
        assert_eq!(query_values(&next, "itemKey"), [selected.as_str()]);
        let response = ok(server, &next, key).await;
        assert_eq!(response.version(), Ok(version), "{next}");
        assert_eq!(total(&response), keys.len(), "{next}");
        assert_eq!(listed(Format::Json, &response), keys[100..], "{next}");
        assert_eq!(link(&response, "next"), None, "{next}");
    }
}

fn selection_rows(scope: Scope) -> Value {
    let title = match scope {
        Scope::Personal => "Alpha",
        Scope::PrivateGroup => "Alpha group",
    };
    json!([
        {"key": "SELAAA22", "itemType": "book", "title": title, "date": "1843",
         "tags": [{"tag": "selected"}, {"tag": "-literal"}],
         "creators": [{"creatorType": "author", "firstName": "", "lastName": "Able"}]},
        {"key": "SELBBB22", "itemType": "book", "title": "Beta", "date": "1842",
         "tags": [{"tag": "selected"}],
         "creators": [{"creatorType": "author", "firstName": "", "lastName": "Baker"}]},
        {"key": "SELCCC22", "itemType": "book", "title": "Beta", "date": "1842",
         "tags": [{"tag": "selected"}, {"tag": "excluded"}]},
        {"key": "SELDDD22", "itemType": "book", "title": "Deleted", "deleted": true,
         "tags": [{"tag": "selected"}]},
        {"key": "SELNTE22", "itemType": "note", "parentItem": "SELAAA22", "note": "Selected note"},
        {"key": "SELPDF22", "itemType": "attachment", "linkMode": "imported_file",
         "contentType": "application/pdf"},
        {"key": "SELHIL22", "itemType": "annotation", "annotationType": "highlight",
         "parentItem": "SELPDF22"},
    ])
}

struct Selection<'a> {
    server: &'a Server<'a>,
    key: &'a ApiToken,
    version: LibraryVersion,
}

impl Selection<'_> {
    async fn expect(
        &self,
        path: &str,
        format: Format,
        expected: &[&str],
        params: &[(&str, &str)],
    ) -> Response {
        let mut all = vec![("format", format.param())];
        all.extend_from_slice(params);
        let url = url(self.server, path, &all);
        let response = ok(self.server, &url, self.key).await;
        assert_eq!(response.version(), Ok(self.version), "{url}");
        assert_eq!(
            response.single("Content-Type"),
            Ok(format.content_type()),
            "{url}"
        );
        assert_eq!(total(&response), expected.len(), "{url}");
        assert_eq!(listed(format, &response), expected, "{url}");
        response
    }
}

async fn replay_order(listing: &Listing, scope: Scope, name: &str) {
    let fixtures = scope.fixtures();
    for direction in ["asc", "desc"] {
        let fixture = fixtures.get(&format!("items.order-{name}-{direction}"));
        crate::history::replay(listing, &fixture).await;
    }
}

#[tokio::test]
async fn equal_dates_follow_write_versions_across_pages() {
    let listing = listing_server().await;
    let server = &listing.server;
    let key = &listing.key;
    for scope in Scope::BOTH {
        let earlier = guarded_write(
            server,
            key,
            scope,
            "/items",
            &json!([{
                "key": "TIEZZZ22", "itemType": "book", "date": "1842",
                "tags": [{"tag": "date-tie"}]
            }]),
        )
        .await;
        let later = guarded_write(
            server,
            key,
            scope,
            "/items",
            &json!([{
                "key": "TIEAAA22", "itemType": "book", "date": "1842",
                "tags": [{"tag": "date-tie"}]
            }]),
        )
        .await;
        assert_ne!(earlier, later);
        let first = url(
            server,
            &scope.library().path("/items"),
            &[
                ("tag", "date-tie"),
                ("format", "keys"),
                ("sort", "date"),
                ("direction", "asc"),
                ("limit", "1"),
            ],
        );
        let response = ok(server, &first, key).await;
        assert_eq!(listed(Format::Keys, &response), ["TIEZZZ22"]);
        let next = link(&response, "next").expect("second equal-date page");
        let response = ok(server, &next, key).await;
        assert_eq!(listed(Format::Keys, &response), ["TIEAAA22"]);
        assert_eq!(response.version(), Ok(later));
        assert_eq!(total(&response), 2);
        assert_eq!(link(&response, "next"), None);
        replay_order(&listing, scope, "equal-dates").await;
    }
}
#[tokio::test]
async fn standalone_note_titles_sort_with_book_titles() {
    let listing = listing_server().await;
    let server = &listing.server;
    let key = &listing.key;
    let rows = json!([
        {"key": "SRTZEB22", "itemType": "note", "note": "<p>Zebra</p>",
         "tags": [{"tag": "standalone-title-sort"}]},
        {"key": "SRTALP22", "itemType": "book", "title": "Alpha",
         "tags": [{"tag": "standalone-title-sort"}]},
        {"key": "SRTBET22", "itemType": "note", "note": "<p>Beta</p><p>Aardvark</p>",
         "tags": [{"tag": "standalone-title-sort"}]},
        {"key": "SRTBBK22", "itemType": "book", "title": "Beta",
         "tags": [{"tag": "standalone-title-sort"}]},
        {"key": "SRTGAM22", "itemType": "note", "note": "<p>&#71;amma</p>",
         "tags": [{"tag": "standalone-title-sort"}]},
        {"key": "SRTMEG22", "itemType": "note", "note": "<p>&#x4F;mega</p>",
         "tags": [{"tag": "standalone-title-sort"}]},
        {"key": "SRTQTE22", "itemType": "note", "note": "<p>&#39;Zulu</p>"}
    ]);
    for scope in Scope::BOTH {
        let version = guarded_write(server, key, scope, "/items", &rows).await;
        let selection = Selection {
            server,
            key,
            version,
        };
        let path = scope.library().path("/items/top");
        selection
            .expect(
                &path,
                Format::Keys,
                &[
                    "SRTALP22", "SRTBET22", "SRTBBK22", "SRTGAM22", "SRTMEG22", "SRTZEB22",
                ],
                &[
                    ("tag", "standalone-title-sort"),
                    ("sort", "title"),
                    ("direction", "asc"),
                ],
            )
            .await;
        selection
            .expect(
                &path,
                Format::Keys,
                &["SRTQTE22"],
                &[("q", "&#39;Zulu"), ("qmode", "titleCreatorYear")],
            )
            .await;
        selection
            .expect(
                &path,
                Format::Keys,
                &[],
                &[("q", "'Zulu"), ("qmode", "titleCreatorYear")],
            )
            .await;
        replay_order(&listing, scope, "notes").await;
    }
}

async fn check_item_order(rows: Value, sort: &str, name: &str, expected: &[&str]) {
    let listing = listing_server().await;
    let server = &listing.server;
    let key = &listing.key;
    for scope in Scope::BOTH {
        let version = guarded_write(server, key, scope, "/items", &rows).await;
        Selection {
            server,
            key,
            version,
        }
        .expect(
            &scope.library().path("/items"),
            Format::Keys,
            expected,
            &[("sort", sort), ("direction", "asc")],
        )
        .await;
        replay_order(&listing, scope, name).await;
    }
}

#[tokio::test]
async fn mapped_titles_sort_with_book_titles() {
    let rows = json!([
        {"key": "EMAIL222", "itemType": "email", "subject": "Zulu"},
        {"key": "STAT2222", "itemType": "statute", "nameOfAct": "Gamma"},
        {"key": "CASE2222", "itemType": "case", "caseName": "Beta"},
        {"key": "BKRT2222", "itemType": "book", "title": "Alpha"}
    ]);
    check_item_order(
        rows,
        "title",
        "mapped-titles",
        &["BKRT2222", "CASE2222", "STAT2222", "EMAIL222"],
    )
    .await;
}

#[tokio::test]
async fn mapped_dates_sort_with_book_dates() {
    let rows = json!([
        {"key": "PTNT2222", "itemType": "patent", "issueDate": "2009-09-02"},
        {"key": "STAT2222", "itemType": "statute", "dateEnacted": "2009-09-01"},
        {"key": "CASE2222", "itemType": "case", "dateDecided": "2009-01-01"},
        {"key": "BKRT2222", "itemType": "book", "date": "2008"}
    ]);
    check_item_order(
        rows,
        "date",
        "mapped-dates",
        &["BKRT2222", "CASE2222", "STAT2222", "PTNT2222"],
    )
    .await;
}

#[tokio::test]
async fn dates_within_a_year_sort_by_month_and_day() {
    let rows = json!([
        {"key": "FALL2222", "itemType": "book", "date": "2009-12-01"},
        {"key": "LATE2222", "itemType": "book", "date": "2009-01-31"},
        {"key": "FEBR2222", "itemType": "book", "date": "2009-02"},
        {"key": "EARL2222", "itemType": "book", "date": "2009-01-02"},
        {"key": "YEAR2222", "itemType": "book", "date": "2009"},
        {"key": "PAST2222", "itemType": "book", "date": "circa 1990"},
        {"key": "UNDT2222", "itemType": "book"}
    ]);
    check_item_order(
        rows,
        "date",
        "month-day",
        &[
            "UNDT2222", "PAST2222", "YEAR2222", "EARL2222", "LATE2222", "FEBR2222", "FALL2222",
        ],
    )
    .await;
}

#[tokio::test]
async fn selected_item_queries_intersect_filters_and_preserve_page_ordering() {
    let listing = listing_server().await;
    let server = &listing.server;
    let key = &listing.key;
    for scope in Scope::BOTH {
        let rows = selection_rows(scope);
        let before = server.library_version(scope.id());
        let version = guarded_write(server, key, scope, "/items", &rows).await;
        assert_eq!(version.get(), before.get() + 7);
        let library = scope.library();
        let selection = Selection {
            server,
            key,
            version,
        };
        let items = library.path("/items");
        let cases: &[(&[&str], Query)] = &[
            (
                &["SELBBB22", "SELAAA22"],
                &[
                    ("itemKey", SELECTED),
                    ("sort", "itemKeyList"),
                    ("tag", "selected"),
                    ("tag", "-excluded"),
                ],
            ),
            (
                &["SELAAA22", "SELBBB22"],
                &[
                    ("itemKey", SELECTED),
                    ("sort", "itemKeyList"),
                    ("direction", "desc"),
                    ("tag", "selected"),
                    ("tag", "-excluded"),
                ],
            ),
            (
                &["SELCCC22"],
                &[
                    ("itemKey", SELECTED),
                    ("tag", "selected"),
                    ("tag", "excluded"),
                ],
            ),
            (
                &["SELCCC22", "SELAAA22"],
                &[
                    ("itemKey", SELECTED),
                    ("sort", "itemKeyList"),
                    ("tag", "excluded || -literal"),
                ],
            ),
            (
                &[],
                &[("itemKey", SELECTED), ("itemType", "annotation || note")],
            ),
            (
                &["SELNTE22", "SELHIL22"],
                &[
                    ("itemKey", "SELNTE22,SELHIL22"),
                    ("itemType", "annotation || note"),
                    ("sort", "itemKeyList"),
                ],
            ),
            (&[], &[("itemKey", "SELHIL22"), ("tag", "-absent")]),
            (
                &["SELAAA22"],
                &[("itemKey", SELECTED), ("tag", r"\-literal")],
            ),
            (&[], &[("itemKey", "SELDDD22"), ("includeTrashed", "0")]),
            (
                &["SELDDD22"],
                &[("itemKey", "SELDDD22"), ("includeTrashed", "1")],
            ),
            (
                &["SELBBB22"],
                &[
                    ("itemKey", SELECTED),
                    ("q", "Beta"),
                    ("qmode", "titleCreatorYear"),
                    ("tag", "-excluded"),
                ],
            ),
            (&[], &[("itemKey", "invalid"), ("tag", "selected")]),
        ];
        for format in Format::ALL {
            for (expected, params) in cases {
                selection.expect(&items, format, expected, params).await;
            }
        }

        let top = url(
            server,
            &library.path("/items/top"),
            &[("format", "json"), ("itemKey", "SELNTE22")],
        );
        let response = ok(server, &top, key).await;
        assert_eq!(response.version(), Ok(version), "{top}");
        assert_eq!(listed(Format::Json, &response), ["SELNTE22"], "{top}");

        let response = selection
            .expect(
                &items,
                Format::Json,
                &["SELAAA22"],
                &[("itemKey", "SELAAA22")],
            )
            .await;
        let payload = &response.json()[0];
        assert_eq!(
            payload["library"]["id"].to_string(),
            owner_id(scope),
            "{payload}"
        );
        assert_eq!(payload["data"]["title"], rows[0]["title"], "{payload}");
        assert_eq!(payload["meta"]["numChildren"], 1, "{payload}");
        assert_eq!(
            payload["links"]["self"]["href"],
            format!("{}{}", server.public_url(), library.path("/items/SELAAA22")),
            "{payload}"
        );
        let all = ["SELAAA22", "SELBBB22", "SELCCC22"];
        selection
            .expect(
                &items,
                Format::Keys,
                &all,
                &[("itemKey", SELECTED), ("sort", "title")],
            )
            .await;
        selection
            .expect(
                &items,
                Format::Keys,
                &all,
                &[("itemKey", SELECTED), ("sort", "creator")],
            )
            .await;
        selection
            .expect(
                &items,
                Format::Keys,
                &["SELBBB22", "SELCCC22", "SELAAA22"],
                &[
                    ("itemKey", SELECTED),
                    ("sort", "date"),
                    ("direction", "asc"),
                ],
            )
            .await;

        let unpaged = selection
            .expect(
                &items,
                Format::Keys,
                &["SELCCC22", "SELBBB22", "SELAAA22"],
                &[
                    ("itemKey", SELECTED),
                    ("sort", "itemKeyList"),
                    ("limit", "1"),
                ],
            )
            .await;
        assert_eq!(link(&unpaged, "next"), None, "{unpaged:?}");

        let mut page = url(
            server,
            &items,
            &[
                ("tag", "selected"),
                ("format", "keys"),
                ("sort", "title"),
                ("limit", "1"),
            ],
        );
        for (index, expected) in all.iter().enumerate() {
            let response = ok(server, &page, key).await;
            assert_eq!(listed(Format::Keys, &response), [*expected], "{page}");
            assert_eq!(response.version(), Ok(version), "{page}");
            assert_eq!(total(&response), all.len(), "{page}");
            match link(&response, "next") {
                None if index == all.len() - 1 => {}
                Some(next) if index < all.len() - 1 => {
                    assert_eq!(query_values(&next, "tag"), ["selected"], "{next}");
                    page = next;
                }
                other => panic!("{page}: next {other:?}"),
            }
        }

        let mut date_page = url(
            server,
            &items,
            &[
                ("tag", "selected"),
                ("format", "keys"),
                ("sort", "date"),
                ("direction", "asc"),
                ("limit", "1"),
            ],
        );
        let by_date = ["SELBBB22", "SELCCC22", "SELAAA22"];
        for (index, expected) in by_date.iter().enumerate() {
            let response = ok(server, &date_page, key).await;
            assert_eq!(listed(Format::Keys, &response), [*expected], "{date_page}");
            assert_eq!(response.version(), Ok(version), "{date_page}");
            assert_eq!(total(&response), by_date.len(), "{date_page}");
            match link(&response, "next") {
                None if index == by_date.len() - 1 => {}
                Some(next) if index < by_date.len() - 1 => {
                    assert_eq!(query_values(&next, "tag"), ["selected"], "{next}");
                    assert_eq!(query_values(&next, "sort"), ["date"], "{next}");
                    assert_eq!(query_values(&next, "direction"), ["asc"], "{next}");
                    date_page = next;
                }
                other => panic!("{date_page}: next {other:?}"),
            }
        }

        let past_end = url(
            server,
            &items,
            &[
                ("itemKey", SELECTED),
                ("format", "keys"),
                ("start", "100"),
                ("tag", "selected"),
                ("tag", "-excluded"),
            ],
        );
        let response = ok(server, &past_end, key).await;
        assert_eq!(response.body, b"\n", "{past_end}: {response:?}");
        assert_eq!(total(&response), 2, "{past_end}");
        assert!(response.single("Link").is_ok(), "{past_end}: {response:?}");
        assert_eq!(link(&response, "next"), None, "{past_end}");
        let first = link(&response, "first").unwrap_or_else(|| panic!("{past_end}: no first link"));
        let response = ok(server, &first, key).await;
        assert_eq!(total(&response), 2, "{first}");
        assert_eq!(
            listed(Format::Keys, &response),
            ["SELBBB22", "SELAAA22"],
            "{first}"
        );
    }

    let restricted = no_notes_reader(server);
    let response = ok(
        server,
        &url(server, &PERSONAL.path("/items"), &[("itemKey", "SELAAA22")]),
        &restricted,
    )
    .await;
    assert_eq!(response.json()[0]["meta"]["numChildren"], 0, "{response:?}");
    for format in Format::ALL {
        let path = PERSONAL.path("/items");
        let selected = url(
            server,
            &path,
            &[("format", format.param()), ("itemKey", "SELNTE22,SELHIL22")],
        );
        let response = ok(server, &selected, &restricted).await;
        assert_eq!(total(&response), 1, "{selected}");
        assert_eq!(listed(format, &response), ["SELHIL22"], "{selected}");
        assert_eq!(
            status(
                server,
                &Scope::PrivateGroup.library().path("/items"),
                &[("format", format.param()), ("itemKey", "SELAAA22")],
                &restricted,
            )
            .await,
            StatusCode::FORBIDDEN
        );
    }
}

fn facet_items(unique: &str) -> Value {
    json!([
        {"key": "R2BKAA22", "itemType": "book", "title": "Facet compass",
         "collections": [TAGGED_COLLECTION],
         "tags": [{"tag": SHARED}, {"tag": unique}, {"tag": ENCODED, "type": 1}]},
        {"key": "R2EXTS22", "itemType": "book", "title": "Another book",
         "tags": [{"tag": SHARED}, {"tag": "r2 excluded"}, {"tag": "r2 outside"}]},
        {"key": "R2NTE222", "itemType": "note",
         "note": "<p>Facet note</p><p>Second paragraph only</p>",
         "parentItem": "R2BKAA22", "tags": [{"tag": SHARED}, {"tag": "r2 child"}]},
        {"key": "R2FILE22", "itemType": "attachment", "title": "Facet document",
         "parentItem": "R2BKAA22", "linkMode": "linked_url",
         "tags": [{"tag": "r2 full text"}]},
        {"key": "R2DEL222", "itemType": "book", "title": "Facet trash", "deleted": true,
         "collections": [TAGGED_COLLECTION], "tags": [{"tag": SHARED}, {"tag": "r2 trashed"}]},
        {"key": "R2BENCH2", "itemType": "book", "title": "Tag count fixture",
         "tags": (0..25).map(|n| json!({"tag": format!("r2 benchmark {n:02}")})).collect::<Vec<_>>()},
    ])
}

async fn seed_facets(
    server: &Server<'_>,
    key: &ApiToken,
    scope: Scope,
    unique: &str,
) -> LibraryVersion {
    let collections = json!([
        {"key": TAGGED_COLLECTION, "name": "Tagged collection"},
        {"key": EMPTY_COLLECTION, "name": "Empty collection"},
    ]);
    guarded_write(server, key, scope, "/collections", &collections).await;
    guarded_write(server, key, scope, "/items", &facet_items(unique)).await
}

async fn facet_rows(
    server: &Server<'_>,
    path: &str,
    key: &ApiToken,
    params: &[(&str, &str)],
) -> (Response, Vec<Value>) {
    let url = url(server, path, params);
    let response = ok(server, &url, key).await;
    assert_eq!(
        response.single("Content-Type"),
        Ok("application/json"),
        "{url}"
    );
    let rows = match response.json() {
        Value::Array(rows) => rows,
        other => panic!("{url}: {other}"),
    };
    (response, rows)
}

fn counts(rows: &[Value]) -> BTreeMap<String, i64> {
    let counts: BTreeMap<String, i64> = rows
        .iter()
        .map(|row| {
            (
                row["tag"].as_str().expect("tag name").to_owned(),
                row["meta"]["numItems"].as_i64().expect("numItems"),
            )
        })
        .collect();
    assert_eq!(counts.len(), rows.len(), "a tag listed twice: {rows:?}");
    counts
}

fn tally(pairs: &[(&str, i64)]) -> BTreeMap<String, i64> {
    pairs
        .iter()
        .map(|(tag, count)| ((*tag).to_owned(), *count))
        .collect()
}

async fn facet_counts(
    server: &Server<'_>,
    path: &str,
    key: &ApiToken,
    params: &[(&str, &str)],
) -> BTreeMap<String, i64> {
    counts(&facet_rows(server, path, key, params).await.1)
}

#[tokio::test]
async fn untitled_letters_sort_by_generated_display_title() {
    let listing = listing_server().await;
    let server = &listing.server;
    let key = &listing.key;
    let rows = json!([
        {"key": "LTRZUL22", "itemType": "letter",
         "creators": [{"creatorType": "author", "firstName": "", "lastName": "Zulu"}],
         "tags": [{"tag": "letter-title-sort"}]},
        {"key": "LTRMID22", "itemType": "book", "title": "Middle",
         "tags": [{"tag": "letter-title-sort"}]},
        {"key": "LTRALP22", "itemType": "letter",
         "creators": [{"creatorType": "author", "firstName": "", "lastName": "Alpha"}],
         "tags": [{"tag": "letter-title-sort"}]},
        {"key": "LTRDAS22", "itemType": "letter", "title": "-",
         "creators": [{"creatorType": "author", "firstName": "", "lastName": "Zulu"}],
         "tags": [{"tag": "letter-title-sort"}]}
    ]);
    for scope in Scope::BOTH {
        let version = guarded_write(server, key, scope, "/items", &rows).await;
        Selection {
            server,
            key,
            version,
        }
        .expect(
            &scope.library().path("/items/top"),
            Format::Keys,
            &["LTRDAS22", "LTRALP22", "LTRMID22", "LTRZUL22"],
            &[
                ("tag", "letter-title-sort"),
                ("sort", "title"),
                ("direction", "asc"),
            ],
        )
        .await;
        replay_order(&listing, scope, "letters").await;
    }
}

#[tokio::test]
async fn untitled_interviews_sort_by_interviewee_before_interviewer() {
    let listing = listing_server().await;
    let server = &listing.server;
    let key = &listing.key;
    let rows = json!([
        {"key": "INTZUL22", "itemType": "interview",
         "creators": [{"creatorType": "interviewer", "firstName": "", "lastName": "Alpha"},
                      {"creatorType": "interviewee", "firstName": "", "lastName": "Zulu"}],
         "tags": [{"tag": "interview-title-sort"}]},
        {"key": "INTMID22", "itemType": "book", "title": "Middle",
         "tags": [{"tag": "interview-title-sort"}]},
        {"key": "INTALP22", "itemType": "interview",
         "creators": [{"creatorType": "interviewer", "firstName": "", "lastName": "Zulu"},
                      {"creatorType": "interviewee", "firstName": "", "lastName": "Alpha"}],
         "tags": [{"tag": "interview-title-sort"}]}
    ]);
    for scope in Scope::BOTH {
        let version = guarded_write(server, key, scope, "/items", &rows).await;
        Selection {
            server,
            key,
            version,
        }
        .expect(
            &scope.library().path("/items/top"),
            Format::Keys,
            &["INTALP22", "INTMID22", "INTZUL22"],
            &[
                ("tag", "interview-title-sort"),
                ("sort", "title"),
                ("direction", "asc"),
            ],
        )
        .await;
        replay_order(&listing, scope, "interviews").await;
    }
}

#[tokio::test]
async fn scoped_tags_count_matching_visible_items() {
    let outsiders = with_outsiders().await;
    let server = &outsiders.listing.server;
    let key = &outsiders.listing.key;
    for (scope, unique) in [
        (Scope::Personal, "r2 personal"),
        (Scope::PrivateGroup, "r2 group"),
    ] {
        let library = scope.library();
        let at = |suffix: &str| library.path(suffix);
        let version = seed_facets(server, key, scope, unique).await;
        server.sql(&format!(
            "insert into fulltext (library_id, item_key, content, version)
             values ({library_id}, 'R2FILE22', 'Lantern', {version})",
            library_id = scope.id(),
        ));

        let scoped = at(&format!("/collections/{TAGGED_COLLECTION}/items"));
        let expected_top = tally(&[(SHARED, 1), (unique, 1), (ENCODED, 1)]);
        let (response, rows) = facet_rows(
            server,
            &format!("{scoped}/top/tags"),
            key,
            &[("sort", "title"), ("itemQ", "Facet")],
        )
        .await;
        assert_eq!(total(&response), 3, "{response:?}");
        assert_eq!(response.version(), Ok(version), "{response:?}");
        assert_eq!(counts(&rows), expected_top);
        let encoded_row = rows
            .iter()
            .find(|row| row["tag"] == ENCODED)
            .unwrap_or_else(|| panic!("{rows:?}"));
        assert_eq!(
            encoded_row,
            &json!({
                "tag": ENCODED,
                "links": {
                    "self": {
                        "href": format!("{}{}", server.public_url(), at("/tags/r2+caf%C3%A9+%2B%2F%2A%3F%23")),
                        "type": "application/json",
                    },
                    "alternate": {
                        "href": format!("{}/library{}", server.public_url(), at("/tags?tag=r2+caf%C3%A9+%2B%2F%2A%3F%23")),
                        "type": "text/html",
                    }
                },
                "meta": {"type": 1, "numItems": 1},
            })
        );
        let tags = format!("{scoped}/tags");
        assert_eq!(
            facet_counts(server, &tags, key, &[]).await,
            tally(&[
                (SHARED, 2),
                (unique, 1),
                (ENCODED, 1),
                ("r2 child", 1),
                ("r2 full text", 1)
            ])
        );
        assert_eq!(
            facet_counts(server, &tags, key, &[("itemQ", "Facet note")]).await,
            tally(&[(SHARED, 1), ("r2 child", 1)])
        );
        for missing in ["Second paragraph only", "Lantern"] {
            assert_eq!(
                facet_rows(server, &tags, key, &[("itemQ", missing)])
                    .await
                    .1,
                Vec::<Value>::new(),
                "{missing}"
            );
        }
        assert_eq!(
            facet_counts(
                server,
                &tags,
                key,
                &[("itemQ", "Lantern"), ("itemQMode", "everything")]
            )
            .await,
            tally(&[("r2 full text", 1)])
        );
        assert_eq!(
            facet_counts(server, &at("/items/trash/tags"), key, &[("itemQ", "Facet")]).await,
            tally(&[(SHARED, 1), ("r2 trashed", 1)])
        );
        let item_tags = at("/items/tags");
        assert_eq!(
            facet_rows(
                server,
                &item_tags,
                key,
                &[("itemTag", SHARED), ("itemTag", "absent")]
            )
            .await
            .1,
            Vec::<Value>::new()
        );
        let either = format!("{unique} || r2 outside");
        assert_eq!(
            facet_counts(
                server,
                &item_tags,
                key,
                &[
                    ("itemTag", SHARED),
                    ("itemTag", &either),
                    ("itemTag", "-r2 excluded")
                ]
            )
            .await,
            expected_top
        );
        let shared_or_unique = format!("{SHARED} || {unique}");
        assert_eq!(
            facet_counts(
                server,
                &item_tags,
                key,
                &[
                    ("itemKey", "R2BKAA22,R2EXTS22"),
                    ("itemType", "book"),
                    ("tag", &shared_or_unique),
                    ("q", "r2"),
                    ("qmode", "startswith"),
                    ("tagType", "0"),
                ]
            )
            .await,
            tally(&[(SHARED, 2), (unique, 1)])
        );
        for (tag_type, expected) in [
            ("0", tally(&[(SHARED, 1), (unique, 1)])),
            ("1", tally(&[(ENCODED, 1)])),
        ] {
            assert_eq!(
                facet_counts(
                    server,
                    &item_tags,
                    key,
                    &[("itemKey", "R2BKAA22"), ("tagType", tag_type)]
                )
                .await,
                expected,
                "tagType={tag_type}"
            );
        }
        let top_tags = at("/items/top/tags");
        assert_eq!(
            facet_counts(
                server,
                &top_tags,
                key,
                &[("itemKey", "R2DEL222"), ("includeTrashed", "1")]
            )
            .await,
            tally(&[(SHARED, 1), ("r2 trashed", 1)])
        );
        assert_eq!(
            facet_rows(
                server,
                &at(&format!("/collections/{EMPTY_COLLECTION}/items/top/tags")),
                key,
                &[]
            )
            .await
            .1,
            Vec::<Value>::new()
        );
        assert_eq!(
            status(
                server,
                &at("/collections/R2MISS22/items/top/tags"),
                &[],
                key
            )
            .await,
            StatusCode::NOT_FOUND
        );

        let unique_or_encoded = format!("{unique} || {ENCODED}");
        let (response, rows) = facet_rows(
            server,
            &top_tags,
            key,
            &[
                ("sort", "title"),
                ("itemQ", "Facet compass"),
                ("itemTag", SHARED),
                ("itemTag", &unique_or_encoded),
                ("limit", "1"),
            ],
        )
        .await;
        assert_eq!((total(&response), rows.len()), (3, 1), "{response:?}");
        let next = link(&response, "next").unwrap_or_else(|| panic!("{response:?}"));
        assert!(
            next.contains("itemTag=r2+shared&itemTag=") && next.contains("%2B%2F"),
            "{next}"
        );
        let response = ok(server, &next, key).await;
        assert_eq!(total(&response), 3, "{next}");
        let names: Vec<Value> = response
            .json()
            .as_array()
            .expect("tag rows")
            .iter()
            .map(|row| row["tag"].clone())
            .collect();
        assert_eq!(names, [json!(unique)], "{next}");
        let (response, rows) = facet_rows(
            server,
            &top_tags,
            key,
            &[("itemQ", "Facet compass"), ("start", "200")],
        )
        .await;
        assert_eq!((total(&response), rows), (3, vec![]), "{response:?}");
        assert_eq!(
            status(server, &item_tags, &[("tag", "a"), ("tag", "b")], key).await,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            status(server, &item_tags, &[("format", "keys")], key).await,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            facet_counts(
                server,
                &at("/tags"),
                key,
                &[
                    ("itemQ", "impossible"),
                    ("itemTag", "absent"),
                    ("tag", SHARED)
                ]
            )
            .await,
            tally(&[(SHARED, 3)])
        );
    }

    let restricted = no_notes_reader(server);
    let shared_or_child = format!("{SHARED} || r2 child");
    assert_eq!(
        facet_counts(
            server,
            &PERSONAL.path("/items/tags"),
            &restricted,
            &[("tag", SHARED)]
        )
        .await,
        tally(&[(SHARED, 2)])
    );
    assert_eq!(
        facet_rows(
            server,
            &PERSONAL.path("/items/tags"),
            &restricted,
            &[("itemQ", "Facet note")]
        )
        .await
        .1,
        Vec::<Value>::new()
    );
    assert_eq!(
        facet_counts(
            server,
            &PERSONAL.path(&format!("/collections/{TAGGED_COLLECTION}/items/tags")),
            &restricted,
            &[("tag", &shared_or_child)]
        )
        .await,
        tally(&[(SHARED, 1)])
    );
    assert_eq!(
        facet_counts(
            server,
            &PERSONAL.path("/tags"),
            &restricted,
            &[("tag", &shared_or_child)]
        )
        .await,
        tally(&[(SHARED, 3), ("r2 child", 1)])
    );
    for suffix in [
        "/tags".to_owned(),
        "/items/tags".to_owned(),
        "/items/top/tags".to_owned(),
        "/items/trash/tags".to_owned(),
        format!("/collections/{TAGGED_COLLECTION}/items/tags"),
        format!("/collections/{TAGGED_COLLECTION}/items/top/tags"),
    ] {
        let path = Scope::PrivateGroup.library().path(&suffix);
        for outsider in [&outsiders.configured, &outsiders.database] {
            assert_eq!(
                status(server, &path, &[], outsider).await,
                StatusCode::FORBIDDEN,
                "{path} {outsider:?}"
            );
        }
    }

    let utf = json!([
        {"key": "R2UTF222", "itemType": "note", "note": format!("<p>{}🌻한</p>", "a".repeat(75)),
         "tags": [{"tag": "whole character"}]},
        {"key": "R2UTF333", "itemType": "note", "note": format!("<p>{}🌻</p>", "a".repeat(77)),
         "tags": [{"tag": "partial character"}]},
    ]);
    guarded_write(server, key, Scope::Personal, "/items", &utf).await;
    let item_tags = PERSONAL.path("/items/tags");
    assert_eq!(
        facet_counts(server, &item_tags, key, &[("itemQ", "🌻")]).await,
        tally(&[("whole character", 1)])
    );
    assert_eq!(
        facet_rows(server, &item_tags, key, &[("itemQ", "🌻한")])
            .await
            .1,
        Vec::<Value>::new()
    );
}

#[tokio::test]
async fn personal_publication_membership_pages_and_note_permissions() {
    let outsiders = with_outsiders().await;
    let server = &outsiders.listing.server;
    let key = &outsiders.listing.key;
    seed_facets(server, key, Scope::Personal, "r2 personal").await;
    server.sql(&format!(
        r#"update object set data = data || '{{"inPublications":true}}'::jsonb
           where library_id = {OWNER_LIBRARY} and kind = 'item'
             and key in ('R2BKAA22', 'R2NTE222', 'R2DEL222', 'R2EXTS22')"#
    ));
    let restricted = no_notes_reader(server);
    let top = PERSONAL.path("/publications/items/top");
    let tags = PERSONAL.path("/publications/items/tags");
    let facet = [("q", "Facet"), ("includeTrashed", "1")];
    for (caller, children) in [(key, 1), (&restricted, 0)] {
        let (_, rows) = facet_rows(server, &top, caller, &facet).await;
        let keys: Vec<&Value> = rows.iter().map(|row| &row["key"]).collect();
        assert_eq!(keys, [&json!("R2BKAA22")], "{rows:?}");
        assert_eq!(rows[0]["meta"]["numChildren"], children, "{rows:?}");
    }
    assert_eq!(
        facet_counts(server, &tags, key, &[("itemQ", "Facet note")]).await,
        tally(&[(SHARED, 1), ("r2 child", 1)])
    );
    assert_eq!(
        facet_rows(server, &tags, &restricted, &[("itemQ", "Facet note")])
            .await
            .1,
        Vec::<Value>::new()
    );
    for format in [Format::Json, Format::Keys] {
        let mut page = url(
            server,
            &top,
            &[
                ("format", format.param()),
                ("sort", "title"),
                ("direction", "asc"),
                ("limit", "1"),
                ("tag", SHARED),
            ],
        );
        for (index, expected) in ["R2EXTS22", "R2BKAA22"].into_iter().enumerate() {
            let response = ok(server, &page, key).await;
            assert_eq!(total(&response), 2, "{page}");
            assert_eq!(listed(format, &response), [expected], "{page}");
            match (index, link(&response, "next")) {
                (0, Some(next)) => page = next,
                (1, None) => {}
                (_, other) => panic!("{page}: next {other:?}"),
            }
        }
    }
    for suffix in [
        "/publications/items",
        "/publications/items/top",
        "/publications/items/tags",
    ] {
        let group = Scope::PrivateGroup.library().path(suffix);
        assert_eq!(
            status(server, &group, &[], key).await,
            StatusCode::NOT_FOUND,
            "{group}"
        );
        let personal = PERSONAL.path(suffix);
        for outsider in [&outsiders.configured, &outsiders.database] {
            assert_eq!(
                status(server, &personal, &[], outsider).await,
                StatusCode::FORBIDDEN,
                "{personal} {outsider:?}"
            );
        }
    }
}

#[tokio::test]
async fn item_children_follow_parent_type_library_and_note_permissions() {
    let listing = listing_server().await;
    let server = &listing.server;
    let key = &listing.key;
    for scope in Scope::BOTH {
        guarded_write(server, key, scope, "/items", &selection_rows(scope)).await;
    }
    let children_rows = json!([
        {"key": "CHPDF222", "itemType": "attachment", "parentItem": "SELAAA22",
         "contentType": "application/pdf", "linkMode": "imported_file"},
        {"key": "CHANN222", "itemType": "annotation", "parentItem": "CHPDF222",
         "annotationType": "highlight"},
        {"key": "CHIMG222", "itemType": "attachment", "parentItem": "SELNTE22",
         "contentType": "image/png", "linkMode": "embedded_image"},
        {"key": "CHURL222", "itemType": "attachment", "contentType": "application/pdf",
         "linkMode": "linked_url"},
        {"key": "CHEPB222", "itemType": "attachment", "contentType": "application/epub+zip",
         "linkMode": "linked_file"},
        {"key": "CHHTM222", "itemType": "attachment", "contentType": "text/html",
         "linkMode": "imported_url"},
    ]);
    guarded_write(server, key, Scope::Personal, "/items", &children_rows).await;
    server.sql(&format!(
        r#"insert into object (library_id, kind, key, version, data) values
           ({OWNER_LIBRARY}, 'item', 'CHSTRAY2', 1, '{{"itemType":"annotation","parentItem":"SELAAA22"}}'),
           ({OWNER_LIBRARY}, 'item', 'CHQRPH22', 1, '{{"itemType":"note","parentItem":"CHMISS22"}}')"#
    ));
    let restricted = no_notes_reader(server);
    let children =
        |library: Library, parent: &str| library.path(&format!("/items/{parent}/children"));

    let cases: [(&str, &ApiToken, &[&str]); 7] = [
        ("SELAAA22", key, &["CHPDF222", "SELNTE22"]),
        ("SELAAA22", &restricted, &["CHPDF222"]),
        ("SELNTE22", key, &["CHIMG222"]),
        ("CHPDF222", &restricted, &["CHANN222"]),
        ("CHANN222", key, &[]),
        ("CHEPB222", key, &[]),
        ("CHHTM222", key, &[]),
    ];
    for (parent, caller, expected) in cases {
        let path = children(PERSONAL, parent);
        let response = ok(server, &url(server, &path, &[]), caller).await;
        assert_eq!(total(&response), expected.len(), "{path} {caller:?}");
        let mut keys = listed(Format::Json, &response);
        keys.sort();
        assert_eq!(keys, expected, "{path} {caller:?}");
    }
    let group = children(Scope::PrivateGroup.library(), "SELAAA22");
    let response = ok(server, &url(server, &group, &[]), key).await;
    assert_eq!(total(&response), 1, "{group}");
    assert_eq!(listed(Format::Json, &response), ["SELNTE22"], "{group}");
    for (path, caller, expected) in [
        (children(PERSONAL, "CHIMG222"), key, StatusCode::BAD_REQUEST),
        (children(PERSONAL, "CHURL222"), key, StatusCode::BAD_REQUEST),
        (
            children(PERSONAL, "SELNTE22"),
            &restricted,
            StatusCode::NOT_FOUND,
        ),
        (children(PERSONAL, "CHMISS22"), key, StatusCode::NOT_FOUND),
        (
            children(Scope::PrivateGroup.library(), "CHPDF222"),
            key,
            StatusCode::NOT_FOUND,
        ),
    ] {
        assert_eq!(
            status(server, &path, &[], caller).await,
            expected,
            "{path} {caller:?}"
        );
    }

    let parent = children(PERSONAL, "SELAAA22");
    let page = url(
        server,
        &parent,
        &[("format", "keys"), ("limit", "1"), ("start", "2")],
    );
    let response = ok(server, &page, key).await;
    assert_eq!(total(&response), 2, "{page}");
    assert_eq!(response.body, b"\n", "{page}: {response:?}");
    let links = response
        .single("Link")
        .unwrap_or_else(|error| panic!("{page}: Link {error:?}"));
    assert!(
        links.contains(&format!("{}{parent}?", server.public_url())),
        "{links}"
    );
    let versions = url(
        server,
        &parent,
        &[("format", "versions"), ("itemKey", "SELNTE22,CHANN222")],
    );
    let response = ok(server, &versions, key).await;
    assert_eq!(total(&response), 1, "{versions}");
    assert_eq!(
        listed(Format::Versions, &response),
        ["SELNTE22"],
        "{versions}"
    );
}
