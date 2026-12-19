use axum::http::HeaderMap;

pub(crate) fn singleton<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut values = headers.get_all(name).iter();
    let value = values.next()?.to_str().ok().filter(|v| !v.is_empty())?;
    values.next().is_none().then_some(value)
}

pub(crate) fn header_value(text: &str) -> axum::http::HeaderValue {
    text.parse()
        .unwrap_or_else(|_| axum::http::HeaderValue::from_static(""))
}
