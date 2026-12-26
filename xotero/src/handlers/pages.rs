use std::collections::HashMap;

use axum::{
    body::Bytes,
    extract::{RawQuery, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};

use crate::config::{Config, RedirectUri};
use crate::domain::{AuthorizationCode, CodeChallenge, DeviceToken};
use crate::error::{internal_error, server_error};
use crate::handlers::auth::{self, form_fields};
use crate::http::routes::{self, Id};
use crate::store::{self, Holder};
use crate::AppState;

pub(crate) const AUTHORIZE_PATH: &str = routes::path(Id::AuthorizePage);
pub(crate) const STYLE_PATH: &str = routes::path(Id::Style);
pub(crate) const ACCOUNT_PATH: &str = routes::path(Id::AccountPage);

const STYLE: &str = include_str!("pages/style.css");
const ACCEPT_PAGE: &str = include_str!("pages/accept.html");
const ACCEPT_SCRIPT: &str = include_str!("pages/accept.js");
const ACCOUNT_PAGE: &str = include_str!("pages/account.html");
const ACCOUNT_SCRIPT: &str = include_str!("pages/account.js");

const HTML: &str = "text/html; charset=utf-8";

struct Authorization {
    redirect: RedirectUri,
    challenge: CodeChallenge,
    state: String,
}

fn authorization(config: &Config, fields: &HashMap<String, String>) -> Option<Authorization> {
    let field = |name: &str| fields.get(name).map(String::as_str);
    if field("response_type")? != "code" || field("code_challenge_method")? != "S256" {
        return None;
    }
    let state = field("state").filter(|state| !state.is_empty())?;
    Some(Authorization {
        redirect: config.redirect_uri(field("redirect_uri")?)?,
        challenge: CodeChallenge::parse(field("code_challenge")?)?,
        state: state.to_owned(),
    })
}

fn escape(value: &str) -> String {
    let mut escaped = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            other => escaped.push(other),
        }
    }
    escaped
}

fn policy(form_action: &str) -> String {
    format!(
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; \
         form-action {form_action}; frame-ancestors 'none'; base-uri 'none'"
    )
}

