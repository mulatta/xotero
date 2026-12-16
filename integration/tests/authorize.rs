use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use reqwest::{StatusCode, Url};
use serde_json::json;

use crate::support::api::{Api, Response};
use crate::support::fixtures::Fixture;
use crate::support::ids::ApiToken;
use crate::support::server::{Keys, Server, ServerConfig, OWNER, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::sessions::{device_cookie, set_password, with_device, PASSWORD};

const AUTHORIZE: &str = "/xotero/auth/authorize";
const TOKEN: &str = "/xotero/auth/token";
const ACCEPT: &str = "/xotero/auth/accept";
const UI: &str = "https://ui.example.test";
const OTHER_UI: &str = "https://other-ui.example.test";
const REDIRECT: &str = "https://ui.example.test/callback";
const VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const STATE: &str = "a&b \"<i>'#";
const DAY: i64 = 86_400;
const POLICY: &str = "default-src 'none'; script-src 'self'; style-src 'self'; \
                      connect-src 'self'; form-action 'self'; frame-ancestors 'none'; \
                      base-uri 'none'";
const LOGIN_POLICY: &str = "default-src 'none'; script-src 'self'; style-src 'self'; \
                            connect-src 'self'; form-action 'self' https://ui.example.test; \
                            frame-ancestors 'none'; base-uri 'none'";

async fn started(ui_origins: Option<&str>) -> Server<'static> {
    let config = ServerConfig {
        ui_origins: ui_origins.map(str::to_owned),
        ..ServerConfig::new(Keys::None)
    };
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    server
}

async fn listed() -> Server<'static> {
    started(Some(&format!("{UI},{OTHER_UI}"))).await
}

fn request() -> Vec<(&'static str, &'static str)> {
    vec![
        ("response_type", "code"),
        ("redirect_uri", REDIRECT),
        ("code_challenge", CHALLENGE),
        ("code_challenge_method", "S256"),
        ("state", STATE),
    ]
}

async fn page(api: &Api, query: &[(&str, &str)]) -> Response {
    api.get(AUTHORIZE).query(query).send().await
}

fn unescape(value: &str) -> String {
    value
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

fn attribute(tag: &str, name: &str) -> Option<String> {
    let start = tag.find(&format!(" {name}=\""))? + name.len() + 3;
    let end = tag[start..].find('"')? + start;
    Some(unescape(&tag[start..end]))
}

fn tags<'a>(html: &'a str, name: &str) -> Vec<&'a str> {
    html.match_indices(&format!("<{name}"))
        .map(|(start, _)| &html[start..start + html[start..].find('>').expect("tag ends")])
        .collect()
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

fn body(response: &Response) -> String {
    String::from_utf8(response.body.clone()).expect("UTF-8 page")
}

fn served_page(response: &Response, policy: &str) -> String {
    assert_eq!(
        response.header("content-type"),
        Some("text/html; charset=utf-8"),
        "{response:?}"
    );
    assert_eq!(response.header("cache-control"), Some("no-store"));
    assert_eq!(response.header("referrer-policy"), Some("no-referrer"));
    assert_eq!(response.header("x-content-type-options"), Some("nosniff"));
    assert_eq!(response.header("content-security-policy"), Some(policy));
    assert_eq!(response.header("set-cookie"), None);
    assert_eq!(response.header("location"), None);
    assert_eq!(response.header("access-control-allow-origin"), None);
    let html = body(response);
    for attribute_name in ["src", "href", "action"] {
        let mut rest = html.as_str();
        let marker = format!(" {attribute_name}=\"");
        while let Some(start) = rest.find(&marker) {
            rest = &rest[start + marker.len()..];
            assert!(
                rest.starts_with('/') && !rest.starts_with("//"),
                "{attribute_name} outside xotero: {html}"
            );
        }
    }
    for inline in [" style=", "<style", "javascript:"] {
        assert!(!html.contains(inline), "{inline}: {html}");
    }
    for tag in tags(&html, "") {
        assert!(
            !tag.split_whitespace()
                .any(|word| word.starts_with("on") && word.contains('=')),
            "inline handler: {tag}"
        );
    }
    for script in tags(&html, "script") {
        assert!(attribute(script, "src").is_some(), "inline script: {html}");
    }
    html
}

