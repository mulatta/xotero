use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::support::api::{Api, Response};
use crate::support::ids::{ApiToken, Library};
use crate::support::server::{KeySpec, Server, ServerConfig, OWNER};
use crate::support::services::Services;

fn pinned_schema() -> Vec<u8> {
    let path = std::env::var_os("XOTERO_SCHEMA").expect("XOTERO_SCHEMA names the pinned schema");
    std::fs::read(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
}

async fn public(api: &Api, path: &str) -> Response {
    let response = api.get(path).send().await;
    assert_eq!(response.status, StatusCode::OK, "{path}: {response:?}");
    assert_eq!(
        response.single("Content-Type"),
        Ok("application/json"),
        "{path}"
    );
    response
}

async fn get(api: &Api, path: &str, key: Option<&ApiToken>) -> Response {
    let request = api.get(path);
    match key {
        Some(key) => request.key(key),
        None => request,
    }
    .send()
    .await
}

async fn public_json(api: &Api, path: &str) -> Value {
    public(api, path).await.json()
}

#[tokio::test]
async fn public_metadata_and_templates_follow_the_pinned_schema() {
    let writer = ApiToken::new("testtoken");
    let reader = ApiToken::new("readonlytoken");
    let config = ServerConfig::owner_keys(
        KeySpec::read_write(&writer),
        vec![KeySpec::read_only(&reader)],
    );
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    let api = server.api();
    let pinned = pinned_schema();
    let schema: Value = serde_json::from_slice(&pinned).expect("pinned schema parses");
    let version = schema["version"]
        .as_u64()
        .expect("schema version")
        .to_string();
    let french = &schema["locales"]["fr-FR"];

    let served = public(&api, "/schema").await;
    assert!(
        served.body == pinned,
        "/schema differs from the pinned schema"
    );
    assert_eq!(served.single("Zotero-Schema-Version"), Ok(version.as_str()));

    let listed = public_json(&api, "/itemTypes?locale=fr").await;
    let book = json!({"itemType": "book", "localized": french["itemTypes"]["book"]});
    assert!(
        listed.as_array().expect("item types").contains(&book),
        "{listed}"
    );
    let fields = public_json(&api, "/itemFields").await;
    assert!(
        fields
            .as_array()
            .expect("item fields")
            .contains(&json!({"field": "title", "localized": "Title"})),
        "{fields}"
    );
    assert_eq!(
        public_json(&api, "/creatorFields?locale=fr-FR").await,
        json!([
            {"field": "firstName", "localized": "First"},
            {"field": "lastName", "localized": "Last"},
            {"field": "name", "localized": "Name"},
        ])
    );
    assert_eq!(
        public_json(&api, "/itemTypeFields?itemType=book").await[0],
        json!({"field": "title", "localized": "Title"})
    );
    assert_eq!(
        public_json(&api, "/itemTypeCreatorTypes?itemType=book&locale=fr-FR").await[0],
        json!({"creatorType": "author", "localized": french["creatorTypes"]["author"]})
    );

    let book = public_json(&api, "/items/new?itemType=book").await;
    assert_eq!(book["itemType"], "book");
    assert_eq!(book["title"], "");
    assert_eq!(
        book["creators"],
        json!([{"creatorType": "author", "firstName": "", "lastName": ""}])
    );
    assert_eq!(
        public_json(&api, "/items/new?itemType=note").await,
        json!({"itemType": "note", "note": "", "tags": [], "collections": [], "relations": {}})
    );
    for mode in ["imported_file", "imported_url", "linked_url"] {
        let template = public_json(
            &api,
            &format!("/items/new?itemType=attachment&linkMode={mode}"),
        )
        .await;
        let leading: Vec<_> = template
            .as_object()
            .expect("attachment template")
            .iter()
            .take(2)
            .collect();
        assert_eq!(
            leading,
            [
                (&"itemType".to_owned(), &json!("attachment")),
                (&"linkMode".to_owned(), &json!(mode)),
            ],
            "{mode}"
        );
    }
    let highlight = public_json(
        &api,
        "/items/new?itemType=annotation&annotationType=highlight",
    )
    .await;
    assert_eq!(highlight["annotationType"], "highlight");
    assert_eq!(highlight["annotationSortIndex"], "00000|000000|00000");
    assert_eq!(
        highlight["annotationPosition"],
        json!({"pageIndex": 0, "rects": []})
    );

    let items = Library::User(OWNER).path("/items");
    for key in [Some(&writer), None] {
        let response = get(&api, &items, key).await;
        assert_eq!(
            response.single("Zotero-Schema-Version"),
            Ok(version.as_str()),
            "{key:?}: {response:?}"
        );
    }
    let unknown = ApiToken::new("nope");
    for (key, expected) in [
        (&writer, StatusCode::OK),
        (&reader, StatusCode::OK),
        (&unknown, StatusCode::FORBIDDEN),
    ] {
        let response = get(&api, "/itemTypes", Some(key)).await;
        assert_eq!(response.status, expected, "{key:?}: {response:?}");
    }

    let unrouted = Library::User(OWNER).path("/nothing");
    for key in [None, Some(&unknown), Some(&writer)] {
        for path in ["/itemTypez", unrouted.as_str()] {
            let response = get(&api, path, key).await;
            assert_eq!(
                response.status,
                StatusCode::NOT_FOUND,
                "{path} {key:?}: {response:?}"
            );
        }
    }
    let anonymous = api.get(&items).send().await;
    assert_eq!(anonymous.status, StatusCode::FORBIDDEN, "{anonymous:?}");
}
