use std::time::{Duration, Instant};

use reqwest::StatusCode;
use serde_json::{json, Map, Value};

use super::api::{Api, Request, Response};
use super::fixtures::{seed_historical_listing, seed_listing, Scope};
use super::ids::{ApiToken, LibraryVersion, ObjectKey};
use super::server::{Keys, Server, ServerConfig};
use super::services::Services;

pub const WARMUPS: usize = 5;
pub const PAGE_SIZES: [usize; 2] = [1, 25];
pub const SETTING_KEYS: [&str; 2] = ["attachmentRenameTemplate", "autoRenameFilesFileTypes"];

const FILTERED_BOOKS: [&str; 26] = [
    "BKA32222", "BKA42222", "BKA52222", "BKA62222", "BKA72222", "BKA82222", "BKA92222", "BKAA2222",
    "BKAB2222", "BKAC2222", "BKAD2222", "BKAE2222", "BKAF2222", "BKAG2222", "BKAH2222", "BKAI2222",
    "BKAJ2222", "BKAK2222", "BKAL2222", "BKAM2222", "BKAN2222", "BKAP2222", "BKAQ2222", "BKAR2222",
    "BKAS2222", "BKAT2222",
];

pub async fn baseline_server(services: &Services) -> (Server<'_>, ApiToken) {
    let server = Server::start(services, ServerConfig::new(Keys::None))
        .await
        .expect("server starts");
    let key = seed_listing(&server);
    for scope in Scope::BOTH {
        seed_historical_listing(&server, scope.id());
    }
    (server, key)
}

async fn timed(request: Request) -> (Response, Duration) {
    let started = Instant::now();
    let response = request.send().await;
    (response, started.elapsed())
}

pub async fn filtered_books(api: &Api, key: &ApiToken, scope: Scope, limit: usize) -> Duration {
    let path = scope.library().path(&format!(
        "/items?q=Book&itemType=book&sort=title&direction=asc&limit={limit}"
    ));
    let (response, elapsed) = timed(api.get(&path).key(key)).await;
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    let total = FILTERED_BOOKS.len().to_string();
    assert_eq!(
        response.single("Total-Results"),
        Ok(total.as_str()),
        "{path}"
    );
    let keys: Vec<Value> = match response.json() {
        Value::Array(rows) => rows.into_iter().map(|row| row["key"].clone()).collect(),
        other => panic!("{path} is not a list: {other}"),
    };
    assert_eq!(keys, FILTERED_BOOKS[..limit], "{path}");
    elapsed
}

pub fn seed_note_titles(server: &Server<'_>) {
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
}

pub async fn note_title_page(api: &Api, key: &ApiToken, scope: Scope, limit: usize) -> Duration {
    let path = scope.library().path(&format!(
        "/items/top?tag=note-count-fixture&sort=title&direction=asc&limit={limit}"
    ));
    let (response, elapsed) = timed(api.get(&path).key(key)).await;
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    assert_eq!(response.single("Total-Results"), Ok("25"), "{path}");
    assert_eq!(
        response.json().as_array().map(Vec::len),
        Some(limit),
        "{path}"
    );
    elapsed
}

pub struct SingleObject {
    scope: Scope,
    key: ObjectKey,
    original: LibraryVersion,
    version: LibraryVersion,
    title: String,
    patches: i64,
}

impl SingleObject {
    pub fn seed(server: &Server, scope: Scope, key: ObjectKey) -> Self {
        let version = server.library_version(scope.id());
        let title = format!("A03 seed {}", scope.name());
        let data = json!({
            "key": key.to_string(),
            "version": version.get(),
            "itemType": "book",
            "title": title,
        });
        server.sql(&format!(
            "insert into object (library_id, kind, key, version, data)
             values ({library}, 'item', '{key}', {version}, '{data}')",
            library = scope.id(),
        ));
        Self {
            scope,
            key,
            original: version,
            version,
            title,
            patches: 0,
        }
    }

    pub fn scope(&self) -> Scope {
        self.scope
    }

    pub fn version(&self) -> LibraryVersion {
        self.version
    }

    fn path(&self) -> String {
        self.scope.library().path(&format!("/items/{}", self.key))
    }

    pub async fn get(&self, api: &Api, token: &ApiToken) -> Duration {
        let path = self.path();
        let (response, elapsed) = timed(api.get(&path).key(token)).await;
        assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
        assert_eq!(response.version(), Ok(self.version), "{path}");
        let body = response.json();
        assert_eq!(
            [&body["key"], &body["version"], &body["data"]["title"]],
            [
                &json!(self.key.to_string()),
                &json!(self.version.get()),
                &json!(self.title)
            ],
            "{path}"
        );
        elapsed
    }

