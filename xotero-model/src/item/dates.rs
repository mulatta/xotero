use serde_json::Value;

use super::Facts;
use crate::php::{is_sql_date, is_sql_date_time, php_string, sql_to_iso};
use crate::validation::{item_date, unexpected, Place, Rejection};

pub(super) struct AccessDate;

impl AccessDate {
    pub(super) fn parse(value: &Value) -> Result<(), Rejection> {
        unexpected(value, || Place::Property("accessDate".into()))?;
        let valid = match value {
            Value::Bool(true) => true,
            Value::String(date) => {
                date.is_empty()
                    || date == "CURRENT_TIMESTAMP"
                    || is_sql_date(date)
                    || is_sql_date_time(date)
                    || date.as_bytes().get(10) == Some(&b'T') && item_date(date).is_some()
            }
            _ => false,
        };
        if valid {
            return Ok(());
        }
        Err(Rejection::Input(format!(
            "'accessDate' must be in ISO 8601 or UTC 'YYYY-MM-DD[ hh:mm:ss]' format or \
             'CURRENT_TIMESTAMP' ({})",
            php_string(value)
        )))
    }
}

pub(super) fn date_time(text: &str) -> Option<String> {
    item_date(text).or_else(|| {
        text.strip_suffix('\n')
            .filter(|date| is_sql_date_time(date))
            .and_then(item_date)
    })
}

impl Facts<'_> {
    pub(super) fn stored_access_date(&self, sent: &Value, text: String) -> String {
        if *sent == Value::Bool(true) || text == "CURRENT_TIMESTAMP" {
            return self.now.to_owned();
        }
        if text.as_bytes().get(10) == Some(&b'T') {
            if let Some(date) = item_date(&text) {
                return date;
            }
        }
        sql_to_iso(&text)
    }
}
