use serde_json::Value;
use time::{Date, Month};

use super::Facts;
use crate::php::{is_sql_date, is_sql_date_time, pcre_subject, php_string, sql_to_iso};
use crate::validation::{item_date, unexpected, Place, Rejection};

pub(super) struct AccessDate;

impl AccessDate {
    pub(super) fn parse(value: &Value) -> Result<(), Rejection> {
        unexpected(value, || Place::Property("accessDate".into()))?;
        match value {
            Value::Bool(true) => Ok(()),
            Value::String(date) if date.is_empty() || date == "CURRENT_TIMESTAMP" => Ok(()),
            Value::String(date) if is_sql_date(date) || is_sql_date_time(date) => {
                if names_a_calendar_date(pcre_subject(date)) {
                    Ok(())
                } else {
                    Err(Rejection::ImpossibleAccessDate(date.clone()))
                }
            }
            Value::String(date)
                if date.as_bytes().get(10) == Some(&b'T') && item_date(date).is_some() =>
            {
                Ok(())
            }
            _ => Err(Rejection::InvalidAccessDate(php_string(value))),
        }
    }
}

fn names_a_calendar_date(date: &str) -> bool {
    let (sign, unsigned) = match date.strip_prefix('-') {
        Some(unsigned) => (-1, unsigned),
        None => (1, date),
    };
    let year: i32 = unsigned[..4].parse().unwrap_or_default();
    let month: u8 = unsigned[5..7].parse().unwrap_or_default();
    let day: u8 = unsigned[8..10].parse().unwrap_or_default();
    Month::try_from(month)
        .and_then(|month| Date::from_calendar_date(sign * year, month, day))
        .is_ok()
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
