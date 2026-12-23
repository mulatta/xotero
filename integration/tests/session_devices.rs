use reqwest::{StatusCode, Url};
use serde_json::{json, Value};

use crate::support::api::Api;
use crate::support::ids::ApiToken;
use crate::support::server::{Server, ServerConfig, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::{log_in, password_session, renew, Pair, LOGIN, PASSWORD};

const SESSIONS: &str = "/v1/me/sessions";
const AUTHORIZE: &str = "/v1/auth/authorize";
const TOKEN: &str = "/v1/auth/token";
const PUBLIC: &str = "https://xotero.example.test";
const CLIENT_ORIGIN: &str = "https://client.example.test";
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const FIREFOX: &str = "Mozilla/5.0 (X11; Linux x86_64; rv:145.0) Gecko/20100101 Firefox/145.0";
const SAFARI: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) \
                      AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 \
                      Safari/604.1";

async fn started() -> Server<'static> {
    let config = ServerConfig {
        public_url: Some(PUBLIC.to_owned()),
        ui_origins: Some(CLIENT_ORIGIN.to_owned()),
        ..ServerConfig::new()
    };
    Server::start(Services::shared().await, config)
        .await
        .expect("server starts")
}

async fn listed(api: &Api, access: &ApiToken) -> Vec<Value> {
    let response = api.get(SESSIONS).bearer(access).send().await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    response.json().as_array().expect("session list").clone()
}

async fn own(api: &Api, access: &ApiToken) -> Value {
    let rows = listed(api, access).await;
    rows.iter()
        .find(|row| row["current"] == true)
        .unwrap_or_else(|| panic!("the caller in {rows:?}"))
        .clone()
}

async fn log_in_from(api: &Api, agent: Option<&str>) -> ApiToken {
    let mut request = api.post(LOGIN);
    if let Some(agent) = agent {
        request = request.header("User-Agent", agent);
    }
    let response = request
        .json(&json!({"username": OWNER_USERNAME, "password": PASSWORD}))
        .send()
        .await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    ApiToken::new(response.json()["accessToken"].as_str().expect("access"))
}

fn authorization(redirect: &str) -> Vec<(&str, &str)> {
    vec![
        ("response_type", "code"),
        ("redirect_uri", redirect),
        ("code_challenge", CHALLENGE),
        ("code_challenge_method", "S256"),
        ("state", "kept"),
    ]
}

async fn code_session(api: &Api, redirect: &str, form_agent: &str, agent: &str) -> Value {
    let mut fields = authorization(redirect);
    fields.extend_from_slice(&[
        ("username", OWNER_USERNAME),
        ("password", PASSWORD),
        ("remember", "on"),
    ]);
    let returned = api
        .post(AUTHORIZE)
        .header("User-Agent", form_agent)
        .form(&fields)
        .send()
        .await;
    assert_eq!(returned.status, StatusCode::SEE_OTHER, "{returned:?}");
    let location = Url::parse(returned.header("location").expect("location")).unwrap();
    let (_, code) = location
        .query_pairs()
        .into_owned()
        .find(|(name, _)| name == "code")
        .expect("a code");
    let exchanged = api
        .post(TOKEN)
        .header("User-Agent", agent)
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("code_verifier", VERIFIER),
            ("redirect_uri", redirect),
        ])
        .send()
        .await;
    assert_eq!(exchanged.status, StatusCode::OK, "{exchanged:?}");
    exchanged.json()
}

fn access(answer: &Value) -> ApiToken {
    ApiToken::new(answer["accessToken"].as_str().expect("access"))
}

fn age(server: &Server<'_>, id: &Value, interval: &str) {
    let id = id.as_str().expect("session ID");
    server.sql(&format!(
        "update sessions set created_at = created_at - interval '{interval}', \
         access_expires_at = access_expires_at - interval '{interval}' where id = '{id}'"
    ));
}

