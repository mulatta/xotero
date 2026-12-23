use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::Notify;
use tokio::task::JoinHandle;

use super::services::Services;

static NEXT: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone, Debug)]
pub struct Asked {
    pub line: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Asked {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(held, _)| held == name)
            .map(|(_, value)| value.as_str())
    }

    pub fn text(&self) -> String {
        String::from_utf8(self.body.clone()).expect("a body in UTF-8")
    }
}

pub enum Reply {
    Whole(Vec<u8>),
    After(Duration, Vec<u8>),
    Released(Arc<Notify>, Vec<u8>),
    Endless(Vec<u8>, Vec<u8>, Duration),
}

pub fn answer(status: &str, content_type: &str, body: &[u8]) -> Vec<u8> {
    let mut bytes = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\n\
         Connection: close\r\n\r\n",
        body.len()
    )
    .into_bytes();
    bytes.extend_from_slice(body);
    bytes
}

pub fn json(body: &serde_json::Value) -> Reply {
    Reply::Whole(answer(
        "200 OK",
        "application/json",
        body.to_string().as_bytes(),
    ))
}

pub struct Fake {
    path: PathBuf,
    asked: Arc<Mutex<Vec<Asked>>>,
    task: JoinHandle<()>,
}

impl Fake {
    pub fn start(
        services: &Services,
        reply: impl Fn(&Asked) -> Reply + Send + Sync + 'static,
    ) -> Self {
        let path = services.socket_dir().join(format!(
            "translator{}.sock",
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let listener = UnixListener::bind(&path)
            .unwrap_or_else(|error| panic!("bind {}: {error}", path.display()));
        let asked = Arc::new(Mutex::new(Vec::new()));
        let reply = Arc::new(reply);
        let seen = Arc::clone(&asked);
        let task = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    return;
                };
                let (seen, reply) = (Arc::clone(&seen), Arc::clone(&reply));
                tokio::spawn(async move {
                    let _ = serve(stream, &seen, reply.as_ref()).await;
                });
            }
        });
        Self { path, asked, task }
    }

    pub fn socket(&self) -> String {
        self.path.display().to_string()
    }

    pub fn asked(&self) -> Vec<Asked> {
        self.asked.lock().expect("requests of the fake").clone()
    }

    pub fn forget(&self) {
        self.asked.lock().expect("requests of the fake").clear();
    }

    pub async fn asked_at_least(&self, count: usize) -> Vec<Asked> {
        for _ in 0..400 {
            let asked = self.asked();
            if asked.len() >= count {
                return asked;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("the fake got fewer than {count} requests");
    }
}

impl Drop for Fake {
    fn drop(&mut self) {
        self.task.abort();
        let _ = std::fs::remove_file(&self.path);
    }
}

async fn serve(
    mut stream: UnixStream,
    seen: &Mutex<Vec<Asked>>,
    reply: &(dyn Fn(&Asked) -> Reply + Send + Sync),
) -> std::io::Result<()> {
    let mut bytes = Vec::new();
    let head = loop {
        if let Some(end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            break end;
        }
        let mut chunk = [0; 16 * 1024];
        let count = stream.read(&mut chunk).await?;
        if count == 0 {
            return Ok(());
        }
        bytes.extend_from_slice(&chunk[..count]);
    };
    let text = String::from_utf8_lossy(&bytes[..head]).into_owned();
    let mut lines = text.split("\r\n");
    let line = lines.next().unwrap_or_default().to_owned();
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    let length = headers
        .iter()
        .find(|(name, _)| name == "content-length")
        .and_then(|(_, value)| value.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = bytes.split_off(head + 4);
    while body.len() < length {
        let mut chunk = [0; 64 * 1024];
        let count = stream.read(&mut chunk).await?;
        if count == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..count]);
    }
    let asked = Asked {
        line,
        headers,
        body,
    };
    seen.lock()
        .expect("requests of the fake")
        .push(asked.clone());
    match reply(&asked) {
        Reply::Whole(bytes) => stream.write_all(&bytes).await?,
        Reply::After(wait, bytes) => {
            tokio::time::sleep(wait).await;
            stream.write_all(&bytes).await?;
        }
        Reply::Released(release, bytes) => {
            release.notified().await;
            stream.write_all(&bytes).await?;
        }
        Reply::Endless(head, piece, every) => {
            stream.write_all(&head).await?;
            loop {
                stream.write_all(&piece).await?;
                tokio::time::sleep(every).await;
            }
        }
    }
    stream.shutdown().await
}
