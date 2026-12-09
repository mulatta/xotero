use std::collections::HashSet;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

const GATE_TIMEOUT: Duration = Duration::from_secs(30);
const EVENT_TIMEOUT: Duration = Duration::from_secs(20);

struct Request {
    method: String,
    target: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Request {
    fn read(stream: &TcpStream) -> Option<Request> {
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        if reader.read_line(&mut line).ok()? == 0 {
            return None;
        }
        let mut parts = line.trim_end().split(' ');
        let method = parts.next()?.to_owned();
        let target = parts.next()?.to_owned();
        let mut headers = Vec::new();
        loop {
            let mut header = String::new();
            reader.read_line(&mut header).ok()?;
            let header = header.trim_end();
            if header.is_empty() {
                break;
            }
            let (name, value) = header.split_once(':')?;
            headers.push((name.to_owned(), value.trim().to_owned()));
        }
        let request = Request {
            method,
            target,
            headers,
            body: Vec::new(),
        };
        assert!(
            request.header("Transfer-Encoding").is_none(),
            "{} {} uses a framing the stub does not read",
            request.method,
            request.target
        );
        let length = request
            .header("Content-Length")
            .map_or(0, |value| value.parse().expect("numeric Content-Length"));
        let mut body = vec![0; length];
        reader.read_exact(&mut body).ok()?;
        Some(Request { body, ..request })
    }

    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }

    fn key(&self) -> String {
        let path = self.target.split('?').next().unwrap_or_default();
        let key = path
            .trim_start_matches('/')
            .split_once('/')
            .map_or("", |(_, key)| key);
        percent_decode(key)
    }

    fn has_query(&self) -> bool {
        self.target.contains('?')
    }

    fn has_param(&self, name: &str) -> bool {
        self.target.split_once('?').is_some_and(|(_, query)| {
            query
                .split('&')
                .any(|param| param.split('=').next() == Some(name))
        })
    }

    fn operation(&self) -> Operation {
        let forward = match self.method.as_str() {
            "DELETE" if !self.has_query() => return Operation::Delete,
            "DELETE" if self.has_param("uploadId") => Forward::Abort,
            "POST" if self.has_param("uploads") => Forward::Gated(Stage::Initiation),
            "POST" if self.has_param("uploadId") => Forward::Gated(Stage::Completion),
            "PUT" if self.has_param("partNumber") => Forward::Part,
            _ => Forward::Plain,
        };
        Operation::Forward(forward)
    }
}

enum Operation {
    Delete,
    Forward(Forward),
}

enum Forward {
    Abort,
    Gated(Stage),
    Part,
    Plain,
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        let escaped = (bytes[index] == b'%')
            .then(|| text.get(index + 1..index + 3))
            .flatten()
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());
        match escaped {
            Some(byte) => {
                decoded.push(byte);
                index += 3;
            }
            None => {
                decoded.push(bytes[index]);
                index += 1;
            }
        }
    }
    String::from_utf8(decoded).expect("decoded S3 key is UTF-8")
}

fn respond(mut stream: &TcpStream, status: u16, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {status} Stub\r\nContent-Length: {}\r\nETag: \"sdk-part\"\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
}

fn serve<F>(listener: TcpListener, open: Arc<Mutex<bool>>, handle: F)
where
    F: Fn(TcpStream) + Send + Sync + 'static,
{
    let handle = Arc::new(handle);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            if !*open.lock().expect("stub lock") {
                break;
            }
            let Ok(stream) = stream else { continue };
            let handle = handle.clone();
            std::thread::spawn(move || handle(stream));
        }
    });
}

fn wake(address: &str) {
    let _ = TcpStream::connect(address);
}

#[derive(Clone, Copy)]
pub enum Mode {
    Refuse(u16),
    MalformedCompletion,
}

#[derive(Clone, Debug)]
pub struct Exchange {
    pub method: String,
    pub target: String,
    pub status: u16,
    pub body: String,
}

struct Provider {
    mode: Mode,
    wire: Vec<Exchange>,
}

pub struct FakeProvider {
    address: String,
    open: Arc<Mutex<bool>>,
    state: Arc<Mutex<Provider>>,
}