async fn assets_are_served(api: &Api, html: &str) {
    for (tag, name, content_type) in [
        ("link", "href", "text/css; charset=utf-8"),
        ("script", "src", "text/javascript; charset=utf-8"),
    ] {
        for found in tags(html, tag) {
            let path = attribute(found, name).expect("asset path");
            let asset = api.get(&path).send().await;
            assert_eq!(asset.status, StatusCode::OK, "{path}: {asset:?}");
            assert_eq!(asset.header("content-type"), Some(content_type), "{path}");
            assert_eq!(asset.header("x-content-type-options"), Some("nosniff"));
            assert_eq!(asset.header("set-cookie"), None);
            assert!(!asset.body.is_empty(), "{path}");
        }
    }
}

fn login_form(html: &str) -> Vec<(String, String)> {
    let forms = tags(html, "form");
    assert_eq!(forms.len(), 1, "{html}");
    assert_eq!(attribute(forms[0], "method").as_deref(), Some("post"));
    assert_eq!(attribute(forms[0], "action").as_deref(), Some(AUTHORIZE));
    let inputs = tags(html, "input");
    for (name, autocomplete) in [("username", "username"), ("password", "current-password")] {
        let input = inputs
            .iter()
            .find(|tag| attribute(tag, "name").as_deref() == Some(name))
            .unwrap_or_else(|| panic!("{name}: {html}"));
        assert_eq!(
            attribute(input, "autocomplete").as_deref(),
            Some(autocomplete)
        );
        let id = attribute(input, "id").expect("input id");
        assert!(html.contains(&format!("<label for=\"{id}\">")), "{html}");
    }
    let remember = inputs
        .iter()
        .find(|tag| attribute(tag, "name").as_deref() == Some("remember"))
        .expect("remember");
    assert_eq!(attribute(remember, "type").as_deref(), Some("checkbox"));
    let mut fields = hidden_fields(html);
    fields.sort();
    fields
}

fn expected_fields() -> Vec<(String, String)> {
    let mut fields: Vec<_> = request()
        .into_iter()
        .map(|(name, value)| (name.to_owned(), value.to_owned()))
        .collect();
    fields.sort();
    fields
}

async fn submit(api: &Api, fields: &[(String, String)], extra: &[(&str, &str)]) -> Response {
    let mut form: Vec<(&str, &str)> = fields
        .iter()
        .map(|(name, value)| (name.as_str(), value.as_str()))
        .collect();
    form.extend_from_slice(extra);
    api.post(AUTHORIZE).form(&form).send().await
}

fn redirected_code(response: &Response) -> String {
    assert_eq!(response.status, StatusCode::SEE_OTHER, "{response:?}");
    assert_eq!(response.header("cache-control"), Some("no-store"));
    assert_eq!(response.header("referrer-policy"), Some("no-referrer"));
    device_cookie(response);
    let location = Url::parse(response.header("location").expect("location")).unwrap();
    assert_eq!(
        format!(
            "{}://{}{}",
            location.scheme(),
            location.host_str().unwrap(),
            location.path()
        ),
        REDIRECT
    );
    let pairs: Vec<(String, String)> = location.query_pairs().into_owned().collect();
    assert_eq!(pairs.len(), 2, "{location}");
    assert_eq!(pairs[1], ("state".to_owned(), STATE.to_owned()));
    assert_eq!(pairs[0].0, "code");
    pairs[0].1.clone()
}

async fn authorized(api: &Api, remember: bool) -> String {
    let fields = login_form(&body(&page(api, &request()).await));
    let mut extra = vec![("username", OWNER_USERNAME), ("password", PASSWORD)];
    if remember {
        extra.push(("remember", "on"));
    }
    redirected_code(&submit(api, &fields, &extra).await)
}

async fn exchange(api: &Api, form: &[(&str, &str)]) -> Response {
    api.post(TOKEN).header("Origin", UI).form(form).send().await
}

async fn exchanged(api: &Api, code: &str) -> Response {
    exchange(api, &grant(code, VERIFIER, REDIRECT)).await
}

fn pair(response: &Response, refresh_lifetime: i64) -> (ApiToken, String) {
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    assert_eq!(response.header("cache-control"), Some("no-store"));
    assert_eq!(response.header("access-control-allow-origin"), Some("*"));
    assert_eq!(response.header("set-cookie"), None);
    let body = response.json();
    assert_eq!(body["accessTokenExpiresIn"], 600, "{body}");
    assert_eq!(body["refreshTokenExpiresIn"], refresh_lifetime, "{body}");
    let field = |name: &str| body[name].as_str().expect("token").to_owned();
    assert!(field("accessToken").starts_with("xoa"), "{body}");
    assert!(field("refreshToken").starts_with("xor"), "{body}");
    (ApiToken::new(&field("accessToken")), field("refreshToken"))
}

