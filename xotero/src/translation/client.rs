use std::path::Path;
use std::time::Duration;

use axum::body::Bytes;
use reqwest::header::CONTENT_TYPE;
use reqwest::StatusCode;
use tokio::time::Instant;

use super::identifier::Identifier;
use super::zotero::{self, Item, Refusal};
use crate::domain::UserId;
use crate::turns::{Pass, Turns};

pub(crate) const LOOKUP_BODY: usize = 1024;
pub(crate) const CONVERT_FILE: usize = 1024 * 1024;
pub(crate) const EXPORT_BODY: usize = 64 * 1024;
pub(crate) const EXPORT_RECORDS: usize = 500;
pub(crate) const EXPORT_VALUES: i64 = 4 * 1024 * 1024;
const LOOKUP_ANSWER: usize = 1024 * 1024;
const CONVERT_ANSWER: usize = 16 * 1024 * 1024;
const EXPORT_ANSWER: usize = 16 * 1024 * 1024;
const SLOTS: usize = 2;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum Side {
    Lookup,
    Files,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Format {
    Ris,
    Bibtex,
}

impl Format {
    fn name(self) -> &'static str {
        match self {
            Self::Ris => "ris",
            Self::Bibtex => "bibtex",
        }
    }
}

#[derive(Debug, Eq, PartialEq)]
pub(crate) enum Failure {
    Missing,
    Busy,
    Slow,
    Refused(Refusal),
}

pub(crate) struct Translation {
    lookup: Option<reqwest::Client>,
    files: Option<reqwest::Client>,
    slots: Turns<Side, UserId>,
    time: Duration,
}

fn process(socket: &Path) -> reqwest::Client {
    reqwest::Client::builder()
        .unix_socket(socket)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .pool_max_idle_per_host(0)
        .build()
        .expect("build a client for a translation process")
}

impl Translation {
    pub(crate) fn new(lookup: Option<&Path>, files: Option<&Path>, time: Duration) -> Self {
        Self {
            lookup: lookup.map(process),
            files: files.map(process),
            slots: Turns::new(SLOTS),
            time,
        }
    }

    pub(crate) async fn lookup_slot(
        &self,
        account: UserId,
        deadline: Instant,
    ) -> Result<LookupSlot<'_>, Failure> {
        self.slot(Side::Lookup, &self.lookup, account, deadline)
            .await
            .map(LookupSlot)
    }

    pub(crate) async fn files_slot(
        &self,
        account: UserId,
        deadline: Instant,
    ) -> Result<FilesSlot<'_>, Failure> {
        self.slot(Side::Files, &self.files, account, deadline)
            .await
            .map(FilesSlot)
    }

    async fn slot<'a>(
        &self,
        side: Side,
        process: &'a Option<reqwest::Client>,
        account: UserId,
        deadline: Instant,
    ) -> Result<Slot<'a>, Failure> {
        let http = process.as_ref().ok_or(Failure::Missing)?;
        let pass = self
            .slots
            .wait(side, account, deadline)
            .await
            .ok_or(Failure::Busy)?;
        Ok(Slot {
            http,
            time: self.time,
            _pass: pass,
        })
    }
}

struct Slot<'a> {
    http: &'a reqwest::Client,
    time: Duration,
    _pass: Pass<Side, UserId>,
}

impl Slot<'_> {
    async fn exchange(
        &self,
        path: &str,
        content_type: &'static str,
        body: Bytes,
        most: usize,
    ) -> Result<(StatusCode, Vec<u8>), Failure> {
        let request = self
            .http
            .post(format!("http://translation{path}"))
            .header(CONTENT_TYPE, content_type)
            .body(body);
        let whole = async {
            let mut response = request.send().await.map_err(|error| {
                if error.is_connect() {
                    Failure::Missing
                } else {
                    Failure::Refused(Refusal::Broken)
                }
            })?;
            let status = response.status();
            if status != StatusCode::OK {
                return Ok((status, Vec::new()));
            }
            if response
                .content_length()
                .is_some_and(|length| length > most as u64)
            {
                return Err(Failure::Refused(Refusal::Size));
            }
            let mut answer = Vec::new();
            while let Some(chunk) = response
                .chunk()
                .await
                .map_err(|_| Failure::Refused(Refusal::Broken))?
            {
                if chunk.len() > most - answer.len() {
                    return Err(Failure::Refused(Refusal::Size));
                }
                answer.extend_from_slice(&chunk);
            }
            Ok((status, answer))
        };
        tokio::time::timeout(self.time, whole)
            .await
            .unwrap_or(Err(Failure::Slow))
    }
}

pub(crate) struct LookupSlot<'a>(Slot<'a>);

impl LookupSlot<'_> {
    pub(crate) async fn lookup(self, identifier: &Identifier) -> Result<Vec<Item>, Failure> {
        let asked = Bytes::copy_from_slice(identifier.as_str().as_bytes());
        let (status, answer) = self
            .0
            .exchange("/search", "text/plain", asked, LOOKUP_ANSWER)
            .await?;
        match status {
            StatusCode::OK => zotero::parse(&answer).map_err(Failure::Refused),
            StatusCode::NOT_IMPLEMENTED => Ok(Vec::new()),
            _ => Err(Failure::Refused(Refusal::Status)),
        }
    }
}

pub(crate) struct FilesSlot<'a>(Slot<'a>);

impl FilesSlot<'_> {
    pub(crate) async fn convert(self, file: Bytes) -> Result<Vec<Item>, Failure> {
        let (status, answer) = self
            .0
            .exchange("/import", "text/plain; charset=utf-8", file, CONVERT_ANSWER)
            .await?;
        match status {
            StatusCode::OK => zotero::parse(&answer).map_err(Failure::Refused),
            _ => Err(Failure::Refused(Refusal::Status)),
        }
    }

    pub(crate) async fn export(self, format: Format, items: String) -> Result<String, Failure> {
        let path = format!("/export?format={}", format.name());
        let (status, answer) = self
            .0
            .exchange(&path, "application/json", items.into(), EXPORT_ANSWER)
            .await?;
        match status {
            StatusCode::OK => {
                String::from_utf8(answer).map_err(|_| Failure::Refused(Refusal::Shape))
            }
            _ => Err(Failure::Refused(Refusal::Status)),
        }
    }
}