impl FakeProvider {
    pub fn bind(endpoint: &str, bucket: &str, mode: Mode) -> Self {
        let address = endpoint.trim_start_matches("http://").to_owned();
        let listener = TcpListener::bind(&address)
            .unwrap_or_else(|error| panic!("bind fake provider on {address}: {error}"));
        let open = Arc::new(Mutex::new(true));
        let state = Arc::new(Mutex::new(Provider {
            mode,
            wire: Vec::new(),
        }));
        let (shared, bucket) = (state.clone(), bucket.to_owned());
        serve(listener, open.clone(), move |stream| {
            let Some(request) = Request::read(&stream) else {
                return;
            };
            let mode = shared.lock().expect("provider lock").mode;
            let mut status = match mode {
                Mode::Refuse(status) => status,
                Mode::MalformedCompletion => 200,
            };
            let mut body = String::new();
            if request.method == "GET" {
                status = 200;
                body = format!(
                    "<ListMultipartUploadsResult><Bucket>{bucket}</Bucket>\
                     <IsTruncated>false</IsTruncated></ListMultipartUploadsResult>"
                );
            }
            if status == 200 && request.method == "POST" {
                body = if request.target.ends_with("?uploads") {
                    format!(
                        "<InitiateMultipartUploadResult><Bucket>{bucket}</Bucket>\
                         <Key>{}</Key><UploadId>sdk-upload</UploadId>\
                         </InitiateMultipartUploadResult>",
                        request.key()
                    )
                } else {
                    "<Error><Code>InternalError".to_owned()
                };
            }
            if request.method == "DELETE" {
                status = 204;
            }
            respond(&stream, status, body.as_bytes());
            shared.lock().expect("provider lock").wire.push(Exchange {
                method: request.method,
                target: request.target,
                status,
                body,
            });
        });
        Self {
            address,
            open,
            state,
        }
    }

    pub fn set_mode(&self, mode: Mode) {
        self.state.lock().expect("provider lock").mode = mode;
    }

    pub fn take_wire(&self) -> Vec<Exchange> {
        std::mem::take(&mut self.state.lock().expect("provider lock").wire)
    }
}