fn seconds_ago(server: &Server<'_>, time: &Value) -> f64 {
    let time = time.as_str().unwrap_or_else(|| panic!("a time: {time}"));
    assert!(time.ends_with('Z'), "{time}");
    server
        .sql(&format!(
            "select extract(epoch from clock_timestamp() - '{time}'::timestamptz)"
        ))
        .parse()
        .expect("seconds")
}

#[tokio::test]
async fn a_session_is_named_after_the_browser_and_the_system_of_its_login() {
    let server = started().await;
    let api = server.api();
    let caller = password_session(&server, OWNER_USERNAME).await;
    for (agent, name) in [
        (Some(FIREFOX), json!("Firefox on Linux")),
        (Some(SAFARI), json!("Safari on iPhone")),
        (Some("<script>alert(1)</script>"), Value::Null),
        (None, Value::Null),
    ] {
        let signed_in = log_in_from(&api, agent).await;
        assert_eq!(own(&api, &signed_in).await["device"], name, "{agent:?}");
    }
    let row = server.sql("select string_agg(s::text, ' ') from sessions s");
    for unneeded in ["Mozilla", "rv:", "Gecko", "script"] {
        assert!(!row.contains(unneeded), "{unneeded}: {row}");
    }
    assert_eq!(own(&api, &caller.access).await["device"], Value::Null);
}

#[tokio::test]
async fn a_session_from_a_code_is_named_after_the_software_that_takes_the_tokens() {
    let server = started().await;
    let api = server.api();
    password_session(&server, OWNER_USERNAME).await;
    let redirect = format!("{CLIENT_ORIGIN}/signed-in");
    let answer = code_session(&api, &redirect, SAFARI, FIREFOX).await;
    let session = own(&api, &access(&answer)).await;
    assert_eq!(session["device"], "Firefox on Linux", "{session}");
    assert_eq!(session["remember"], true, "{session}");
}

#[tokio::test]
async fn the_account_page_opens_no_session_that_stands_for_a_stored_copy() {
    let server = started().await;
    let api = server.api();
    password_session(&server, OWNER_USERNAME).await;
    let account = format!("{PUBLIC}/v1/account");
    let client = format!("{CLIENT_ORIGIN}/signed-in");
    for (redirect, offered) in [(&account, false), (&client, true)] {
        let form = api
            .get(AUTHORIZE)
            .query(&authorization(redirect))
            .send()
            .await;
        assert_eq!(form.status, StatusCode::OK, "{form:?}");
        let html = String::from_utf8_lossy(&form.body).into_owned();
        assert_eq!(html.contains("name=\"remember\""), offered, "{html}");
        let answer = code_session(&api, redirect, FIREFOX, FIREFOX).await;
        assert_eq!(answer["remember"], offered, "{redirect}");
    }
}

#[tokio::test]
async fn the_last_use_of_a_session_is_its_login_and_then_its_last_refresh() {
    let server = started().await;
    let api = server.api();
    let caller = password_session(&server, OWNER_USERNAME).await;
    let device = log_in(&api, OWNER_USERNAME).await;
    let id = own(&api, &device.access).await["id"].clone();
    let last_use = async |caller: &Pair| {
        let rows = listed(&api, &caller.access).await;
        let row = rows.iter().find(|row| row["id"] == id).expect("the device");
        (
            seconds_ago(&server, &row["createdAt"]),
            seconds_ago(&server, &row["lastUsedAt"]),
        )
    };

    let (created, used) = last_use(&caller).await;
    assert!(
        (created - used).abs() < 1.0 && used < 60.0,
        "{created} {used}"
    );

    age(&server, &id, "3 hours");
    let (created, used) = last_use(&caller).await;
    assert!(
        (10_800.0..10_860.0).contains(&used) && created >= 10_800.0,
        "{used}"
    );

    renew(&api, &device).await;
    let (created, used) = last_use(&caller).await;
    assert!(used < 60.0 && created >= 10_800.0, "{created} {used}");
}
