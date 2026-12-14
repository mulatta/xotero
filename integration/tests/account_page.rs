use reqwest::{StatusCode, Url};

use crate::support::api::{Api, Response};
use crate::support::ids::ApiToken;
use crate::support::pages::{assets_are_served, attribute, body, served_page, tags};
use crate::support::server::{Keys, Server, ServerConfig, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::{set_password, PASSWORD};

const ACCOUNT: &str = "/xotero/account";
const AUTHORIZE: &str = "/xotero/auth/authorize";
const TOKEN: &str = "/xotero/auth/token";
const SESSIONS: &str = "/xotero/me/sessions";
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const STATE: &str = "account-page-state";
const PUBLIC: &str = "https://xotero.example.test";
const ACCOUNT_POLICY: &str = "default-src 'none'; script-src 'self'; style-src 'self'; \
                              connect-src 'self'; form-action 'none'; frame-ancestors 'none'; \
                              base-uri 'none'";
const REFUSED_POLICY: &str = "default-src 'none'; script-src 'self'; style-src 'self'; \
                              connect-src 'self'; form-action 'self'; frame-ancestors 'none'; \
                              base-uri 'none'";

async fn started(public_url: Option<&str>) -> Server<'static> {
    let config = ServerConfig {
        public_url: public_url.map(str::to_owned),
        ..ServerConfig::new(Keys::None)
    };
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    server
}

async fn refused(api: &Api, redirect: &str) {
    let shown = api
        .get(AUTHORIZE)
        .query(&authorization(redirect))
        .send()
        .await;
    assert_eq!(
        shown.status,
        StatusCode::BAD_REQUEST,
        "{redirect}: {shown:?}"
    );
    served_page(&shown, REFUSED_POLICY);
    let posted = submitted(api, &authorization(redirect)).await;
    assert_eq!(
        posted.status,
        StatusCode::BAD_REQUEST,
        "{redirect}: {posted:?}"
    );
}

fn authorization(redirect: &str) -> Vec<(&str, &str)> {
    vec![
        ("response_type", "code"),
        ("redirect_uri", redirect),
        ("code_challenge", CHALLENGE),
        ("code_challenge_method", "S256"),
        ("state", STATE),
    ]
}

fn login_policy(origin: &str) -> String {
    format!(
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; \
         form-action 'self' {origin}; frame-ancestors 'none'; base-uri 'none'"
    )
}

fn hidden_fields(html: &str) -> Vec<(String, String)> {
    tags(html, "input")
        .into_iter()
        .filter(|tag| attribute(tag, "type").as_deref() == Some("hidden"))
        .map(|tag| {
            (
                attribute(tag, "name").expect("hidden name"),
                attribute(tag, "value").expect("hidden value"),
            )
        })
        .collect()
}

async fn submitted(api: &Api, fields: &[(&str, &str)]) -> Response {
    let mut form = fields.to_vec();
    form.extend_from_slice(&[("username", OWNER_USERNAME), ("password", PASSWORD)]);
    api.post(AUTHORIZE).form(&form).send().await
}

#[tokio::test]
async fn the_account_page_and_its_assets_are_served_with_the_page_headers() {
    let server = started(None).await;
    let api = server.api();

    let shown = api.get(ACCOUNT).send().await;
    assert_eq!(shown.status, StatusCode::OK, "{shown:?}");
    let html = served_page(&shown, ACCOUNT_POLICY);
    assert_eq!(tags(&html, "script").len(), 1, "{html}");
    assert_eq!(tags(&html, "link").len(), 1, "{html}");
    assets_are_served(&api, &html).await;

    let controls: Vec<&str> = tags(&html, "input ")
        .into_iter()
        .chain(tags(&html, "select "))
        .collect();
    assert!(!controls.is_empty(), "{html}");
    for control in controls {
        let id = attribute(control, "id").unwrap_or_else(|| panic!("no id: {control}"));
        assert!(
            html.contains(&format!("<label for=\"{id}\">")),
            "{id} unlabelled: {html}"
        );
    }
}

