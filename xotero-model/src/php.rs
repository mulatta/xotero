use serde_json::Value;

pub(crate) const PHP_TRIM: &[char] = &[' ', '\t', '\n', '\r', '\0', '\x0b'];
const PCRE_SPACE: &[char] = &[' ', '\t', '\n', '\x0b', '\x0c', '\r'];
const MAX_NOTE_TITLE: usize = 79;

pub(crate) fn isset(value: Option<&Value>) -> bool {
    value.is_some_and(|value| !value.is_null())
}

pub(crate) fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(text) => !text.is_empty() && text != "0",
        Value::Array(values) => !values.is_empty(),
        Value::Object(_) => true,
    }
}

pub(crate) fn gettype(value: &Value) -> &'static str {
    match value {
        Value::Null => "NULL",
        Value::Bool(_) => "boolean",
        Value::Number(number) if number.is_i64() => "integer",
        Value::Number(_) => "double",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

pub(crate) fn php_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Number(number) if number.is_i64() => number.to_string(),
        Value::Number(number) => php_float(number.as_f64().unwrap_or_default()),
        Value::Bool(true) => "1".into(),
        Value::Bool(false) | Value::Null => String::new(),
        Value::Array(_) => "Array".into(),
        Value::Object(_) => "Object".into(),
    }
}

/// PHP casts a float to a string with `precision` 14 in `%G` form (`zend_gcvt`).
pub(crate) fn php_float(value: f64) -> String {
    const PRECISION: i32 = 14;
    if value == 0.0 {
        return if value.is_sign_negative() { "-0" } else { "0" }.into();
    }
    let scientific = format!("{:.*e}", PRECISION as usize - 1, value.abs());
    let (mantissa, exponent) = scientific.split_once('e').unwrap_or((&scientific, "0"));
    let digits = mantissa.replace('.', "");
    let digits = digits.trim_end_matches('0');
    let point = exponent.parse::<i32>().unwrap_or_default() + 1;
    let sign = if value < 0.0 { "-" } else { "" };
    let body = if !(-3..=PRECISION).contains(&point) {
        let (first, rest) = digits.split_at(1);
        let rest = if rest.is_empty() { "0" } else { rest };
        let exponent = point - 1;
        let exponent_sign = if exponent < 0 { '-' } else { '+' };
        format!("{first}.{rest}E{exponent_sign}{}", exponent.abs())
    } else if point <= 0 {
        format!("0.{}{digits}", "0".repeat(point.unsigned_abs() as usize))
    } else {
        let point = point as usize;
        match digits.get(point..) {
            Some(fraction) if !fraction.is_empty() => format!("{}.{fraction}", &digits[..point]),
            _ => format!("{digits:0<point$}"),
        }
    };
    format!("{sign}{body}")
}

/// A PCRE `$` without the `D` modifier also matches before one final newline.
pub(crate) fn pcre_subject(text: &str) -> &str {
    text.strip_suffix('\n').unwrap_or(text)
}

pub(crate) fn php_int(value: &Value) -> i64 {
    match value {
        Value::Number(number) => number
            .as_i64()
            .unwrap_or_else(|| number.as_f64().unwrap_or_default() as i64),
        Value::String(text) => {
            let text = text.trim_matches(PCRE_SPACE);
            text.parse::<i64>()
                .unwrap_or_else(|_| text.parse::<f64>().unwrap_or_default() as i64)
        }
        Value::Bool(true) => 1,
        _ => 0,
    }
}

pub(crate) fn sql_to_iso(text: &str) -> String {
    let bytes = text.as_bytes();
    let digits = |from: usize, to: usize| {
        bytes
            .get(from..to)
            .is_some_and(|part| part.iter().all(u8::is_ascii_digit))
    };
    let dated = digits(0, 4)
        && bytes.get(4) == Some(&b'-')
        && digits(5, 7)
        && bytes.get(7) == Some(&b'-')
        && digits(8, 10);
    if !dated {
        return String::new();
    }
    let mut date = text[..4].to_owned();
    if &text[5..7] != "00" {
        date.push_str(&text[4..7]);
        if &text[8..10] != "00" {
            date.push_str(&text[7..10]);
        }
    }
    let time = String::from_utf8_lossy(bytes.get(11..).unwrap_or_default());
    if !time.is_empty() && time != "0" {
        date.push('T');
        date.push_str(&time);
        date.push('Z');
    }
    date
}

pub(crate) fn scalar(value: &Value) -> bool {
    matches!(value, Value::Bool(_) | Value::Number(_) | Value::String(_))
}

pub(crate) fn numeric(value: &Value) -> bool {
    match value {
        Value::Number(_) => true,
        Value::String(text) => numeric_text(text),
        _ => false,
    }
}

fn numeric_text(text: &str) -> bool {
    let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    let text = text.trim_matches(PCRE_SPACE);
    let text = text.strip_prefix(['+', '-']).unwrap_or(text);
    let (mantissa, exponent) = match text.split_once(['e', 'E']) {
        Some((mantissa, exponent)) => (mantissa, Some(exponent)),
        None => (text, None),
    };
    let mantissa = match mantissa.split_once('.') {
        Some(("", "")) => false,
        Some((whole, fraction)) => {
            (whole.is_empty() || digits(whole)) && (fraction.is_empty() || digits(fraction))
        }
        None => digits(mantissa),
    };
    mantissa
        && exponent
            .is_none_or(|exponent| digits(exponent.strip_prefix(['+', '-']).unwrap_or(exponent)))
}