fn grant<'a>(code: &'a str, verifier: &'a str, redirect: &'a str) -> [(&'a str, &'a str); 4] {
    [
        ("grant_type", "authorization_code"),
        ("code", code),
        ("code_verifier", verifier),
        ("redirect_uri", redirect),
    ]
}

fn invalid_grant(fixture: &Fixture, response: &Response) {
    fixture.assert_answered(response, &[]);
    assert_eq!(response.status, StatusCode::BAD_REQUEST, "{response:?}");
    assert_eq!(response.header("cache-control"), Some("no-store"));
    assert_eq!(response.header("access-control-allow-origin"), Some("*"));
    assert_eq!(response.json(), json!({"error": "invalid_grant"}));
}

async fn reads(api: &Api, access: &ApiToken) -> StatusCode {
    api.get(&format!("/users/{OWNER}/items"))
        .bearer(access)
        .send()
        .await
        .status
}

fn count(server: &Server<'_>, table: &str) -> String {
    server.sql(&format!("select count(*) from {table}"))
}

#[tokio::test]
async fn the_login_page_hands_a_listed_ui_a_session_through_a_code() {
    let server = listed().await;
    let api = server.api();

    let shown = page(&api, &request()).await;
    assert_eq!(shown.status, StatusCode::OK, "{shown:?}");
    let html = served_page(&shown, LOGIN_POLICY);
    assert_eq!(login_form(&html), expected_fields());
    assets_are_served(&api, &html).await;

    let submitted = submit(
        &api,
        &login_form(&html),
        &[("username", OWNER_USERNAME), ("password", PASSWORD)],
    )
    .await;
    let fixture = Fixture::global(&server, "auth.authorize");
    fixture.assert_answered(&submitted, &["Location"]);
    let target = |location: &str| {
        let url = Url::parse(location).expect("location");
        let names: Vec<String> = url
            .query_pairs()
            .map(|(name, _)| name.into_owned())
            .collect();
        (
            format!(
                "{}://{}{}",
                url.scheme(),
                url.host_str().expect("host"),
                url.path()
            ),
            names,
        )
    };
    assert_eq!(
        target(submitted.header("location").expect("location")),
        target(fixture.header("Location").expect("fixture location"))
    );
    let code = redirected_code(&submitted);
    assert!(code.starts_with("xoc"), "{code}");
    assert_eq!(count(&server, "sessions"), "0");
    assert_eq!(
        server.sql(
            "select count(*) from audit_events \
             where action = 'session.login' and outcome = 'success'"
        ),
        "1"
    );

    let answer = exchanged(&api, &code).await;
    Fixture::global(&server, "auth.token").assert_answered(&answer, &[]);
    assert_eq!(answer.json()["remember"], false);
    let (access, refresh) = pair(&answer, DAY);
    assert_eq!(count(&server, "sessions"), "1");
    assert_eq!(reads(&api, &access).await, StatusCode::OK);
    let renewed = api
        .post("/xotero/auth/refresh")
        .json(&json!({"refreshToken": refresh}))
        .send()
        .await;
    assert_eq!(renewed.status, StatusCode::OK, "{renewed:?}");

    let remembered = authorized(&api, true).await;
    let answer = exchanged(&api, &remembered).await;
    assert_eq!(answer.json()["remember"], true);
    pair(&answer, 30 * DAY);

    let log = server.log();
    for secret in [
        &code[3..],
        VERIFIER,
        PASSWORD,
        &access.as_str()[3..],
        &refresh[3..],
    ] {
        assert!(!log.contains(secret), "{secret}: {log}");
    }
}

