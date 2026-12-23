use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::task::JoinHandle;

use super::services::Services;

const BEGIN: &[u8] = b"BEGIN\0";
const SOCKET: &str = ".s.PGSQL.5432";

pub struct SlowBegin {
    pub dir: PathBuf,
    armed: Arc<AtomicBool>,
    task: JoinHandle<()>,
}

impl SlowBegin {
    pub fn start(services: &Services, name: &str, wait: Duration) -> Self {
        let dir = services.socket_dir().join(name);
        std::fs::create_dir(&dir).expect("create the socket directory");
        let listener = UnixListener::bind(dir.join(SOCKET)).expect("bind the relay");
        let backend = services.socket_dir().join(SOCKET);
        let armed = Arc::new(AtomicBool::new(false));
        let arm = Arc::clone(&armed);
        let task = tokio::spawn(async move {
            while let Ok((client, _)) = listener.accept().await {
                let server = UnixStream::connect(&backend).await.expect("PostgreSQL");
                tokio::spawn(relay(client, server, Arc::clone(&arm), wait));
            }
        });
        Self { dir, armed, task }
    }

    pub fn arm(&self) {
        self.armed.store(true, Ordering::Relaxed);
    }

    pub fn held_one(&self) -> bool {
        !self.armed.load(Ordering::Relaxed)
    }
}

impl Drop for SlowBegin {
    fn drop(&mut self) {
        self.task.abort();
    }
}

async fn relay(client: UnixStream, server: UnixStream, armed: Arc<AtomicBool>, wait: Duration) {
    let (mut from_client, mut to_client) = client.into_split();
    let (mut from_server, mut to_server) = server.into_split();
    tokio::spawn(async move { tokio::io::copy(&mut from_server, &mut to_client).await });
    let mut chunk = vec![0; 64 * 1024];
    while let Ok(count @ 1..) = from_client.read(&mut chunk).await {
        let begins = chunk[..count]
            .windows(BEGIN.len())
            .any(|sent| sent == BEGIN);
        if begins && armed.swap(false, Ordering::Relaxed) {
            tokio::time::sleep(wait).await;
        }
        if to_server.write_all(&chunk[..count]).await.is_err() {
            return;
        }
    }
}
