use std::io::{self, Write};
use std::net::SocketAddr;
use std::time::Duration;

use axum::{
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use serde_json::Value;
use tokio::sync::Semaphore;

use crate::error::listing_error;

const MAX_BYTES: usize = 32 * 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug)]
pub(crate) struct ExportFormat {
    pub(crate) name: &'static str,
    mime: &'static str,
    filename: &'static str,
}

impl ExportFormat {
    pub(crate) fn parse(name: &str) -> Option<Self> {
        let (name, mime, filename) = match name {
            "biblatex" => ("biblatex", "application/x-bibtex", "library.bib"),
            "bibtex" => ("bibtex", "application/x-bibtex", "library.bib"),
            "bookmarks" => ("bookmarks", "text/html", "library.html"),
            "coins" => ("coins", "text/html", "library"),
            "csljson" => ("csljson", "application/json", "library.json"),
            "csv" => ("csv", "text/csv", "library.csv"),
            "endnote_xml" => ("endnote_xml", "text/xml", "library.xml"),
            "mods" => ("mods", "application/mods+xml", "library.xml"),
            "rdf_bibliontology" => ("rdf_bibliontology", "application/rdf+xml", "library.rdf"),
            "rdf_dc" => ("rdf_dc", "application/rdf+xml", "library.rdf"),
            "rdf_zotero" => ("rdf_zotero", "application/rdf+xml", "library.rdf"),
            "refer" => (
                "refer",
                "application/x-research-info-systems",
                "library.txt",
            ),
            "refworks_tagged" => ("refworks_tagged", "text/plain", "library.txt"),
            "ris" => ("ris", "application/x-research-info-systems", "library.ris"),
            "tei" => ("tei", "text/xml", "library.xml"),
            "wikipedia" => ("wikipedia", "text/x-wiki", "library.txt"),
            _ => return None,
        };
        Some(Self {
            name,
            mime,
            filename,
        })
    }
}

pub(crate) struct Exporter {
    pub(crate) slots: Semaphore,
    endpoint: String,
    client: reqwest::Client,
}

impl Exporter {
    pub(crate) fn new(address: SocketAddr) -> Self {
        Self {
            slots: Semaphore::new(2),
            endpoint: format!("http://{address}/export"),
            client: reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .retry(reqwest::retry::never())
                .timeout(TIMEOUT)
                .build()
                .expect("build local translation client"),
        }
    }

    pub(crate) async fn response(
        &self,
        format: ExportFormat,
        mut headers: HeaderMap,
        items: &[Value],
    ) -> Response {
        if items.is_empty() {
            headers.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/plain"));
            return (headers, "").into_response();
        }

        let mut input = ExportInput(Vec::new());
        if serde_json::to_writer(&mut input, items).is_err() {
            return (StatusCode::PAYLOAD_TOO_LARGE, headers).into_response();
        }

        let Some(body) = self.translate(format, input.0).await else {
            return listing_error(StatusCode::SERVICE_UNAVAILABLE, headers);
        };
        headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(format.mime));
        headers.insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_str(&format!("attachment; filename=\"{}\"", format.filename))
                .expect("static export filename"),
        );
        (headers, body).into_response()
    }

    async fn translate(&self, format: ExportFormat, input: Vec<u8>) -> Option<Vec<u8>> {
        let mut response = self
            .client
            .post(&self.endpoint)
            .query(&[("format", format.name)])
            .header(header::CONTENT_TYPE, "application/json")
            .body(input)
            .send()
            .await
            .ok()?;
        let mime = response
            .headers()
            .get(header::CONTENT_TYPE)?
            .to_str()
            .ok()?;
        if response.status() != StatusCode::OK
            || !mime
                .split(';')
                .next()?
                .trim()
                .eq_ignore_ascii_case(format.mime)
            || response.headers().contains_key(header::CONTENT_ENCODING)
            || response
                .content_length()
                .is_some_and(|len| len > MAX_BYTES as u64)
        {
            return None;
        }

        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if chunk.len() > MAX_BYTES - body.len() {
                return None;
            }
            body.extend_from_slice(&chunk);
        }
        std::str::from_utf8(&body).ok()?;
        if format.name == "csljson" && serde_json::from_slice::<Vec<Value>>(&body).is_err() {
            return None;
        }
        Some(body)
    }
}

struct ExportInput(Vec<u8>);

impl Write for ExportInput {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > MAX_BYTES - self.0.len() {
            return Err(io::Error::other("translation input exceeds size limit"));
        }
        self.0.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
