use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use axum::body::Bytes;
use axum::http::Extensions;
use reqwest::header::CONTENT_TYPE;
use reqwest::StatusCode;
use tokio::time::Instant;

use super::identifier::Identifier;
use super::zotero::{self, Found, Refusal};
use crate::domain::UserId;
use crate::http::routes::Work;
use crate::limits::{CONVERT_ANSWER, EXPORT_ANSWER, LOOKUP_ANSWER};
use crate::turns::{Pass, Turns};

const SLOTS: usize = 2;
// The import endpoint of Zotero's translation server gives this text with its status 500.
const UNKNOWN: &[u8] = b"No suitable translators found";

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum Side {
    Lookup,
    Files,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS), ts(rename = "ExportFormat"))]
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
    Unreadable,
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

    pub(crate) async fn admit(
        &self,
        work: Work,
        account: UserId,
        deadline: Instant,
        extensions: &mut Extensions,
    ) -> Result<(), Failure> {
        match work {
            Work::Lookup => {
                if let Some(slot) = self
                    .slot(Side::Lookup, &self.lookup, account, deadline)
                    .await?
                {
                    extensions.insert(Arc::new(LookupSlot(slot)));
                }
            }
            Work::Convert | Work::Export => {
                if let Some(slot) = self
                    .slot(Side::Files, &self.files, account, deadline)
                    .await?
                {
                    extensions.insert(Arc::new(FilesSlot(slot)));
                }
            }
            _ => {}
        }
        Ok(())
    }

    async fn slot(
        &self,
        side: Side,
        process: &Option<reqwest::Client>,
        account: UserId,
        deadline: Instant,
    ) -> Result<Option<Slot>, Failure> {
        let Some(http) = process.clone() else {
            return Ok(None);
        };
        let pass = self
            .slots
            .wait(side, account, deadline)
            .await
            .ok_or(Failure::Busy)?;
        Ok(Some(Slot {
            http,
            time: self.time,
            _pass: pass,
        }))
    }
}

async fn read(response: &mut reqwest::Response, most: usize) -> Result<Vec<u8>, Failure> {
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
    Ok(answer)
}

struct Slot {
    http: reqwest::Client,
    time: Duration,
    _pass: Pass<Side, UserId>,
}

impl Slot {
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
            let answer = match status {
                StatusCode::OK => read(&mut response, most).await?,
                StatusCode::INTERNAL_SERVER_ERROR => {
                    read(&mut response, UNKNOWN.len()).await.unwrap_or_default()
                }
                _ => Vec::new(),
            };
            Ok((status, answer))
        };
        tokio::time::timeout(self.time, whole)
            .await
            .unwrap_or(Err(Failure::Slow))
    }
}

pub(crate) struct LookupSlot(Slot);

impl LookupSlot {
    pub(crate) async fn lookup(&self, identifier: &Identifier) -> Result<Found, Failure> {
        let asked = Bytes::copy_from_slice(identifier.as_str().as_bytes());
        let (status, answer) = self
            .0
            .exchange("/search", "text/plain", asked, LOOKUP_ANSWER)
            .await?;
        match status {
            StatusCode::OK => zotero::parse(&answer).map_err(Failure::Refused),
            StatusCode::NOT_IMPLEMENTED => Ok(Found::default()),
            _ => Err(Failure::Refused(Refusal::Status)),
        }
    }
}

pub(crate) struct FilesSlot(Slot);

impl FilesSlot {
    pub(crate) async fn convert(&self, file: Bytes) -> Result<Found, Failure> {
        let (status, answer) = self
            .0
            .exchange("/import", "text/plain; charset=utf-8", file, CONVERT_ANSWER)
            .await?;
        match status {
            StatusCode::OK => zotero::parse(&answer).map_err(Failure::Refused),
            StatusCode::INTERNAL_SERVER_ERROR if answer == UNKNOWN => Err(Failure::Unreadable),
            _ => Err(Failure::Refused(Refusal::Status)),
        }
    }

    pub(crate) async fn export(&self, format: Format, items: String) -> Result<String, Failure> {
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