fn guarded(status: StatusCode, headers: Vec<(HeaderName, String)>, body: String) -> Response {
    let mut response = (status, body).into_response();
    let fixed = [
        (header::CACHE_CONTROL, "no-store"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
    ];
    for (name, value) in fixed {
        response
            .headers_mut()
            .insert(name, HeaderValue::from_static(value));
    }
    for (name, value) in headers {
        let Ok(value) = HeaderValue::from_str(&value) else {
            return internal_error("a value that is no header");
        };
        response.headers_mut().insert(name, value);
    }
    response
}

fn html(status: StatusCode, form_action: &str, body: String) -> Response {
    guarded(
        status,
        vec![
            (header::CONTENT_TYPE, HTML.to_owned()),
            (header::CONTENT_SECURITY_POLICY, policy(form_action)),
        ],
        body,
    )
}

fn document(title: &str, main: &str) -> String {
    format!(
        "<!DOCTYPE html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         <title>{title}</title>\n<link rel=\"stylesheet\" href=\"{STYLE_PATH}\">\n\
         </head>\n<body>\n<main>\n{main}</main>\n</body>\n</html>\n"
    )
}

fn unusable() -> Response {
    html(
        StatusCode::BAD_REQUEST,
        "'self'",
        document(
            "Sign-in link not accepted",
            "<h1>This sign-in link does not work</h1>\n\
             <p>The application that sent you here made a request xotero does not accept. \
             Go back to the application and start the sign-in again.</p>\n",
        ),
    )
}

enum Attempt {
    Fresh,
    Refused,
    Unchecked,
}

fn login_page(
    attempt: Attempt,
    authorization: &Authorization,
    username: &str,
    remember: bool,
) -> Response {
    let hidden = [
        ("response_type", "code"),
        ("redirect_uri", authorization.redirect.as_str()),
        ("code_challenge", authorization.challenge.as_str()),
        ("code_challenge_method", "S256"),
        ("state", authorization.state.as_str()),
    ]
    .iter()
    .map(|(name, value)| {
        format!(
            "<input type=\"hidden\" name=\"{name}\" value=\"{}\">\n",
            escape(value)
        )
    })
    .collect::<String>();
    let (status, alert) = match attempt {
        Attempt::Fresh => (StatusCode::OK, ""),
        Attempt::Refused => (
            StatusCode::UNAUTHORIZED,
            "<p class=\"error\" role=\"alert\">The sign-in did not work. \
             Check the username and password and try again.</p>\n",
        ),
        Attempt::Unchecked => (
            StatusCode::SERVICE_UNAVAILABLE,
            "<p class=\"error\" role=\"alert\">The sign-in was not checked. \
             Try again in a moment.</p>\n",
        ),
    };
    let choice = if authorization.redirect.may_store_a_copy() {
        let checked = if remember { " checked" } else { "" };
        format!(
            "<p class=\"choice\"><input id=\"remember\" name=\"remember\" type=\"checkbox\" \
             aria-describedby=\"about-remember\"{checked}>\n\
             <label for=\"remember\">Remember this device</label></p>\n\
             <p id=\"about-remember\">With this box, the browser keeps a copy of your libraries \
             and you stay signed in for 30 days. Anyone who can use this browser profile or \
             this computer account can read the copy. xotero does not encrypt it. Without the \
             box, nothing is stored on this device.</p>\n"
        )
    } else {
        String::new()
    };
    let main = format!(
        "<h1>Sign in to xotero</h1>\n\
         <p>After you sign in, xotero sends you back to {origin}.</p>\n\
         {alert}\
         <form method=\"post\" action=\"{AUTHORIZE_PATH}\">\n\
         {hidden}\
         <label for=\"username\">Username</label>\n\
         <input id=\"username\" name=\"username\" type=\"text\" autocomplete=\"username\" \
         autocapitalize=\"none\" spellcheck=\"false\" required value=\"{username}\">\n\
         <label for=\"password\">Password</label>\n\
         <input id=\"password\" name=\"password\" type=\"password\" \
         autocomplete=\"current-password\" required>\n\
         {choice}\
         <button type=\"submit\">Sign in</button>\n\
         </form>\n",
        origin = escape(authorization.redirect.origin()),
        username = escape(username),
    );
    let mut page = html(
        status,
        &format!("'self' {}", authorization.redirect.origin()),
        document("Sign in to xotero", &main),
    );
    if let Attempt::Unchecked = attempt {
        page.headers_mut()
            .insert(header::RETRY_AFTER, auth::VERIFIER_WAIT.as_secs().into());
    }
    page
}

pub(crate) async fn authorize(
    State(state): State<AppState>,
    RawQuery(query): RawQuery,
) -> Response {
    let Some(authorization) = form_fields(query.unwrap_or_default().as_bytes())
        .and_then(|fields| authorization(&state.config, &fields))
    else {
        return unusable();
    };
    login_page(Attempt::Fresh, &authorization, "", false)
}

fn returned(authorization: &Authorization, code: &AuthorizationCode) -> Response {
    let Ok(query) = serde_urlencoded::to_string([
        ("code", code.as_str()),
        ("state", authorization.state.as_str()),
    ]) else {
        return internal_error("no query for the redirect");
    };
    let target = authorization.redirect.as_str();
    let separator = if target.contains('?') { '&' } else { '?' };
    guarded(
        StatusCode::SEE_OTHER,
        vec![(header::LOCATION, format!("{target}{separator}{query}"))],
        String::new(),
    )
}

pub(crate) async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let Some((authorization, mut fields)) = form_fields(&body).and_then(|fields| {
        authorization(&state.config, &fields).map(|authorization| (authorization, fields))
    }) else {
        return unusable();
    };
    let remember = match fields.get("remember").map(String::as_str) {
        None => false,
        Some("on") => authorization.redirect.may_store_a_copy(),
        Some(_) => return unusable(),
    };
    let username = fields.remove("username").unwrap_or_default();
    let candidate = fields.remove("password").unwrap_or_default();
    let Some(verifier) = auth::Verifier::acquire().await else {
        return login_page(Attempt::Unchecked, &authorization, &username, remember);
    };
    let (Ok(code), Ok(fresh)) = (AuthorizationCode::issue(), DeviceToken::issue()) else {
        return internal_error("no random bytes");
    };
    let presented = auth::presented_device(&headers);
    let grant = store::CodeGrant {
        code: &code,
        redirect_uri: authorization.redirect.as_str(),
        challenge: &authorization.challenge,
    };
    match store::authorize_login(
        state.store.on(Holder::Anonymous),
        &username,
        remember,
        grant,
        store::Device {
            presented: presented.as_ref(),
            fresh: &fresh,
        },
        |stored| async move { verifier.matches(candidate, stored).await },
    )
    .await
    {
        Ok(Some(device)) => auth::trusted(returned(&authorization, &code), device),
        Ok(None) => login_page(Attempt::Refused, &authorization, &username, remember),
        Err(error) => server_error("authorize login", &error),
    }
}

