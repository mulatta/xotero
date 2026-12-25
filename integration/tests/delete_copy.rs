use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, Response};
use crate::support::server::{Server, ServerConfig, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::{log_in, password_session, remembered_login, renew, Pair, REFRESH};

const SESSIONS: &str = "/v1/me/sessions";
const LIBRARIES: &str = "/v1/libraries";

fn order_path(id: &str) -> String {
    format!("{SESSIONS}/{id}/copy-order")
}

async fn end(api: &Api, page: &Pair, id: &str, copy: &[(&str, &str)]) {
    let ended = api
        .delete(&format!("{SESSIONS}/{id}"))
        .query(copy)
        .bearer(&page.access)
        .send()
        .await;
    assert_eq!(ended.status, StatusCode::NO_CONTENT, "{ended:?}");
}

async fn order(api: &Api, page: &Pair, device: &Pair) -> String {
    let id = own_id(api, device).await;
    end(api, page, &id, &[("copy", "delete")]).await;
    id
}

async fn withdraw(api: &Api, page: &Pair, id: &str) -> Response {
    api.delete(&order_path(id))
        .bearer(&page.access)
        .send()
        .await
}

async fn listed(api: &Api, page: &Pair, id: &str) -> Option<Value> {
    let listed = api.get(SESSIONS).bearer(&page.access).send().await;
    assert_eq!(listed.status, StatusCode::OK, "{listed:?}");
    let sessions = listed.json();
    let sessions = sessions.as_array().expect("a list of sessions");
    sessions.iter().find(|session| session["id"] == id).cloned()
}

async fn listed_order(api: &Api, page: &Pair, id: &str) -> Option<String> {
    let session = listed(api, page, id).await?;
    session["copyOrder"].as_str().map(str::to_owned)
}

async fn told(api: &Api, device: &Pair) {
    let told = api.get(LIBRARIES).bearer(&device.access).send().await;
    assert_eq!(told.status, StatusCode::UNAUTHORIZED, "{told:?}");
    assert_eq!(told.json(), json!({"code": "delete_copy"}), "{told:?}");
}

fn delivered_at(server: &Server<'_>, id: &str) -> String {
    server.sql(&format!(
        "select coalesce(delete_copy_delivered_at::text, 'never') from sessions where id = '{id}'"
    ))
}

fn add_carol(server: &Server<'_>) -> String {
    server.sql(
        "with l as (insert into library(kind) values ('personal') returning id), \
              u as (insert into users(username, display_name) \
                    values ('carol', 'carol') returning id), \
              p as (insert into personal_libraries(user_id, library_id) \
                    select u.id, l.id from u, l returning user_id) \
         select user_id from p",
    )
}

async fn disable(api: &Api, administrator: &Pair, user: &str, disabled: bool) {
    let changed = api
        .request(Method::PATCH, &format!("/v1/admin/users/{user}"))
        .bearer(&administrator.access)
        .json(&json!({"disabled": disabled}))
        .send()
        .await;
    assert_eq!(changed.status, StatusCode::NO_CONTENT, "{changed:?}");
}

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

#[tokio::test]
async fn the_session_list_shows_an_order_as_pending_until_the_device_is_told() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let api = server.api();
    let page = password_session(&server, OWNER_USERNAME).await;
    let by_request = log_in(&api, OWNER_USERNAME).await;
    let by_renewal = log_in(&api, OWNER_USERNAME).await;
    let waiting = log_in(&api, OWNER_USERNAME).await;
    let ended = log_in(&api, OWNER_USERNAME).await;
    let ended_id = own_id(&api, &ended).await;
    end(&api, &page, &ended_id, &[]).await;
    let by_request_id = order(&api, &page, &by_request).await;
    let by_renewal_id = order(&api, &page, &by_renewal).await;
    let waiting_id = order(&api, &page, &waiting).await;

    for id in [&by_request_id, &by_renewal_id, &waiting_id] {
        assert_eq!(
            listed_order(&api, &page, id).await.as_deref(),
            Some("pending"),
            "{id}"
        );
    }
    assert_eq!(listed(&api, &page, &ended_id).await, None);
    let own = listed(&api, &page, &own_id(&api, &page).await)
        .await
        .expect("the session of the page");
    assert_eq!(own.get("copyOrder"), None, "{own}");

    told(&api, &by_request).await;
    let renewal = refresh(&api, &by_renewal).await;
    assert_eq!(
        code(&renewal).as_deref(),
        Some("delete_copy"),
        "{renewal:?}"
    );

    log_in(&api, OWNER_USERNAME).await;
    for (id, state) in [
        (&by_request_id, "delivered"),
        (&by_renewal_id, "delivered"),
        (&waiting_id, "pending"),
    ] {
        assert_eq!(
            listed_order(&api, &page, id).await.as_deref(),
            Some(state),
            "{id}"
        );
    }
}