    pub async fn patch(&mut self, api: &Api, token: &ApiToken) -> Duration {
        let path = self.path();
        let title = format!(
            "A03 changing title {} {:03}",
            self.scope.name(),
            self.patches + 1
        );
        let request = api
            .patch(&path)
            .key(token)
            .unmodified_since(self.version)
            .json(&json!({"key": self.key.to_string(), "version": self.version.get(), "title": title}));
        let (response, elapsed) = timed(request).await;
        let next = LibraryVersion::new(self.version.get() + 1);
        assert_eq!(
            response.status,
            StatusCode::NO_CONTENT,
            "{path}: {response:?}"
        );
        assert!(response.body.is_empty(), "{path}: {response:?}");
        assert_eq!(response.version(), Ok(next), "{path}");
        self.patches += 1;
        self.version = next;
        self.title = title;
        elapsed
    }

    pub fn assert_stored(&self, server: &Server) {
        let stored = server.sql(&format!(
            "select json_build_array(l.version, o.version, o.data->'version', o.data->>'title')
             from library l join object o on o.library_id = l.id
             where l.id = {library} and o.kind = 'item' and o.key = '{key}'",
            library = self.scope.id(),
            key = self.key,
        ));
        let written = self.original.get() + self.patches;
        assert_eq!(
            serde_json::from_str::<Value>(&stored).expect("stored object row is JSON"),
            json!([written, written, written, self.title]),
            "{:?} {}",
            self.scope,
            self.key
        );
    }
}

pub struct BulkSettings {
    scope: Scope,
    original: LibraryVersion,
    version: LibraryVersion,
    requests: i64,
}

fn settings(sequence: i64) -> Map<String, Value> {
    SETTING_KEYS
        .iter()
        .map(|key| {
            (
                key.to_string(),
                json!({"value": format!("{key}-{sequence:02}")}),
            )
        })
        .collect()
}

fn sql_keys() -> String {
    SETTING_KEYS.map(|key| format!("'{key}'")).join(", ")
}

impl BulkSettings {
    pub fn seed(server: &Server, scope: Scope) -> Self {
        let version = server.library_version(scope.id());
        let rows = settings(0)
            .iter()
            .map(|(key, entry)| {
                format!(
                    "({library}, '{key}', {version}, '{value}')",
                    library = scope.id(),
                    value = entry["value"]
                )
            })
            .collect::<Vec<_>>()
            .join(", ");
        server.sql(&format!(
            "insert into setting (library_id, key, version, value) values {rows}"
        ));
        Self {
            scope,
            original: version,
            version,
            requests: 0,
        }
    }

    pub fn scope(&self) -> Scope {
        self.scope
    }

    pub fn version(&self) -> LibraryVersion {
        self.version
    }

    pub async fn post(&mut self, api: &Api, token: &ApiToken) -> Duration {
        let path = self.scope.library().path("/settings");
        let request = api
            .post(&path)
            .key(token)
            .unmodified_since(self.version)
            .json(&Value::Object(settings(self.requests + 1)));
        let (response, elapsed) = timed(request).await;
        let next = LibraryVersion::new(self.version.get() + 1);
        assert_eq!(
            response.status,
            StatusCode::NO_CONTENT,
            "{path}: {response:?}"
        );
        assert!(response.body.is_empty(), "{path}: {response:?}");
        assert_eq!(response.version(), Ok(next), "{path}");
        self.requests += 1;
        self.version = next;
        elapsed
    }

    pub fn assert_stored(&self, server: &Server) {
        let keys = sql_keys();
        let stored = server.sql(&format!(
            "select jsonb_build_object('library', l.version,
                'settings', (select jsonb_object_agg(s.key,
                    jsonb_build_object('value', s.value, 'version', s.version))
                    from setting s where s.library_id = l.id and s.key in ({keys})),
                'deleted', (select count(*) from deletion d
                    where d.library_id = l.id and d.kind = 'setting' and d.key in ({keys})))
             from library l where l.id = {library}",
            library = self.scope.id(),
        ));
        let written = self.original.get() + self.requests;
        let expected: Map<String, Value> = settings(self.requests)
            .into_iter()
            .map(|(key, mut entry)| {
                entry["version"] = json!(written);
                (key, entry)
            })
            .collect();
        assert_eq!(
            serde_json::from_str::<Value>(&stored).expect("stored settings are JSON"),
            json!({"library": written, "settings": expected, "deleted": 0}),
            "{:?}",
            self.scope
        );
    }
}