pub(crate) async fn accept() -> Response {
    html(StatusCode::OK, "'self'", ACCEPT_PAGE.to_owned())
}

pub(crate) async fn account() -> Response {
    html(StatusCode::OK, "'none'", ACCOUNT_PAGE.to_owned())
}

fn asset(content_type: &str, body: &str) -> Response {
    guarded(
        StatusCode::OK,
        vec![(header::CONTENT_TYPE, content_type.to_owned())],
        body.to_owned(),
    )
}

pub(crate) async fn style() -> Response {
    asset("text/css; charset=utf-8", STYLE)
}

pub(crate) async fn accept_script() -> Response {
    asset("text/javascript; charset=utf-8", ACCEPT_SCRIPT)
}

pub(crate) async fn account_script() -> Response {
    asset("text/javascript; charset=utf-8", ACCOUNT_SCRIPT)
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn text(response: Response) -> String {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        String::from_utf8(bytes.to_vec()).unwrap()
    }

    #[tokio::test]
    async fn the_pages_use_the_words_of_the_client() {
        let origin = "https://ui.example.test".to_owned();
        let authorization = Authorization {
            redirect: crate::config::redirect_uri(std::slice::from_ref(&origin), &origin).unwrap(),
            challenge: CodeChallenge::parse("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM").unwrap(),
            state: "s".to_owned(),
        };
        let mut pages = vec![text(unusable()).await];
        for attempt in [Attempt::Fresh, Attempt::Refused, Attempt::Unchecked] {
            pages.push(text(login_page(attempt, &authorization, "", false)).await);
        }
        for page in [ACCEPT_PAGE, ACCEPT_SCRIPT, ACCOUNT_PAGE, ACCOUNT_SCRIPT] {
            pages.push(page.to_owned());
        }
        for (word, of_the_client) in [
            ("log in", "sign in"),
            ("logged in", "signed in"),
            ("login", "sign-in"),
            ("log out", "sign out"),
            ("logged out", "signed out"),
            ("logout", "sign out"),
            ("personal library", "my library"),
            ("edits", "changes"),
            ("deleted permanently", "deleted for good"),
            ("delete permanently", "delete for good"),
            ("permanent deletion", "deletion for good"),
            ("all items", "entries"),
            ("items in", "entries"),
            ("add a web address", "a link"),
            ("load the page again", "reload the page"),
        ] {
            for page in &pages {
                let read = page
                    .to_lowercase()
                    .replace("&nbsp;", " ")
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
                    .replace(routes::path(Id::Login), "")
                    .replace(routes::path(Id::Logout), "");
                let whole = |at: usize| {
                    let letter = |c: char| c.is_ascii_alphabetic();
                    !read[..at].ends_with(letter) && !read[at + word.len()..].starts_with(letter)
                };
                assert!(
                    !read.match_indices(word).any(|(at, _)| whole(at)),
                    "a page says {word:?}, and the client says {of_the_client:?}: {page}"
                );
            }
        }
    }
}