#[tokio::test]
async fn the_login_page_returns_to_the_account_page_and_to_no_neighbour() {
    let server = started(Some(PUBLIC)).await;
    let api = server.api();
    let account = format!("{PUBLIC}{ACCOUNT}");

    let shown = api
        .get(AUTHORIZE)
        .query(&authorization(&account))
        .send()
        .await;
    assert_eq!(shown.status, StatusCode::OK, "{shown:?}");
    let html = served_page(&shown, &login_policy(PUBLIC));
    assert!(
        hidden_fields(&html).contains(&("redirect_uri".to_owned(), account.clone())),
        "{html}"
    );

    let neighbours = [
        format!("{PUBLIC}/"),
        format!("{PUBLIC}/xotero/account/"),
        format!("{PUBLIC}/xotero/accounts"),
        format!("{PUBLIC}/xotero/Account"),
        format!("{PUBLIC}/xotero/%61ccount"),
        format!("{PUBLIC}/xotero/./account"),
        format!("{PUBLIC}/xotero/auth/authorize"),
        format!("{account}?"),
        format!("{account}?next=/"),
        format!("{account}#"),
        format!("{account}#top"),
        format!("http://xotero.example.test{ACCOUNT}"),
        format!("https://xotero.example.test:8443{ACCOUNT}"),
        format!("https://xotero.example.test.other.test{ACCOUNT}"),
        format!("https://ui.example.test{ACCOUNT}"),
        format!("{}{ACCOUNT}", server.public_url()),
        ACCOUNT.to_owned(),
    ];
    for neighbour in &neighbours {
        refused(&api, neighbour).await;
    }
    assert_eq!(server.sql("select count(*) from authorization_codes"), "0");
}

#[tokio::test]
async fn a_plain_http_origin_does_not_return_to_its_own_account_page() {
    let server = started(None).await;
    let api = server.api();

    refused(&api, &format!("{}{ACCOUNT}", server.public_url())).await;
    assert_eq!(server.sql("select count(*) from authorization_codes"), "0");
}

#[tokio::test]
async fn a_code_for_the_account_page_yields_a_session() {
    let server = started(Some(PUBLIC)).await;
    let api = server.api();
    let account = format!("{PUBLIC}{ACCOUNT}");

    let shown = api
        .get(AUTHORIZE)
        .query(&authorization(&account))
        .send()
        .await;
    let fields = hidden_fields(&body(&shown));
    let fields: Vec<(&str, &str)> = fields
        .iter()
        .map(|(name, value)| (name.as_str(), value.as_str()))
        .collect();
    let returned = submitted(&api, &fields).await;
    assert_eq!(returned.status, StatusCode::SEE_OTHER, "{returned:?}");
    let location = Url::parse(returned.header("location").expect("location")).unwrap();
    assert_eq!(location.as_str().split_once('?').expect("query").0, account);
    let pairs: Vec<(String, String)> = location.query_pairs().into_owned().collect();
    assert_eq!(pairs.len(), 2, "{location}");
    assert_eq!(pairs[1], ("state".to_owned(), STATE.to_owned()));
    let code = &pairs[0].1;

    let exchanged = api
        .post(TOKEN)
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("code_verifier", VERIFIER),
            ("redirect_uri", &account),
        ])
        .send()
        .await;
    assert_eq!(exchanged.status, StatusCode::OK, "{exchanged:?}");
    let access = ApiToken::new(exchanged.json()["accessToken"].as_str().expect("access"));

    let listed = api.get(SESSIONS).bearer(&access).send().await;
    assert_eq!(listed.status, StatusCode::OK, "{listed:?}");
    let sessions = listed.json();
    assert_eq!(sessions.as_array().map(Vec::len), Some(1), "{sessions}");
    assert_eq!(sessions[0]["current"], true, "{sessions}");
}