/// `Zotero_Utilities::unicodeTrim` strips `[\pZ\pC]`; unassigned code points (`Cn`) are not known here.
pub(crate) fn unicode_trim(text: &str) -> &str {
    text.trim_matches(|c: char| {
        c.is_control()
            || matches!(
                c,
                '\u{20}'
                    | '\u{a0}'
                    | '\u{ad}'
                    | '\u{600}'..='\u{605}'
                    | '\u{61c}'
                    | '\u{6dd}'
                    | '\u{70f}'
                    | '\u{890}'..='\u{891}'
                    | '\u{8e2}'
                    | '\u{1680}'
                    | '\u{180e}'
                    | '\u{2000}'..='\u{200f}'
                    | '\u{2028}'..='\u{202f}'
                    | '\u{205f}'..='\u{206f}'
                    | '\u{3000}'
                    | '\u{e000}'..='\u{f8ff}'
                    | '\u{feff}'
                    | '\u{fff9}'..='\u{fffb}'
                    | '\u{110bd}'
                    | '\u{110cd}'
                    | '\u{13430}'..='\u{1343f}'
                    | '\u{1bca0}'..='\u{1bca3}'
                    | '\u{1d173}'..='\u{1d17a}'
                    | '\u{e0001}'
                    | '\u{e0020}'..='\u{e007f}'
                    | '\u{f0000}'..='\u{ffffd}'
                    | '\u{100000}'..='\u{10fffd}'
            )
    })
}

fn two_digits(bytes: &[u8], valid: impl Fn(u8, u8) -> bool) -> bool {
    matches!(bytes, [first, second] if first.is_ascii_digit() && second.is_ascii_digit() && valid(*first, *second))
}

pub(crate) fn is_sql_date(text: &str) -> bool {
    sql_date(pcre_subject(text))
}

fn sql_date(text: &str) -> bool {
    let text = text.strip_prefix('-').unwrap_or(text);
    let bytes = text.as_bytes();
    bytes.len() == 10
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && two_digits(&bytes[5..7], |first, second| {
            first == b'0' && second != b'0' || first == b'1' && second <= b'2'
        })
        && bytes[7] == b'-'
        && two_digits(&bytes[8..10], |first, second| {
            first == b'0' && second != b'0'
                || matches!(first, b'1' | b'2')
                || first == b'3' && second <= b'1'
        })
}

pub(crate) fn is_sql_date_time(text: &str) -> bool {
    let Some((date, time)) = pcre_subject(text).split_once(' ') else {
        return false;
    };
    let bytes = time.as_bytes();
    sql_date(date)
        && bytes.len() == 8
        && two_digits(&bytes[..2], |first, second| {
            first <= b'1' || first == b'2' && second <= b'3'
        })
        && bytes[2] == b':'
        && two_digits(&bytes[3..5], |first, _| first <= b'5')
        && bytes[5] == b':'
        && two_digits(&bytes[6..], |first, _| first <= b'5')
}

pub(crate) fn note_excerpt(note: &str) -> String {
    let note = note.trim_matches(PHP_TRIM);
    let head: String = note.chars().take(MAX_NOTE_TITLE * 5).collect();
    let text = decode_entities(&strip_tags(&head));
    let excerpt = trim_note(&collapse_space(cut_bytes(&text, MAX_NOTE_TITLE)));
    if !excerpt.is_empty() {
        return excerpt;
    }
    let head: String = note.chars().take(MAX_NOTE_TITLE).collect();
    trim_note(&decode_entities(&collapse_space(&head)))
}

fn trim_note(text: &str) -> String {
    text.trim_matches(|c| PHP_TRIM.contains(&c) || c == '\u{a0}')
        .to_owned()
}

fn cut_bytes(text: &str, max: usize) -> &str {
    let mut end = text.len().min(max);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

fn collapse_space(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut space = false;
    for c in text.chars() {
        if PCRE_SPACE.contains(&c) {
            space = true;
            continue;
        }
        if space {
            out.push(' ');
            space = false;
        }
        out.push(c);
    }
    if space {
        out.push(' ');
    }
    out
}

fn strip_tags(html: &str) -> String {
    let html = html.replace("</p><p>", "</p>\n<p>");
    let mut out = String::with_capacity(html.len());
    let mut in_tag = false;
    for c in html.chars() {
        match c {
            '<' => in_tag = true,
            '>' if in_tag => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out
}

fn decode_entities(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        rest = &rest[start..];
        let decoded = rest.find(';').and_then(|end| {
            let entity = &rest[1..end];
            let c = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "nbsp" => Some('\u{a0}'),
                _ => entity
                    .strip_prefix("#x")
                    .or_else(|| entity.strip_prefix("#X"))
                    .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                    .or_else(|| entity.strip_prefix('#').and_then(|dec| dec.parse().ok()))
                    .and_then(char::from_u32),
            }?;
            Some((c, end + 1))
        });
        match decoded {
            Some((c, length)) => {
                out.push(c);
                rest = &rest[length..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}
