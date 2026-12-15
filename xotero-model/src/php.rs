use serde_json::Value;

pub(crate) const PHP_TRIM: &[char] = &[' ', '\t', '\n', '\r', '\0', '\x0b'];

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
