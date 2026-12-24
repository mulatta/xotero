use std::fmt::Write;

use super::model::{Home, Millis, PURGED};
use crate::domain::{CommandId, Epoch, RecordId, UserId};
use crate::limits::{PAGE_BYTES, PAGE_ENTRIES};

pub struct Row<'r> {
    pub number: i64,
    pub record: RecordId,
    pub home: Home,
    pub command: CommandId,
    pub account: UserId,
    pub changed: Millis,
    pub field: &'r str,
    pub value: Option<&'r str>,
}

struct Entry {
    record: RecordId,
    time: Option<Millis>,
    large: Vec<String>,
    empty: bool,
}

struct Group {
    number: i64,
    starts: usize,
    before: usize,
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
    head: i64,
    through: i64,
    entries: usize,
    body: String,
    changes: usize,
    group: Option<Group>,
    open: Option<Entry>,
    full: bool,
}

impl Page {
    pub fn after(epoch: Epoch, after: i64, head: i64) -> Self {
        let body = format!(r#"{{"epoch":"{epoch}","after":{after},"head":{head},"changes":["#);
        Self {
            head,
            through: after,
            entries: 0,
            changes: body.len(),
            body,
            group: None,
            open: None,
            full: false,
        }
    }

    pub fn take(&mut self, row: &Row<'_>) -> bool {
        let other = self
            .group
            .as_ref()
            .is_some_and(|group| group.number != row.number);
        if other
            || self
                .open
                .as_ref()
                .is_some_and(|entry| entry.record != row.record)
        {
            self.close();
        }
        if other {
            self.end();
        }
        if self.full {
            return false;
        }
        let entry = match self.open.take() {
            Some(entry) => entry,
            None => self.begin(row),
        };
        let entry = self.open.insert(entry);
        if row.field == PURGED {
            entry.time = Some(row.changed);
        }
        match row.value {
            Some(value) => {
                if !entry.empty {
                    self.body.push(',');
                }
                entry.empty = false;
                self.body.push_str(&quoted(row.field));
                self.body.push(':');
                self.body.push_str(value);
            }
            None => entry.large.push(quoted(row.field)),
        }
        true
    }

    fn begin(&mut self, row: &Row<'_>) -> Entry {
        self.group.get_or_insert(Group {
            number: row.number,
            starts: self.body.len(),
            before: self.entries,
        });
        if self.entries > 0 {
            self.body.push(',');
        }
        let _ = write!(
            self.body,
            r#"{{"number":{},"command":"{}","record":"{}","kind":"{}","account":"{}","cells":{{"#,
            row.number,
            row.command,
            row.record,
            row.home.name(),
            row.account
        );
        Entry {
            record: row.record,
            time: None,
            large: Vec::new(),
            empty: true,
        }
    }

    fn close(&mut self) {
        let Some(entry) = self.open.take() else {
            return;
        };
        self.body.push('}');
        if let Some(time) = entry.time {
            let _ = write!(self.body, r#","time":{}"#, quoted(&rfc3339(time)));
        }
        if !entry.large.is_empty() {
            let _ = write!(self.body, r#","large":[{}]"#, entry.large.join(","));
        }
        self.body.push('}');
        self.entries += 1;
    }

    fn end(&mut self) {
        let Some(group) = self.group.take() else {
            return;
        };
        let over = self.body.len() - 1 - self.changes > PAGE_BYTES || self.entries > PAGE_ENTRIES;
        if group.before > 0 && over {
            self.body.truncate(group.starts);
            self.entries = group.before;
            self.full = true;
            return;
        }
        self.through = group.number;
        self.full |= self.entries >= PAGE_ENTRIES;
    }

    pub fn body(mut self) -> String {
        self.close();
        self.end();
        let through = if self.full { self.through } else { self.head };
        let _ = write!(self.body, r#"],"through":{through}}}"#);
        self.body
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

    fn row<'r>(number: i64, field: &'r str, value: Option<&'r str>) -> Row<'r> {
        of(number, RECORD, field, value)
    }

    fn below(n: usize) -> String {
        format!("0193a1b2-0000-7000-8000-0000000b{n:04x}")
    }

    fn of<'r>(number: i64, record: &str, field: &'r str, value: Option<&'r str>) -> Row<'r> {
        Row {
            number,
            record: RecordId::parse(record).unwrap(),
            home: Home::Record(Kind::Note),
            command: CommandId::parse(COMMAND).unwrap(),
            account: UserId::parse(ACCOUNT).unwrap(),
            changed: Millis(1_800_000_000_123),
            field,
            value,
        }
    }

    fn page(after: i64, head: i64, rows: Vec<Row>) -> (Value, usize) {
        let mut page = Page::after(Epoch::parse(EPOCH).unwrap(), after, head);
        let mut taken = 0;
        for row in &rows {
            if !page.take(row) {
                break;
            }
            taken += 1;
        }
        let body = page.body();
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
    fn the_records_of_one_number_are_an_entry_each() {
        let (first, second) = (below(1), below(2));
        let (body, _) = page(
            3,
            4,
            vec![
                of(4, RECORD, "purged", Some("true")),
                of(4, &first, "purged", Some("true")),
                of(4, &second, "purged", Some("true")),
            ],
        );
        let gone = |record: &str| {
            json!({"number": 4, "command": COMMAND, "record": record, "kind": "note",
                "account": ACCOUNT, "time": "2027-01-15T08:00:00.123Z",
                "cells": {"purged": true}})
        };
        assert_eq!(
            body,
            json!({
                "epoch": EPOCH, "after": 3, "through": 4, "head": 4,
                "changes": [gone(RECORD), gone(&first), gone(&second)]
            })
        );
    }

    #[test]
    fn a_page_never_ends_among_the_records_of_one_number() {
        let records: Vec<String> = (0..1_200).map(below).collect();
        let family = |number: i64, size: usize| -> Vec<Row> {
            records[..size]
                .iter()
                .map(|record| of(number, record, "purged", Some("true")))
                .collect()
        };
        let mut rows: Vec<Row> = (1..=999).map(|n| row(n, "a", Some("1"))).collect();
        rows.extend(family(1_000, 2));
        rows.push(row(1_001, "a", Some("1")));
        let (body, taken) = page(0, 5_000, rows);
        assert_eq!(body["changes"].as_array().unwrap().len(), 999);
        assert_eq!(body["through"], json!(999));
        assert_eq!(taken, 1_001);
        let mut rows = family(1, 1_200);
        rows.push(row(2, "a", Some("1")));
        let (body, taken) = page(0, 5_000, rows);
        assert_eq!(body["changes"].as_array().unwrap().len(), 1_200);
        assert_eq!(body["through"], json!(1));
        assert_eq!(taken, 1_200);
        let big = format!("\"{}\"", "a".repeat(3 * 1024 * 1024));
        let (first, second) = (below(1), below(2));
        let (body, _) = page(
            0,
            9,
            vec![
                row(1, "a", Some("1")),
                of(2, &first, "a", Some(&big)),
                of(2, &second, "a", Some(&big)),
            ],
        );
        assert_eq!(body["changes"].as_array().unwrap().len(), 1);
        assert_eq!(body["through"], json!(1));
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