#[tokio::test]
async fn a_redirect_outside_the_list_or_a_missing_parameter_gets_an_error_page() {
    let server = listed().await;
    let api = server.api();
    let replaced = |name: &'static str, value: &'static str| {
        let mut query = request();
        query.retain(|(field, _)| *field != name);
        query.push((name, value));
        query
    };
    let mut cases: Vec<(String, Vec<(&str, &str)>)> = vec![
        (
            "unlisted".into(),
            replaced("redirect_uri", "https://evil.example.test/callback"),
        ),
        (
            "plain http".into(),
            replaced("redirect_uri", "http://ui.example.test/callback"),
        ),
        (
            "fragment".into(),
            replaced("redirect_uri", "https://ui.example.test/callback#x"),
        ),
        (
            "userinfo".into(),
            replaced("redirect_uri", "https://user@ui.example.test/callback"),
        ),
        (
            "other port".into(),
            replaced("redirect_uri", "https://ui.example.test:8443/callback"),
        ),
        ("relative".into(), replaced("redirect_uri", "/callback")),
        ("token response".into(), replaced("response_type", "token")),
        (
            "plain method".into(),
            replaced("code_challenge_method", "plain"),
        ),
        (
            "short challenge".into(),
            replaced(
                "code_challenge",
                "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-c",
            ),
        ),
        (
            "padded challenge".into(),
            replaced(
                "code_challenge",
                "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-c=",
            ),
        ),
        ("empty state".into(), replaced("state", "")),
    ];
    for (name, _) in request() {
        let mut query = request();
        query.retain(|(field, _)| *field != name);
        cases.push((format!("without {name}"), query));
    }
    let mut twice = request();
    twice.push(("redirect_uri", "https://evil.example.test/callback"));
    cases.push(("redirect twice".into(), twice));

    for (case, query) in &cases {
        let refused = page(&api, query).await;
        assert_eq!(
            refused.status,
            StatusCode::BAD_REQUEST,
            "{case}: {refused:?}"
        );
        let html = served_page(&refused, POLICY);
        assert!(tags(&html, "form").is_empty(), "{case}: {html}");
        assert!(!html.contains("evil.example.test"), "{case}: {html}");

        let fields: Vec<(String, String)> = query
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();
        let posted = submit(
            &api,
            &fields,
            &[("username", OWNER_USERNAME), ("password", PASSWORD)],
        )
        .await;
        assert_eq!(posted.status, StatusCode::BAD_REQUEST, "{case}: {posted:?}");
        served_page(&posted, POLICY);
    }
    assert_eq!(count(&server, "authorization_codes"), "0");
    assert_eq!(
        server.sql("select count(*) from audit_events where action = 'session.login'"),
        "0"
    );

    let unset = started(None).await;
    let refused = page(&unset.api(), &request()).await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{refused:?}");
    served_page(&refused, POLICY);
}

#[tokio::test]
async fn a_refused_login_shows_the_same_page_and_counts_toward_the_lock() {
    let server = listed().await;
    let api = server.api();
    let fields = login_form(&body(&page(&api, &request()).await));

    let refused_page = |response: Response| {
        assert_eq!(response.status, StatusCode::UNAUTHORIZED, "{response:?}");
        let html = served_page(&response, LOGIN_POLICY);
        assert_eq!(login_form(&html), expected_fields());
        html
    };
    let wrong = refused_page(
        submit(
            &api,
            &fields,
            &[("username", OWNER_USERNAME), ("password", "wrong password")],
        )
        .await,
    );
    let username = tags(&wrong, "input")
        .into_iter()
        .find(|tag| attribute(tag, "name").as_deref() == Some("username"))
        .and_then(|tag| attribute(tag, "value"));
    assert_eq!(username.as_deref(), Some(OWNER_USERNAME));
    let unknown = refused_page(
        submit(
            &api,
            &fields,
            &[("username", "nobody"), ("password", PASSWORD)],
        )
        .await,
    );
    assert_eq!(unknown.replace("nobody", OWNER_USERNAME), wrong);
    assert_eq!(
        server.sql(&format!(
            "select failed_logins from users where id = {OWNER}"
        )),
        "1"
    );

    for _ in 0..4 {
        refused_page(
            submit(
                &api,
                &fields,
                &[("username", "OWNER"), ("password", "wrong password")],
            )
            .await,
        );
    }
    let locked = refused_page(
        submit(
            &api,
            &fields,
            &[("username", OWNER_USERNAME), ("password", PASSWORD)],
        )
        .await,
    );
    assert_eq!(locked, wrong);
    assert_eq!(count(&server, "authorization_codes"), "0");

    server.sql(&format!(
        "update users set locked_until = clock_timestamp() where id = {OWNER}"
    ));
    let code = redirected_code(
        &submit(
            &api,
            &fields,
            &[("username", "Owner"), ("password", PASSWORD)],
        )
        .await,
    );
    pair(&exchanged(&api, &code).await, DAY);
}

