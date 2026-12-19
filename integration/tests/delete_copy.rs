use reqwest::StatusCode;
use serde_json::{json, Value};

use crate::support::api::{Api, Response};
use crate::support::server::{Server, ServerConfig, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::{log_in, password_session, Pair, REFRESH};

const SESSIONS: &str = "/xotero/me/sessions";
const LIBRARIES: &str = "/v1/libraries";

async fn own_id(api: &Api, pair: &Pair) -> String {
    let listed = api.get(SESSIONS).bearer(&pair.access).send().await;
    assert_eq!(listed.status, StatusCode::OK, "{listed:?}");
    let sessions = listed.json();
    let current = sessions
        .as_array()
        .expect("a list of sessions")
        .iter()
        .find(|session| session["current"] == true)
        .expect("the session that asked");
    current["id"].as_str().expect("a session id").to_owned()
}

fn code(response: &Response) -> Option<String> {
    serde_json::from_slice::<Value>(&response.body)
        .ok()
        .and_then(|body| body["code"].as_str().map(str::to_owned))
}

async fn refresh(api: &Api, pair: &Pair) -> Response {
    api.post(REFRESH)
        .json(&json!({"refreshToken": pair.refresh}))
        .send()
        .await
}

async fn assert_told_apart(api: &Api, ordered: &Pair, ended: &Pair) {
    for path in [LIBRARIES, SESSIONS] {
        let told = api.get(path).bearer(&ordered.access).send().await;
        assert_eq!(told.status, StatusCode::UNAUTHORIZED, "{path}: {told:?}");
        assert_eq!(told.json(), json!({"code": "delete_copy"}), "{path}");
        assert_eq!(
            told.header("www-authenticate"),
            Some(r#"Bearer error="invalid_token""#),
            "{path}"
        );
        let plain = api.get(path).bearer(&ended.access).send().await;
        assert_eq!(plain.status, StatusCode::UNAUTHORIZED, "{path}: {plain:?}");
        assert_eq!(code(&plain), None, "{path}: {plain:?}");
    }
    let told = refresh(api, ordered).await;
    assert_eq!(told.status, StatusCode::UNAUTHORIZED, "{told:?}");
    assert_eq!(code(&told).as_deref(), Some("delete_copy"), "{told:?}");
    let plain = refresh(api, ended).await;
    assert_eq!(plain.status, StatusCode::UNAUTHORIZED, "{plain:?}");
    assert_eq!(code(&plain), None, "{plain:?}");
}

#[tokio::test]
async fn a_device_is_told_to_delete_its_copy_and_an_ended_session_is_not() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let api = server.api();
    let page = password_session(&server, OWNER_USERNAME).await;
    let ordered = log_in(&api, OWNER_USERNAME).await;
    let ended = log_in(&api, OWNER_USERNAME).await;
    let ordered_id = own_id(&api, &ordered).await;
    let ended_id = own_id(&api, &ended).await;

    let end = api
        .delete(&format!("{SESSIONS}/{ended_id}"))
        .bearer(&page.access)
        .send()
        .await;
    assert_eq!(end.status, StatusCode::NO_CONTENT, "{end:?}");
    let order = api
        .delete(&format!("{SESSIONS}/{ordered_id}"))
        .query(&[("copy", "delete")])
        .bearer(&page.access)
        .send()
        .await;
    assert_eq!(order.status, StatusCode::NO_CONTENT, "{order:?}");

    assert_told_apart(&api, &ordered, &ended).await;

    log_in(&api, OWNER_USERNAME).await;
    assert_told_apart(&api, &ordered, &ended).await;

    let kept = api.get(LIBRARIES).bearer(&page.access).send().await;
    assert_eq!(kept.status, StatusCode::OK, "{kept:?}");
}

#[tokio::test]
async fn an_unknown_way_to_treat_the_copy_is_refused_and_ends_nothing() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let api = server.api();
    let page = password_session(&server, OWNER_USERNAME).await;
    let other = log_in(&api, OWNER_USERNAME).await;
    let other_id = own_id(&api, &other).await;
    let refused = api
        .delete(&format!("{SESSIONS}/{other_id}"))
        .query(&[("copy", "keep")])
        .bearer(&page.access)
        .send()
        .await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{refused:?}");
    let alive = api.get(LIBRARIES).bearer(&other.access).send().await;
    assert_eq!(alive.status, StatusCode::OK, "{alive:?}");
}
