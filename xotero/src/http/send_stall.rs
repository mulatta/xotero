use std::future::Future;
use std::io::{self, IoSlice};
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{ready, Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::{Instant, Sleep};

use crate::limits::KIB;
use crate::memory::Memory;

// hyper doubles the read buffer of a connection whenever one read fills it, and keeps it.
const MOST_READ: usize = 4 * KIB;

pub(crate) struct Listener {
    inner: TcpListener,
    bound: Duration,
    memory: Arc<Memory>,
    patience: Duration,
}

impl Listener {
    pub(crate) fn new(
        inner: TcpListener,
        bound: Duration,
        memory: Arc<Memory>,
        patience: Duration,
    ) -> Self {
        Self {
            inner,
            bound,
            memory,
            patience,
        }
    }
}

impl axum::serve::Listener for Listener {
    type Io = Connection;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Connection, SocketAddr) {
        let (io, address) = axum::serve::Listener::accept(&mut self.inner).await;
        let connection = Connection {
            io,
            bound: self.bound,
            stalled: None,
            memory: Arc::clone(&self.memory),
            patience: self.patience,
            unsent: None,
        };
        (connection, address)
    }

    fn local_addr(&self) -> io::Result<SocketAddr> {
        self.inner.local_addr()
    }
}

pub(crate) struct Connection {
    io: TcpStream,
    bound: Duration,
    stalled: Option<Pin<Box<Sleep>>>,
    memory: Arc<Memory>,
    patience: Duration,
    unsent: Option<Pin<Box<Sleep>>>,
}

impl Connection {
    fn progress(
        &mut self,
        cx: &mut Context<'_>,
        written: Poll<io::Result<usize>>,
    ) -> Poll<io::Result<usize>> {
        if written.is_ready() {
            self.stalled = None;
            return written;
        }
        let stalled = self
            .stalled
            .get_or_insert_with(|| Box::pin(tokio::time::sleep(self.bound)));
        if stalled.as_mut().poll(cx).is_ready() {
            tracing::warn!(
                bound_s = self.bound.as_secs(),
                "closed a connection whose response made no progress"
            );
            return Poll::Ready(Err(io::ErrorKind::TimedOut.into()));
        }
        ready!(self.gives_way(cx));
        tracing::warn!("closed a connection whose response kept memory that a request waits for");
        Poll::Ready(Err(io::ErrorKind::TimedOut.into()))
    }

    fn gives_way(&mut self, cx: &mut Context<'_>) -> Poll<()> {
        let unsent = self
            .unsent
            .get_or_insert_with(|| Box::pin(tokio::time::sleep(self.patience)));
        loop {
            ready!(unsent.as_mut().poll(cx));
            if self.memory.wanted() {
                return Poll::Ready(());
            }
            unsent.as_mut().reset(Instant::now() + self.patience / 10);
        }
    }
}

impl AsyncRead for Connection {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let most = MOST_READ.min(buf.remaining());
        let mut part = ReadBuf::new(buf.initialize_unfilled_to(most));
        ready!(Pin::new(&mut self.io).poll_read(cx, &mut part))?;
        let read = part.filled().len();
        buf.advance(read);
        Poll::Ready(Ok(()))
    }
}

impl AsyncWrite for Connection {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        let written = Pin::new(&mut self.io).poll_write(cx, buf);
        self.progress(cx, written)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        let written = Pin::new(&mut self.io).poll_write_vectored(cx, bufs);
        self.progress(cx, written)
    }

    fn is_write_vectored(&self) -> bool {
        self.io.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.unsent = None;
        Pin::new(&mut self.io).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}