#[tokio::test]
async fn a_device_cookie_lets_the_owner_through_the_login_page_while_locked() {
    let server = listed().await;
    let api = server.api();
    let fields = login_form(&body(&page(&api, &request()).await));
    let owner = [("username", OWNER_USERNAME), ("password", PASSWORD)];
    let wrong = [("username", OWNER_USERNAME), ("password", "wrong password")];
    let first = submit(&api, &fields, &owner).await;
    let device = device_cookie(&first);
    redirected_code(&first);

    for _ in 0..5 {
        let refused = submit(&api, &fields, &wrong).await;
        assert_eq!(refused.status, StatusCode::UNAUTHORIZED, "{refused:?}");
    }
    let locked = submit(&api, &fields, &owner).await;
    assert_eq!(locked.status, StatusCode::UNAUTHORIZED, "{locked:?}");
    served_page(&locked, LOGIN_POLICY);

    let mut form: Vec<(&str, &str)> = fields
        .iter()
        .map(|(name, value)| (name.as_str(), value.as_str()))
        .collect();
    form.extend_from_slice(&wrong);
    let trusted_wrong = with_device(api.post(AUTHORIZE).form(&form), &device)
        .send()
        .await;
    assert_eq!(trusted_wrong.status, StatusCode::UNAUTHORIZED);
    assert_eq!(served_page(&trusted_wrong, LOGIN_POLICY), body(&locked));
    assert_eq!(
        server.sql(&format!(
            "select failures from trusted_devices where token_hash = sha256('{device}'::bytea)"
        )),
        "1"
    );

    form.truncate(fields.len());
    form.extend_from_slice(&owner);
    let through = with_device(api.post(AUTHORIZE).form(&form), &device)
        .send()
        .await;
    assert_eq!(device_cookie(&through), device);
    let code = redirected_code(&through);
    pair(&exchanged(&api, &code).await, DAY);
    assert_eq!(
        server.sql(&format!(
            "select locked_until > now() from users where id = {OWNER}"
        )),
        "t"
    );
}

#[tokio::test]
async fn every_refused_exchange_answers_alike() {
    let server = listed().await;
    let api = server.api();
    let code = authorized(&api, false).await;
    let grant_refused = Fixture::global(&server, "auth.token.invalid-grant");
    let other_verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXl";
    let unknown = format!("xoc{}", "0".repeat(64));
    for form in [
        grant(&code, other_verifier, REDIRECT),
        grant(&code, VERIFIER, "https://ui.example.test/other"),
        grant(&code, VERIFIER, "https://other-ui.example.test/callback"),
        grant(&unknown, VERIFIER, REDIRECT),
        grant("not-a-code", VERIFIER, REDIRECT),
        grant(&code, "short", REDIRECT),
    ] {
        invalid_grant(&grant_refused, &exchange(&api, &form).await);
    }
    assert_eq!(count(&server, "sessions"), "0");

    let (first, _) = pair(&exchanged(&api, &code).await, DAY);
    assert_eq!(reads(&api, &first).await, StatusCode::OK);
    invalid_grant(&grant_refused, &exchanged(&api, &code).await);
    assert_eq!(reads(&api, &first).await, StatusCode::UNAUTHORIZED);
    assert_eq!(
        server.sql(
            "select count(*) from audit_events \
             where action = 'session.reuse' and outcome = 'denied'"
        ),
        "1"
    );

    let expired = authorized(&api, false).await;
    server.sql(
        "update authorization_codes set expires_at = expires_at - interval '61 seconds' \
         where session_id is null",
    );
    invalid_grant(&grant_refused, &exchanged(&api, &expired).await);

    let changed = authorized(&api, false).await;
    set_password(&server, OWNER_USERNAME, PASSWORD).await;
    invalid_grant(&grant_refused, &exchanged(&api, &changed).await);

    let disabled = authorized(&api, false).await;
    server.sql(&format!(
        "update users set disabled_at = now() where id = {OWNER}"
    ));
    invalid_grant(&grant_refused, &exchanged(&api, &disabled).await);
    assert_eq!(
        server.sql("select count(*) from sessions where revoked_at is null"),
        "0"
    );

    for (form, error) in [
        (
            vec![("grant_type", "password"), ("code", code.as_str())],
            "unsupported_grant_type",
        ),
        (
            vec![
                ("grant_type", "authorization_code"),
                ("code", code.as_str()),
            ],
            "invalid_request",
        ),
        (
            vec![
                ("grant_type", "authorization_code"),
                ("code", &code),
                ("code", &code),
                ("code_verifier", VERIFIER),
                ("redirect_uri", REDIRECT),
            ],
            "invalid_request",
        ),
    ] {
        let refused = exchange(&api, &form).await;
        assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{refused:?}");
        assert_eq!(refused.json(), json!({"error": error}));
    }
}

