use std::fmt::Write;

use super::model::{Home, Millis, PAGE_BYTES, PAGE_ENTRIES, PURGED};
use crate::domain::{CommandId, Epoch, RecordId, UserId};

pub struct Row {
    pub number: i64,
    pub record: RecordId,
    pub home: Home,
    pub command: CommandId,
    pub account: UserId,
    pub changed: Millis,
    pub field: String,
    pub value: Option<String>,
}

struct Entry {
    number: i64,
    head: String,
    time: Option<Millis>,
    cells: String,
    large: Vec<String>,
}

impl Entry {
    fn of(row: &Row) -> Self {
        Self {
            number: row.number,
            head: format!(
                r#"{{"number":{},"command":"{}","record":"{}","kind":"{}","account":"{}""#,
                row.number,
                row.command,
                row.record,
                row.home.name(),
                row.account
            ),
            time: None,
            cells: String::new(),
            large: Vec::new(),
        }
    }

    fn add(&mut self, row: Row) {
        if row.field == PURGED {
            self.time = Some(row.changed);
        }
        match row.value {
            Some(value) => {
                if !self.cells.is_empty() {
                    self.cells.push(',');
                }
                self.cells.push_str(&quoted(&row.field));
                self.cells.push(':');
                self.cells.push_str(&value);
            }
            None => self.large.push(row.field),
        }
    }

