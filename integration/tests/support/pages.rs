use reqwest::StatusCode;

use super::api::{Api, Response};

fn unescape(value: &str) -> String {
    value
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&amp;", "&")
}

pub fn attribute(tag: &str, name: &str) -> Option<String> {
    let start = tag.find(&format!(" {name}=\""))? + name.len() + 3;
    let end = tag[start..].find('"')? + start;
    Some(unescape(&tag[start..end]))
}

pub fn tags<'a>(html: &'a str, name: &str) -> Vec<&'a str> {
    html.match_indices(&format!("<{name}"))
        .map(|(start, _)| &html[start..start + html[start..].find('>').expect("tag ends")])
        .collect()
}

pub fn body(response: &Response) -> String {
    String::from_utf8(response.body.clone()).expect("UTF-8 page")
}

pub fn served_page(response: &Response, policy: &str) -> String {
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

pub async fn assets_are_served(api: &Api, html: &str) {
    for (tag, name, content_type) in [
        ("link", "href", "text/css; charset=utf-8"),
        ("script", "src", "text/javascript; charset=utf-8"),
    ] {
        for found in tags(html, tag) {
            let path = attribute(found, name).expect("asset path");
            let asset = api.get(&path).send().await;
            assert_eq!(asset.status, StatusCode::OK, "{path}: {asset:?}");
            assert_eq!(asset.header("content-type"), Some(content_type), "{path}");
            assert_eq!(asset.header("cache-control"), Some("no-store"), "{path}");
            assert_eq!(asset.header("referrer-policy"), Some("no-referrer"));
            assert_eq!(asset.header("x-content-type-options"), Some("nosniff"));
            assert_eq!(asset.header("set-cookie"), None);
            assert!(!asset.body.is_empty(), "{path}");
        }
    }
}