#[tokio::test]
async fn an_invited_person_sets_a_password_on_the_accept_page_and_logs_in() {
    let server = listed().await;
    let api = server.api();
    let run = server
        .run([
            "user",
            "invite",
            "--username",
            "alice",
            "--display-name",
            "Alice",
        ])
        .await;
    assert!(run.status.success(), "{}", run.log);
    let link = run
        .log
        .lines()
        .find_map(|line| line.strip_prefix("link: "))
        .unwrap_or_else(|| panic!("{}", run.log));
    assert!(!run.log.contains("token: "), "{}", run.log);
    let (path, token) = link.split_once('#').expect("fragment");
    assert_eq!(path, ACCEPT);
    assert!(token.starts_with("xoi") && token.len() == 67, "{token}");

    let shown = api.get(path).send().await;
    assert_eq!(shown.status, StatusCode::OK, "{shown:?}");
    let html = served_page(&shown, POLICY);
    assert_eq!(tags(&html, "script").len(), 1, "{html}");
    let inputs = tags(&html, "input");
    assert!(!inputs.is_empty(), "{html}");
    for input in inputs {
        assert_eq!(
            attribute(input, "type").as_deref(),
            Some("password"),
            "{input}"
        );
        assert_eq!(
            attribute(input, "autocomplete").as_deref(),
            Some("new-password")
        );
        let id = attribute(input, "id").expect("input id");
        assert!(html.contains(&format!("<label for=\"{id}\">")), "{html}");
    }
    assets_are_served(&api, &html).await;

    let accepted = api
        .post(ACCEPT)
        .json(&json!({"token": token, "password": PASSWORD}))
        .send()
        .await;
    assert_eq!(accepted.status, StatusCode::NO_CONTENT, "{accepted:?}");

    let fields = login_form(&body(&page(&api, &request()).await));
    let code = redirected_code(
        &submit(
            &api,
            &fields,
            &[("username", "Alice"), ("password", PASSWORD)],
        )
        .await,
    );
    let (access, _) = pair(&exchanged(&api, &code).await, DAY);
    let alice = server.sql("select id from users where username = 'alice'");
    let read = api
        .get(&format!("/users/{alice}/items"))
        .bearer(&access)
        .send()
        .await;
    assert_eq!(read.status, StatusCode::OK, "{read:?}");
}

fn upgrade(server: &Server<'_>, origin: &str) -> u16 {
    let address = server.address();
    let mut stream = TcpStream::connect(&address).expect("connect to xotero");
    stream
        .set_read_timeout(Some(Duration::from_secs(10)))
        .expect("read timeout");
    let request = format!(
        "GET /xotero/web/stream HTTP/1.1\r\nHost: {address}\r\nUpgrade: websocket\r\n\
         Connection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\
         Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nOrigin: {origin}\r\n\r\n"
    );
    stream
        .write_all(request.as_bytes())
        .expect("send handshake");
    let mut head = [0u8; 12];
    stream.read_exact(&mut head).expect("status line");
    std::str::from_utf8(&head[9..12])
        .expect("ASCII status")
        .parse()
        .expect("numeric status")
}

#[tokio::test]
async fn the_stream_admits_its_own_and_listed_origins() {
    let config = ServerConfig {
        streaming: true,
        ui_origins: Some(UI.to_owned()),
        ..ServerConfig::new(Keys::None)
    };
    let server = Server::start(Services::shared().await, config)
        .await
        .expect("server starts");

    assert_eq!(upgrade(&server, UI), 101);
    assert_eq!(upgrade(&server, OTHER_UI), 403);
    assert_eq!(upgrade(&server, &server.public_url()), 101);
}