impl Drop for FakeProvider {
    fn drop(&mut self) {
        *self.open.lock().expect("stub lock") = false;
        wake(&self.address);
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    Request {
        method: String,
        key: String,
    },
    DeleteEntered(String),
    DeleteRefused(String),
    Deleted {
        key: String,
        status: u16,
    },
    Aborted {
        key: String,
        status: u16,
    },
    Held {
        stage: Stage,
        key: String,
        bytes: usize,
    },
    Late {
        stage: Stage,
        key: String,
        status: u16,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Stage {
    BeforeDelete,
    AfterDelete,
    Initiation,
    Completion,
    PartReply,
}

struct NthDelete {
    prefix: String,
    n: usize,
}

#[derive(Default)]
struct Relay {
    events: Vec<Event>,
    refused: HashSet<String>,
    held: HashSet<(Stage, String)>,
    nth_delete: Option<NthDelete>,
}

impl Relay {
    fn is_held(&self, stage: Stage, key: &str) -> bool {
        self.held.contains(&(stage, key.to_owned()))
    }
}

struct RelayShared {
    state: Mutex<Relay>,
    changed: Condvar,
}

impl RelayShared {
    fn record(&self, event: Event) {
        self.state.lock().expect("relay lock").events.push(event);
        self.changed.notify_all();
    }

    fn enter_delete(&self, key: &str) {
        let mut state = self.state.lock().expect("relay lock");
        state.events.push(Event::DeleteEntered(key.to_owned()));
        let nth = state.nth_delete.as_ref().is_some_and(|nth| {
            key.starts_with(&nth.prefix)
                && state
                    .events
                    .iter()
                    .filter(|event| {
                        matches!(event, Event::DeleteEntered(entered) if entered.starts_with(&nth.prefix))
                    })
                    .count()
                    == nth.n
        });
        if nth {
            state.held.insert((Stage::BeforeDelete, key.to_owned()));
        }
        drop(state);
        self.changed.notify_all();
    }

    fn enter(&self, stage: Stage, key: &str, bytes: usize) -> bool {
        let mut state = self.state.lock().expect("relay lock");
        let held = state.is_held(stage, key);
        if held {
            state.events.push(Event::Held {
                stage,
                key: key.to_owned(),
                bytes,
            });
        }
        drop(state);
        self.changed.notify_all();
        held
    }

    fn pass(&self, stage: Stage, key: &str) {
        let state = self.state.lock().expect("relay lock");
        let (state, waited) = self
            .changed
            .wait_timeout_while(state, GATE_TIMEOUT, |relay| relay.is_held(stage, key))
            .expect("relay lock");
        drop(state);
        assert!(
            !waited.timed_out(),
            "{key} stayed held at {stage:?} for {GATE_TIMEOUT:?}"
        );
    }
}

pub struct StorageRelay {
    address: String,
    open: Arc<Mutex<bool>>,
    shared: Arc<RelayShared>,
}

impl StorageRelay {
    pub fn start(backend: &str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind storage relay");
        let address = listener.local_addr().expect("relay address").to_string();
        let open = Arc::new(Mutex::new(true));
        let shared = Arc::new(RelayShared {
            state: Mutex::new(Relay::default()),
            changed: Condvar::new(),
        });
        let (relay, backend) = (
            shared.clone(),
            backend.trim_start_matches("http://").to_owned(),
        );
        serve(listener, open.clone(), move |stream| {
            let Some(request) = Request::read(&stream) else {
                return;
            };
            let key = request.key();
            if let Operation::Forward(forward) = request.operation() {
                relay.record(Event::Request {
                    method: request.method.clone(),
                    key: key.clone(),
                });
                let response = match forward {
                    Forward::Gated(stage) => {
                        let held = relay.enter(stage, &key, 0);
                        if held {
                            relay.pass(stage, &key);
                        }
                        let (status, response) = forward_to(&backend, &request);
                        if held {
                            relay.record(Event::Late { stage, key, status });
                        }
                        response
                    }
                    Forward::Part => {
                        let (_, response) = forward_to(&backend, &request);
                        if relay.enter(Stage::PartReply, &key, request.body.len()) {
                            relay.pass(Stage::PartReply, &key);
                        }
                        response
                    }
                    Forward::Abort => {
                        let (status, response) = forward_to(&backend, &request);
                        relay.record(Event::Aborted { key, status });
                        response
                    }
                    Forward::Plain => forward_to(&backend, &request).1,
                };
                let _ = (&stream).write_all(&response);
                return;
            }
            relay.enter_delete(&key);
            relay.pass(Stage::BeforeDelete, &key);
            if relay
                .state
                .lock()
                .expect("relay lock")
                .refused
                .contains(&key)
            {
                respond(&stream, 503, b"");
                relay.record(Event::DeleteRefused(key));
                return;
            }
            let (status, response) = forward_to(&backend, &request);
            relay.record(Event::Deleted {
                key: key.clone(),
                status,
            });
            relay.pass(Stage::AfterDelete, &key);
            let _ = (&stream).write_all(&response);
        });
        Self {
            address,
            open,
            shared,
        }
    }

    pub fn endpoint(&self) -> String {
        format!("http://{}", self.address)
    }

    pub fn hold(&self, stage: Stage, key: &str) {
        let mut state = self.shared.state.lock().expect("relay lock");
        state.held.insert((stage, key.to_owned()));
    }

    pub fn hold_nth_delete(&self, prefix: &str, n: usize) {
        let mut state = self.shared.state.lock().expect("relay lock");
        state.nth_delete = Some(NthDelete {
            prefix: prefix.to_owned(),
            n,
        });
    }

    pub fn release(&self, stage: Stage, key: &str) {
        let mut state = self.shared.state.lock().expect("relay lock");
        state.held.remove(&(stage, key.to_owned()));
        drop(state);
        self.shared.changed.notify_all();
    }

    pub fn refuse_deletes(&self, key: &str, refused: bool) {
        let mut state = self.shared.state.lock().expect("relay lock");
        if refused {
            state.refused.insert(key.to_owned());
        } else {
            state.refused.remove(key);
        }
    }

    pub fn events(&self) -> Vec<Event> {
        self.shared.state.lock().expect("relay lock").events.clone()
    }

    pub async fn wait_for(&self, event: &Event) {
        self.wait_until(EVENT_TIMEOUT, &format!("{event:?}"), |events| {
            events.contains(event)
        })
        .await;
    }

    pub async fn wait_until(
        &self,
        timeout: Duration,
        expected: &str,
        seen: impl Fn(&[Event]) -> bool,
    ) -> Vec<Event> {
        let deadline = Instant::now() + timeout;
        loop {
            let events = self.events();
            if seen(&events) {
                return events;
            }
            assert!(
                Instant::now() < deadline,
                "storage relay never saw {expected} in {timeout:?}: {events:?}"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

impl Drop for StorageRelay {
    fn drop(&mut self) {
        *self.open.lock().expect("stub lock") = false;
        let mut state = self.shared.state.lock().expect("relay lock");
        state.held.clear();
        state.nth_delete = None;
        drop(state);
        self.shared.changed.notify_all();
        wake(&self.address);
    }
}

fn forward_to(backend: &str, request: &Request) -> (u16, Vec<u8>) {
    let mut upstream = TcpStream::connect(backend).expect("connect to RustFS");
    upstream
        .set_read_timeout(Some(EVENT_TIMEOUT))
        .expect("set RustFS read timeout");
    let mut head = format!("{} {} HTTP/1.1\r\n", request.method, request.target);
    for (name, value) in &request.headers {
        if !name.eq_ignore_ascii_case("connection") {
            head.push_str(&format!("{name}: {value}\r\n"));
        }
    }
    head.push_str("Connection: close\r\n\r\n");
    upstream
        .write_all(head.as_bytes())
        .and_then(|()| upstream.write_all(&request.body))
        .expect("send to RustFS");
    let mut response = Vec::new();
    upstream
        .read_to_end(&mut response)
        .expect("read RustFS response");
    let end = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .expect("RustFS response head");
    let head = String::from_utf8(response[..end].to_vec()).expect("ASCII response head");
    let mut lines = head.split("\r\n");
    let status_line = lines.next().expect("status line");
    let status = status_line
        .split(' ')
        .nth(1)
        .and_then(|code| code.parse().ok())
        .unwrap_or_else(|| panic!("malformed status line {status_line:?}"));
    let mut rewritten = format!("{status_line}\r\n");
    for line in lines.filter(|line| !line.to_ascii_lowercase().starts_with("connection:")) {
        rewritten.push_str(line);
        rewritten.push_str("\r\n");
    }
    rewritten.push_str("Connection: close\r\n\r\n");
    let mut forwarded = rewritten.into_bytes();
    forwarded.extend_from_slice(&response[end + 4..]);
    (status, forwarded)
}