#[tokio::test]
async fn the_time_of_the_first_answer_with_the_order_is_kept() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let api = server.api();
    let page = password_session(&server, OWNER_USERNAME).await;
    let device = log_in(&api, OWNER_USERNAME).await;
    let id = order(&api, &page, &device).await;
    assert_eq!(delivered_at(&server, &id), "never");

    told(&api, &device).await;
    let first = delivered_at(&server, &id);
    assert_ne!(first, "never");

    told(&api, &device).await;
    let renewal = refresh(&api, &device).await;
    assert_eq!(renewal.status, StatusCode::UNAUTHORIZED, "{renewal:?}");
    assert_eq!(
        code(&renewal).as_deref(),
        Some("delete_copy"),
        "{renewal:?}"
    );
    assert_eq!(delivered_at(&server, &id), first);
}

#[tokio::test]
async fn a_pending_order_is_withdrawn_and_the_session_stays_ended() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let api = server.api();
    let page = password_session(&server, OWNER_USERNAME).await;
    let device = log_in(&api, OWNER_USERNAME).await;
    let id = order(&api, &page, &device).await;

    let withdrawn = withdraw(&api, &page, &id).await;
    assert_eq!(withdrawn.status, StatusCode::NO_CONTENT, "{withdrawn:?}");
    assert_eq!(withdrawn.header("cache-control"), Some("no-store"));

    let plain = api.get(LIBRARIES).bearer(&device.access).send().await;
    assert_eq!(plain.status, StatusCode::UNAUTHORIZED, "{plain:?}");
    assert_eq!(code(&plain), None, "{plain:?}");
    assert_eq!(
        plain.header("www-authenticate"),
        Some(r#"Bearer error="invalid_token""#)
    );
    let renewal = refresh(&api, &device).await;
    assert_eq!(renewal.status, StatusCode::UNAUTHORIZED, "{renewal:?}");
    assert_eq!(code(&renewal), None, "{renewal:?}");
    assert_eq!(listed(&api, &page, &id).await, None);

    let again = withdraw(&api, &page, &id).await;
    assert_eq!(again.status, StatusCode::NOT_FOUND, "{again:?}");
}

#[tokio::test]
async fn a_delivered_order_is_not_withdrawn() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let api = server.api();
    let page = password_session(&server, OWNER_USERNAME).await;
    let device = log_in(&api, OWNER_USERNAME).await;
    let id = order(&api, &page, &device).await;
    told(&api, &device).await;

    let refused = withdraw(&api, &page, &id).await;
    assert_eq!(refused.status, StatusCode::CONFLICT, "{refused:?}");
    assert_eq!(
        refused.json(),
        json!({"error": "The device already received the order"})
    );
    assert_eq!(refused.header("cache-control"), Some("no-store"));

    told(&api, &device).await;
    assert_eq!(
        listed_order(&api, &page, &id).await.as_deref(),
        Some("delivered")
    );
}

#[tokio::test]
async fn a_session_without_an_order_of_the_account_has_nothing_to_withdraw() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let api = server.api();
    let page = password_session(&server, OWNER_USERNAME).await;
    let live = log_in(&api, OWNER_USERNAME).await;
    let live_id = own_id(&api, &live).await;
    let ended = log_in(&api, OWNER_USERNAME).await;
    let ended_id = own_id(&api, &ended).await;
    end(&api, &page, &ended_id, &[]).await;
    add_carol(&server);
    let carol = password_session(&server, "carol").await;
    let carols = log_in(&api, "carol").await;
    let carols_id = order(&api, &carol, &carols).await;

    for id in [
        live_id.as_str(),
        ended_id.as_str(),
        carols_id.as_str(),
        "00000000-0000-0000-0000-000000999999",
        "no-session",
    ] {
        let missing = withdraw(&api, &page, id).await;
        assert_eq!(missing.status, StatusCode::NOT_FOUND, "{id}: {missing:?}");
    }
    let alive = api.get(LIBRARIES).bearer(&live.access).send().await;
    assert_eq!(alive.status, StatusCode::OK, "{alive:?}");
    assert_eq!(
        listed_order(&api, &carol, &carols_id).await.as_deref(),
        Some("pending")
    );

    let by_ended = withdraw(&api, &ended, &carols_id).await;
    assert_eq!(by_ended.status, StatusCode::UNAUTHORIZED, "{by_ended:?}");
    let anonymous = api.delete(&order_path(&carols_id)).send().await;
    assert_eq!(anonymous.status, StatusCode::UNAUTHORIZED, "{anonymous:?}");
    told(&api, &carols).await;
}

