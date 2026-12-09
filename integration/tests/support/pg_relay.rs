use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::Shutdown;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const PROTOCOL_3_0: u32 = 196_608;
const SOCKET: &str = ".s.PGSQL.5432";
const COMMIT_QUERY: &[u8] = b"COMMIT\0";
const OUTCOME_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    ReplyWithheld {
        pid: i32,
        command_complete: Vec<u8>,
        ready_for_query: Vec<u8>,
    },
    Broken {
        pid: Option<i32>,
        error: String,
    },
}

#[derive(Default)]
struct Shared {
    sessions: Mutex<HashMap<i32, Arc<AtomicBool>>>,
    outcomes: Mutex<Vec<Outcome>>,
}

pub struct CommitRelay {
    dir: PathBuf,
    shared: Arc<Shared>,
}

impl CommitRelay {
    pub fn start(dir: &Path, upstream: &Path) -> Self {
        std::fs::create_dir(dir).unwrap_or_else(|e| panic!("create {}: {e}", dir.display()));
        let listener = UnixListener::bind(dir.join(SOCKET)).expect("bind commit relay");
        let shared = Arc::new(Shared::default());
        let (relay, upstream) = (shared.clone(), upstream.join(SOCKET));
        std::thread::spawn(move || {
            for client in listener.incoming() {
                let Ok(client) = client else { break };
                let (relay, upstream) = (relay.clone(), upstream.clone());
                std::thread::spawn(move || session(client, &upstream, &relay));
            }
        });
        Self {
            dir: dir.to_owned(),
            shared,
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    pub fn arm(&self, pid: i32) {
        let sessions = self.shared.sessions.lock().expect("relay sessions");
        let armed = sessions.get(&pid).unwrap_or_else(|| {
            panic!(
                "backend {pid} is not relayed: {:?}",
                sessions.keys().collect::<Vec<_>>()
            )
        });
        armed.store(true, Ordering::SeqCst);
    }

    pub async fn outcome(&self) -> Outcome {
        let deadline = Instant::now() + OUTCOME_TIMEOUT;
        loop {
            if let Some(outcome) = self.shared.outcomes.lock().expect("relay outcomes").pop() {
                return outcome;
            }
            assert!(
                Instant::now() < deadline,
                "the relay withheld no COMMIT reply"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

impl Drop for CommitRelay {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(self.dir.join(SOCKET));
    }
}

fn exact(stream: &mut UnixStream, length: usize) -> std::io::Result<Vec<u8>> {
    let mut data = vec![0; length];
    stream.read_exact(&mut data)?;
    Ok(data)
}

fn frame(stream: &mut UnixStream) -> std::io::Result<(u8, Vec<u8>, Vec<u8>)> {
    let header = exact(stream, 5)?;
    let length = u32::from_be_bytes(header[1..].try_into().expect("four length bytes"));
    assert!(length >= 4, "message length {length}");
    let body = exact(stream, length as usize - 4)?;
    Ok((header[0], header, body))
}

fn session(mut client: UnixStream, upstream: &Path, shared: &Shared) {
    let armed = Arc::new(AtomicBool::new(false));
    let commit = Arc::new(AtomicBool::new(false));
    let mut pid = None;
    let result = relay(&mut client, upstream, shared, &armed, &commit, &mut pid);
    if let Err(error) = result {
        if commit.load(Ordering::SeqCst) {
            shared
                .outcomes
                .lock()
                .expect("relay outcomes")
                .push(Outcome::Broken {
                    pid,
                    error: error.to_string(),
                });
        }
    }
    let _ = client.shutdown(Shutdown::Both);
    if let Some(pid) = pid {
        shared.sessions.lock().expect("relay sessions").remove(&pid);
    }
}

fn relay(
    client: &mut UnixStream,
    upstream: &Path,
    shared: &Shared,
    armed: &Arc<AtomicBool>,
    commit: &Arc<AtomicBool>,
    pid: &mut Option<i32>,
) -> std::io::Result<()> {
    let mut server = UnixStream::connect(upstream)?;
    let header = exact(client, 4)?;
    let length = u32::from_be_bytes(header[..].try_into().expect("four length bytes"));
    let startup = exact(client, length as usize - 4)?;
    let protocol = u32::from_be_bytes(startup[..4].try_into().expect("four protocol bytes"));
    assert_eq!(
        protocol, PROTOCOL_3_0,
        "sslmode=disable sends a plain startup"
    );
    server.write_all(&header)?;
    server.write_all(&startup)?;
    let (mut from_client, mut to_server) = (client.try_clone()?, server.try_clone()?);
    let (armed_frontend, commit_frontend) = (armed.clone(), commit.clone());
    std::thread::spawn(move || {
        while let Ok((kind, header, body)) = frame(&mut from_client) {
            if armed_frontend.load(Ordering::SeqCst) && kind == b'Q' && body == COMMIT_QUERY {
                commit_frontend.store(true, Ordering::SeqCst);
            }
            if to_server
                .write_all(&header)
                .and_then(|()| to_server.write_all(&body))
                .is_err()
            {
                break;
            }
        }
        let _ = to_server.shutdown(Shutdown::Both);
    });
    let mut command_complete = None;
    let result = loop {
        let (kind, header, body) = frame(&mut server)?;
        if kind == b'K' {
            let backend = i32::from_be_bytes(body[..4].try_into().expect("four pid bytes"));
            *pid = Some(backend);
            shared
                .sessions
                .lock()
                .expect("relay sessions")
                .insert(backend, armed.clone());
        }
        if !commit.load(Ordering::SeqCst) {
            client.write_all(&header)?;
            client.write_all(&body)?;
            continue;
        }
        match (kind, command_complete.take()) {
            (b'C', None) => command_complete = Some(body),
            (b'Z', Some(tag)) => {
                break Outcome::ReplyWithheld {
                    pid: pid.expect("BackendKeyData precedes COMMIT"),
                    command_complete: tag,
                    ready_for_query: body,
                }
            }
            (kind, _) => {
                break Outcome::Broken {
                    pid: *pid,
                    error: format!("unexpected {:?} after COMMIT", char::from(kind)),
                }
            }
        }
    };
    let _ = server.shutdown(Shutdown::Both);
    shared.outcomes.lock().expect("relay outcomes").push(result);
    Ok(())
}
