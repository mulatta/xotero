use std::collections::{HashMap, HashSet, VecDeque};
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
        let length = headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("Content-Length"))
            .map_or(0, |(_, value)| {
                value.parse().expect("numeric Content-Length")
            });
        let mut body = vec![0; length];
        reader.read_exact(&mut body).ok()?;
        Some(Request {
            method,
            target,
            headers,
            body,
        })
    }

    fn key(&self) -> String {
        let path = self.target.split('?').next().unwrap_or_default();
        path.trim_start_matches('/')
            .split_once('/')
            .map_or("", |(_, key)| key)
            .to_owned()
    }

    fn deletes_an_object(&self) -> bool {
        let aborts = self.target.split_once('?').is_some_and(|(_, query)| {
            query
                .split('&')
                .any(|param| param.split('=').next() == Some("uploadId"))
        });
        self.method == "DELETE" && !aborts
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Act {
    Pass,
    Refuse,
    Lose,
}

#[derive(Default)]
struct State {
    entered: HashMap<String, usize>,
    read: HashMap<String, usize>,
    plan: HashMap<String, VecDeque<Act>>,
    held: HashSet<(String, usize)>,
    broken: HashSet<String>,
    silent: HashSet<(String, String)>,
}

struct Shared {
    state: Mutex<State>,
    changed: Condvar,
}

pub struct Relay {
    address: String,
    open: Arc<Mutex<bool>>,
    shared: Arc<Shared>,
}

impl Relay {
    pub fn start(backend: &str) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind the relay");
        let address = listener.local_addr().expect("relay address").to_string();
        let open = Arc::new(Mutex::new(true));
        let shared = Arc::new(Shared {
            state: Mutex::new(State::default()),
            changed: Condvar::new(),
        });
        let (relay, backend, serving) = (
            shared.clone(),
            backend.trim_start_matches("http://").to_owned(),
            open.clone(),
        );
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                if !*serving.lock().expect("relay lock") {
                    break;
                }
                let Ok(stream) = stream else { continue };
                let (relay, backend) = (relay.clone(), backend.clone());
                std::thread::spawn(move || serve(&stream, &relay, &backend));
            }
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

    pub fn plan(&self, key: &str, acts: &[Act]) {
        let mut state = self.shared.state.lock().expect("relay lock");
        state
            .plan
            .insert(key.to_owned(), acts.iter().copied().collect());
    }

    pub fn hold(&self, key: &str, nth: usize) {
        let mut state = self.shared.state.lock().expect("relay lock");
        state.held.insert((key.to_owned(), nth));
    }

    pub fn release(&self, key: &str, nth: usize) {
        let mut state = self.shared.state.lock().expect("relay lock");
        state.held.remove(&(key.to_owned(), nth));
        drop(state);
        self.shared.changed.notify_all();
    }

    pub fn break_method(&self, method: &str) {
        let mut state = self.shared.state.lock().expect("relay lock");
        state.broken.insert(method.to_owned());
    }

    pub fn silence(&self, method: &str, key: &str) {
        let mut state = self.shared.state.lock().expect("relay lock");
        state.silent.insert((method.to_owned(), key.to_owned()));
    }

    pub fn mend(&self) {
        let mut state = self.shared.state.lock().expect("relay lock");
        state.broken.clear();
        state.silent.clear();
        drop(state);
        self.shared.changed.notify_all();
    }

    pub fn deletes(&self, key: &str) -> usize {
        let state = self.shared.state.lock().expect("relay lock");
        state.entered.get(key).copied().unwrap_or(0)
    }

    pub fn reads(&self, key: &str) -> usize {
        let state = self.shared.state.lock().expect("relay lock");
        state.read.get(key).copied().unwrap_or(0)
    }

    pub async fn wait_for(&self, key: &str, deletes: usize) {
        let deadline = Instant::now() + EVENT_TIMEOUT;
        while self.deletes(key) < deletes {
            assert!(
                Instant::now() < deadline,
                "the relay saw {} of {deletes} deletes of {key}",
                self.deletes(key)
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

impl Drop for Relay {
    fn drop(&mut self) {
        *self.open.lock().expect("relay lock") = false;
        let mut state = self.shared.state.lock().expect("relay lock");
        state.held.clear();
        state.silent.clear();
        drop(state);
        self.shared.changed.notify_all();
        let _ = TcpStream::connect(&self.address);
    }
}

fn serve(mut stream: &TcpStream, relay: &Shared, backend: &str) {
    let Some(request) = Request::read(stream) else {
        return;
    };
    let broken = {
        let silenced = (request.method.clone(), request.key());
        let mut state = relay.state.lock().expect("relay lock");
        if request.method == "GET" {
            *state.read.entry(request.key()).or_default() += 1;
        }
        let state = relay
            .changed
            .wait_while(state, |state| state.silent.contains(&silenced))
            .expect("relay lock");
        state.broken.contains(&request.method)
    };
    if broken {
        let _ = stream.write_all(
            b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        );
        return;
    }
    if !request.deletes_an_object() {
        let _ = stream.write_all(&forward(backend, &request));
        return;
    }
    let key = request.key();
    let mut state = relay.state.lock().expect("relay lock");
    let nth = *state
        .entered
        .entry(key.clone())
        .and_modify(|seen| *seen += 1)
        .or_insert(1)
        - 1;
    let act = state
        .plan
        .get_mut(&key)
        .and_then(VecDeque::pop_front)
        .unwrap_or(Act::Pass);
    let gate = (key, nth);
    let (state, waited) = relay
        .changed
        .wait_timeout_while(state, GATE_TIMEOUT, |state| state.held.contains(&gate))
        .expect("relay lock");
    drop(state);
    assert!(!waited.timed_out(), "{gate:?} stayed held");
    match act {
        Act::Pass => {
            let _ = stream.write_all(&forward(backend, &request));
        }
        Act::Refuse => {
            let body = "<Error><Code>AccessDenied</Code><Message>Refused</Message></Error>";
            let _ = write!(
                stream,
                "HTTP/1.1 403 Forbidden\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        }
        Act::Lose => {}
    }
}

fn forward(backend: &str, request: &Request) -> Vec<u8> {
    let mut upstream = TcpStream::connect(backend).expect("connect to the bucket");
    upstream
        .set_read_timeout(Some(EVENT_TIMEOUT))
        .expect("set the read timeout");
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
        .expect("send to the bucket");
    let mut response = Vec::new();
    upstream
        .read_to_end(&mut response)
        .expect("read the answer of the bucket");
    let end = response
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .expect("the head of the answer");
    let head = String::from_utf8(response[..end].to_vec()).expect("an ASCII head");
    let mut rewritten = String::new();
    for line in head
        .split("\r\n")
        .filter(|line| !line.to_ascii_lowercase().starts_with("connection:"))
    {
        rewritten.push_str(line);
        rewritten.push_str("\r\n");
    }
    rewritten.push_str("Connection: close\r\n\r\n");
    let mut forwarded = rewritten.into_bytes();
    forwarded.extend_from_slice(&response[end + 4..]);
    forwarded
}