    fn encoded(self) -> String {
        let mut out = self.head;
        if let Some(time) = self.time {
            let _ = write!(out, r#","time":{}"#, quoted(&rfc3339(time)));
        }
        let _ = write!(out, r#","cells":{{{}}}"#, self.cells);
        if !self.large.is_empty() {
            let names: Vec<String> = self.large.iter().map(|name| quoted(name)).collect();
            let _ = write!(out, r#","large":[{}]"#, names.join(","));
        }
        out.push('}');
        out
    }
}

fn quoted(text: &str) -> String {
    serde_json::Value::from(text).to_string()
}

pub fn note_text(epoch: Epoch, version: CommandId, number: i64, text: &str) -> String {
    format!(r#"{{"epoch":"{epoch}","version":"{version}","number":{number},"text":{text}}}"#)
}

pub fn rfc3339(time: Millis) -> String {
    time.moment()
        .format(&time::format_description::well_known::Rfc3339)
        .unwrap_or_default()
}

pub struct Page {
    after: i64,
    head: i64,
    through: i64,
    entries: usize,
    changes: String,
    open: Option<Entry>,
    full: bool,
}

impl Page {
    pub fn after(after: i64, head: i64) -> Self {
        Self {
            after,
            head,
            through: after,
            entries: 0,
            changes: String::new(),
            open: None,
            full: false,
        }
    }

    pub fn take(&mut self, row: Row) -> bool {
        if self
            .open
            .as_ref()
            .is_some_and(|entry| entry.number != row.number)
        {
            self.close();
            self.full |= self.entries == PAGE_ENTRIES;
        }
        if self.full {
            return false;
        }
        self.open.get_or_insert_with(|| Entry::of(&row)).add(row);
        true
    }

    fn close(&mut self) {
        let Some(entry) = self.open.take() else {
            return;
        };
        let number = entry.number;
        let encoded = entry.encoded();
        if self.entries > 0 && self.changes.len() + encoded.len() > PAGE_BYTES {
            self.full = true;
            return;
        }
        if self.entries > 0 {
            self.changes.push(',');
        }
        self.changes.push_str(&encoded);
        self.entries += 1;
        self.through = number;
    }

    pub fn body(mut self, epoch: Epoch) -> String {
        self.close();
        let through = if self.full { self.through } else { self.head };
        format!(
            r#"{{"epoch":"{}","after":{},"through":{},"head":{},"changes":[{}]}}"#,
            epoch, self.after, through, self.head, self.changes
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::model::Kind;
    use serde_json::{json, Value};

    const EPOCH: &str = "00000000-0000-4000-8000-0000000000e1";
    const RECORD: &str = "0193a1b2-0000-7000-8000-000000000001";
    const COMMAND: &str = "0193a1b2-0000-7000-8000-0000000000c1";
    const ACCOUNT: &str = "00000000-0000-4000-8000-0000000000a1";

    fn row(number: i64, field: &str, value: Option<&str>) -> Row {
        Row {
            number,
            record: RecordId::parse(RECORD).unwrap(),
            home: Home::Record(Kind::Note),
            command: CommandId::parse(COMMAND).unwrap(),
            account: UserId::parse(ACCOUNT).unwrap(),
            changed: Millis(1_800_000_000_123),
            field: field.to_owned(),
            value: value.map(str::to_owned),
        }
    }

    fn page(after: i64, head: i64, rows: Vec<Row>) -> (Value, usize) {
        let mut page = Page::after(after, head);
        let mut taken = 0;
        for row in rows {
            if !page.take(row) {
                break;
            }
            taken += 1;
        }
        let body = page.body(Epoch::parse(EPOCH).unwrap());
        (serde_json::from_str(&body).expect("a page is JSON"), taken)
    }

    #[test]
    fn the_cells_of_one_number_are_one_entry_and_the_last_page_ends_at_the_head() {
        let (body, _) = page(
            3,
            9,
            vec![
                row(4, "purged", Some("false")),
                row(4, "text", Some(r#""a \"note\"""#)),
                row(7, "tag:to read", Some("true")),
            ],
        );
        assert_eq!(
            body,
            json!({
                "epoch": EPOCH, "after": 3, "through": 9, "head": 9,
                "changes": [
                    {"number": 4, "command": COMMAND, "record": RECORD, "kind": "note",
                     "account": ACCOUNT, "time": "2027-01-15T08:00:00.123Z",
                     "cells": {"purged": false, "text": "a \"note\""}},
                    {"number": 7, "command": COMMAND, "record": RECORD, "kind": "note",
                     "account": ACCOUNT, "cells": {"tag:to read": true}},
                ]
            })
        );
        let (empty, _) = page(9, 9, Vec::new());
        assert_eq!(
            empty,
            json!({"epoch": EPOCH, "after": 9, "through": 9, "head": 9, "changes": []})
        );
    }

    #[test]
    fn a_text_that_was_left_out_is_named_as_large() {
        let (body, _) = page(0, 1, vec![row(1, "text", None)]);
        assert_eq!(body["changes"][0]["cells"], json!({}));
        assert_eq!(body["changes"][0]["large"], json!(["text"]));
    }

    #[test]
    fn a_page_ends_at_a_whole_number_when_it_is_full() {
        let rows = |numbers: i64| -> Vec<Row> {
            (1..=numbers)
                .flat_map(|number| [row(number, "a", Some("1")), row(number, "b", Some("2"))])
                .collect()
        };
        let (body, taken) = page(0, 5_000, rows(1_001));
        assert_eq!(body["changes"].as_array().unwrap().len(), 1_000);
        assert_eq!(body["through"], json!(1_000));
        assert_eq!(body["changes"][999]["cells"], json!({"a": 1, "b": 2}));
        assert_eq!(taken, 2_000);
        let (body, _) = page(0, 1_000, rows(1_000));
        assert_eq!(body["through"], json!(1_000));
    }

    #[test]
    fn a_page_stops_at_its_bytes_and_still_holds_one_whole_number() {
        let big = format!("\"{}\"", "a".repeat(3 * 1024 * 1024));
        let (body, taken) = page(
            0,
            9,
            vec![
                row(1, "a", Some(&big)),
                row(1, "b", Some(&big)),
                row(2, "a", Some("1")),
                row(3, "a", Some("1")),
            ],
        );
        assert_eq!(body["changes"].as_array().unwrap().len(), 1);
        assert_eq!(body["through"], json!(1));
        assert_eq!(taken, 3);
        let (body, _) = page(
            0,
            9,
            vec![
                row(1, "a", Some("1")),
                row(2, "a", Some(&big)),
                row(2, "b", Some(&big)),
            ],
        );
        assert_eq!(body["changes"].as_array().unwrap().len(), 1);
        assert_eq!(body["through"], json!(1));
    }
}
