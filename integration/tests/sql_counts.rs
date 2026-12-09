use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::support::api::Api;
use crate::support::baseline::{
    baseline_server, filtered_books, BulkSettings, SingleObject, PAGE_SIZES, WARMUPS,
};
use crate::support::fixtures::Scope;
use crate::support::ids::{ApiToken, Library, ObjectKey};
use crate::support::server::{Keys, Server, ServerConfig, StatementLogging, OWNER, OWNER_LIBRARY};
use crate::support::services::Services;
use crate::support::write_report::{Outcome, WriteReport};

const TAG_SCOPES: [&str; 2] = ["tags", "items/top/tags"];
const BENCHMARK_TAGS: usize = 25;
const TAG_PAGE_STATEMENTS: usize = 5;

fn filtered_listing_statements(scope: Scope) -> usize {
    match scope {
        Scope::Personal => 8,
        Scope::PrivateGroup => 9,
    }
}

fn single_object_statements(scope: Scope) -> (usize, usize) {
    match scope {
        Scope::Personal => (6, 17),
        Scope::PrivateGroup => (7, 25),
    }
}

fn bulk_settings_statements(scope: Scope) -> usize {
    match scope {
        Scope::Personal => 13,
        Scope::PrivateGroup => 21,
    }
}

async fn log_statements(server: Server<'_>) -> StatementLogging<'_> {
    server
        .log_statements(ServerConfig::new(Keys::None))
        .await
        .expect("server restarts with statement logging")
}

#[tokio::test]
async fn filtered_item_listing_statement_count_does_not_grow_with_page_size() {
    let services = Services::dedicated().await;
    let (server, key) = baseline_server(&services).await;
    let server = log_statements(server).await;
    let api = server.api();
    for _ in 0..WARMUPS {
        for scope in Scope::BOTH {
            for limit in PAGE_SIZES {
                filtered_books(&api, &key, scope, limit).await;
            }
        }
    }
    for scope in Scope::BOTH {
        let mut pages = Vec::new();
        for limit in PAGE_SIZES {
            let (_, statements) = server
                .statements_during(filtered_books(&api, &key, scope, limit))
                .await;
            pages.push(statements);
        }
        assert_eq!(pages[0].len(), pages[1].len(), "{scope:?}: {pages:#?}");
        assert_eq!(
            pages[0].len(),
            filtered_listing_statements(scope),
            "{scope:?}: {pages:#?}"
        );
    }
}

#[tokio::test]
async fn note_title_listing_statement_count_does_not_grow_with_page_size() {
    let services = Services::dedicated().await;
    let (server, key) = baseline_server(&services).await;
    for scope in Scope::BOTH {
        server.sql(&format!(
            "insert into object (library_id, kind, key, version, data)
             select {library}, 'item', fixture_key, {version},
                    jsonb_build_object('key', fixture_key, 'version', {version},
                                       'itemType', 'note', 'note', '<p>Note ' || n || '</p>',
                                       'tags', '[{{\"tag\":\"note-count-fixture\"}}]'::jsonb)
             from generate_series(1, 25) n
             cross join lateral (
                 select 'NTSCNT2' || substr('23456789ABCDEFGHIJKLMNPQRSTUVWXYZ', n, 1)
             ) fixture(fixture_key)",
            library = scope.id(),
            version = server.library_version(scope.id()).get(),
        ));
    }
    let server = log_statements(server).await;
    let api = server.api();
    for scope in Scope::BOTH {
        for limit in PAGE_SIZES {
            let path = scope.library().path(&format!(
                "/items/top?tag=note-count-fixture&sort=title&direction=asc&limit={limit}"
            ));
            for _ in 0..WARMUPS {
                assert_eq!(api.get(&path).key(&key).send().await.status, StatusCode::OK);
            }
            let (response, statements) = server
                .statements_during(api.get(&path).key(&key).send())
                .await;
            assert_eq!(response.status, StatusCode::OK, "{path}");
            assert_eq!(response.single("Total-Results"), Ok("25"), "{path}");
            assert_eq!(
                response.json().as_array().map(Vec::len),
                Some(limit),
                "{path}"
            );
            assert_eq!(
                statements.len(),
                filtered_listing_statements(scope),
                "{path}: {statements:#?}"
            );
        }
    }
}

async fn tag_page(api: &Api, key: &ApiToken, scope: &str, limit: usize) {
    let item_query = match scope {
        "items/top/tags" => "&itemQ=Tag%20count%20fixture",
        _ => "",
    };
    let path = Library::User(OWNER).path(&format!(
        "/{scope}?q=r2%20benchmark&sort=title&limit={limit}{item_query}"
    ));
    let response = api.get(&path).key(key).send().await;
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    let total = BENCHMARK_TAGS.to_string();
    assert_eq!(
        response.single("Total-Results"),
        Ok(total.as_str()),
        "{path}"
    );
    let rows: Vec<(Value, Value)> = match response.json() {
        Value::Array(rows) => rows
            .into_iter()
            .map(|row| (row["tag"].clone(), row["meta"]["numItems"].clone()))
            .collect(),
        other => panic!("{path} is not a list: {other}"),
    };
    let expected: Vec<(Value, Value)> = (0..limit)
        .map(|n| (json!(format!("r2 benchmark {n:02}")), json!(1)))
        .collect();
    assert_eq!(rows, expected, "{path}");
}

#[tokio::test]
async fn tag_page_size_does_not_add_queries_per_tag() {
    let services = Services::dedicated().await;
    let (server, key) = baseline_server(&services).await;
    let api = server.api();
    let tags: Vec<Value> = (0..BENCHMARK_TAGS)
        .map(|n| json!({"tag": format!("r2 benchmark {n:02}")}))
        .collect();
    let fixture = json!([{
        "key": "R2BENCH2",
        "itemType": "book",
        "title": "Tag count fixture",
        "tags": tags,
    }]);
    let response = api
        .post(&Library::User(OWNER).path("/items"))
        .key(&key)
        .unmodified_since(server.library_version(OWNER_LIBRARY))
        .json(&fixture)
        .send()
        .await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    let report = WriteReport::parse(&fixture, &response)
        .unwrap_or_else(|error| panic!("{error}: {response:?}"));
    let [Outcome::Changed { key: written, .. }] = &report.outcomes[..] else {
        panic!("{report:?}");
    };
    assert_eq!(*written, ObjectKey::new("R2BENCH2"), "{report:?}");
    let server = log_statements(server).await;
    let api = server.api();
    for scope in TAG_SCOPES {
        for _ in 0..WARMUPS {
            for limit in PAGE_SIZES {
                tag_page(&api, &key, scope, limit).await;
            }
        }
        let mut pages = Vec::new();
        for limit in PAGE_SIZES {
            let (_, statements) = server
                .statements_during(tag_page(&api, &key, scope, limit))
                .await;
            let facets = statements
                .iter()
                .filter(|statement| statement.contains("with facets as ("))
                .count();
            assert_eq!(facets, 1, "{scope} limit {limit}: {statements:#?}");
            pages.push(statements);
        }
        assert_eq!(pages[0].len(), pages[1].len(), "{scope}: {pages:#?}");
        assert_eq!(pages[0].len(), TAG_PAGE_STATEMENTS, "{scope}: {pages:#?}");
    }
}

#[tokio::test]
async fn single_object_conditional_read_and_write_statement_counts() {
    let services = Services::dedicated().await;
    let (server, key) = baseline_server(&services).await;
    let mut objects = [
        SingleObject::seed(&server, Scope::Personal, ObjectKey::new("APERF222")),
        SingleObject::seed(&server, Scope::PrivateGroup, ObjectKey::new("APERF223")),
    ];
    let server = log_statements(server).await;
    let api = server.api();
    for _ in 0..WARMUPS {
        for object in &mut objects {
            object.get(&api, &key).await;
            object.patch(&api, &key).await;
        }
    }
    for object in &mut objects {
        let (_, read) = server.statements_during(object.get(&api, &key)).await;
        let (_, write) = server.statements_during(object.patch(&api, &key)).await;
        assert_eq!(
            (read.len(), write.len()),
            single_object_statements(object.scope()),
            "{:?}: {read:#?} {write:#?}",
            object.scope()
        );
    }
    for object in &objects {
        object.assert_stored(&server);
    }
}

#[tokio::test]
async fn bulk_settings_write_statement_counts() {
    let services = Services::dedicated().await;
    let (server, key) = baseline_server(&services).await;
    let mut libraries = Scope::BOTH.map(|scope| BulkSettings::seed(&server, scope));
    let server = log_statements(server).await;
    let api = server.api();
    for _ in 0..WARMUPS {
        for settings in &mut libraries {
            settings.post(&api, &key).await;
        }
    }
    for settings in &mut libraries {
        let (_, write) = server.statements_during(settings.post(&api, &key)).await;
        assert_eq!(
            write.len(),
            bulk_settings_statements(settings.scope()),
            "{:?}: {write:#?}",
            settings.scope()
        );
    }
    for settings in &libraries {
        settings.assert_stored(&server);
    }
}