#[tokio::test]
async fn an_ended_session_still_takes_the_order_and_a_withdrawn_order_is_given_again() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let api = server.api();
    let page = password_session(&server, OWNER_USERNAME).await;
    let ended = log_in(&api, OWNER_USERNAME).await;
    let expired = log_in(&api, OWNER_USERNAME).await;
    let withdrawn = log_in(&api, OWNER_USERNAME).await;
    let ended_id = own_id(&api, &ended).await;
    let expired_id = own_id(&api, &expired).await;
    end(&api, &page, &ended_id, &[]).await;
    server.sql(&format!(
        "update sessions set expires_at = now() - interval '1 second' where id = '{expired_id}'"
    ));
    let withdrawn_id = order(&api, &page, &withdrawn).await;
    let answer = withdraw(&api, &page, &withdrawn_id).await;
    assert_eq!(answer.status, StatusCode::NO_CONTENT, "{answer:?}");

    for (id, device) in [
        (&ended_id, &ended),
        (&expired_id, &expired),
        (&withdrawn_id, &withdrawn),
    ] {
        end(&api, &page, id, &[("copy", "delete")]).await;
        assert_eq!(
            listed_order(&api, &page, id).await.as_deref(),
            Some("pending"),
            "{id}"
        );
        told(&api, device).await;
        end(&api, &page, id, &[("copy", "delete")]).await;
        end(&api, &page, id, &[]).await;
        assert_eq!(
            listed_order(&api, &page, id).await.as_deref(),
            Some("delivered"),
            "{id}"
        );
    }
}

#[tokio::test]
async fn disabling_an_account_orders_its_copies_deleted_on_every_device() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let api = server.api();
    let administrator = password_session(&server, OWNER_USERNAME).await;
    let carol = add_carol(&server);
    let page = password_session(&server, "carol").await;
    let ended_long_ago = remembered_login(&api, "carol").await;
    end(&api, &page, &own_id(&api, &ended_long_ago).await, &[]).await;
    let expired = remembered_login(&api, "carol").await;
    let expired_id = own_id(&api, &expired).await;
    server.sql(&format!(
        "update sessions set expires_at = now() - interval '1 second' where id = '{expired_id}'"
    ));
    let without_the_box = log_in(&api, "carol").await;
    let live = remembered_login(&api, "carol").await;
    let ended = remembered_login(&api, "carol").await;
    end(&api, &page, &own_id(&api, &ended).await, &[]).await;

    disable(&api, &administrator, &carol, true).await;

    for device in [&live, &ended, &expired, &ended_long_ago] {
        assert_told_apart(&api, device, &without_the_box).await;
    }
    let other = api
        .get(LIBRARIES)
        .bearer(&administrator.access)
        .send()
        .await;
    assert_eq!(other.status, StatusCode::OK, "{other:?}");
}

#[tokio::test]
async fn an_account_that_is_enabled_again_finds_its_orders_and_can_withdraw_a_pending_one() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let api = server.api();
    let administrator = password_session(&server, OWNER_USERNAME).await;
    let carol = add_carol(&server);
    password_session(&server, "carol").await;
    let [heard, waits, withdrawn] = [
        remembered_login(&api, "carol").await,
        remembered_login(&api, "carol").await,
        remembered_login(&api, "carol").await,
    ];
    let mut ids = Vec::new();
    for device in [&heard, &waits, &withdrawn] {
        ids.push(own_id(&api, device).await);
    }
    disable(&api, &administrator, &carol, true).await;
    told(&api, &heard).await;
    disable(&api, &administrator, &carol, false).await;

    let page = log_in(&api, "carol").await;
    for (id, state) in ids.iter().zip(["delivered", "pending", "pending"]) {
        assert_eq!(
            listed_order(&api, &page, id).await.as_deref(),
            Some(state),
            "{id}"
        );
    }
    let answer = withdraw(&api, &page, &ids[2]).await;
    assert_eq!(answer.status, StatusCode::NO_CONTENT, "{answer:?}");
    assert_told_apart(&api, &waits, &withdrawn).await;

    let first = delivered_at(&server, &ids[0]);
    disable(&api, &administrator, &carol, true).await;
    told(&api, &withdrawn).await;
    assert_eq!(delivered_at(&server, &ids[0]), first);
}

#[tokio::test]
async fn a_login_forgets_ended_sessions_but_not_the_token_of_a_device_with_a_copy() {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let api = server.api();
    let page = password_session(&server, OWNER_USERNAME).await;
    let without_the_box = log_in(&api, OWNER_USERNAME).await;
    let first = remembered_login(&api, OWNER_USERNAME).await;
    let id = own_id(&api, &first).await;
    let spent = renew(&api, &first).await;
    let last = renew(&api, &spent).await;
    end(&api, &page, &own_id(&api, &without_the_box).await, &[]).await;
    end(&api, &page, &id, &[]).await;

    log_in(&api, OWNER_USERNAME).await;
    assert_eq!(
        server.sql("select count(*) from sessions where revoked_at is not null and not remember"),
        "0"
    );
    let kept = |token: &str| {
        server.sql(&format!(
            "select count(*) from refresh_tokens where token_hash = sha256('{token}'::bytea)"
        ))
    };
    assert_eq!(kept(&first.refresh), "0", "a token that no device holds");
    end(&api, &page, &id, &[("copy", "delete")]).await;
    for held in [&spent, &last] {
        let answer = refresh(&api, held).await;
        assert_eq!(code(&answer).as_deref(), Some("delete_copy"), "{answer:?}");
    }
}
