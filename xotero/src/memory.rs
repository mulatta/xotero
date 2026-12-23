use std::future::Future;
use std::sync::Arc;

use axum::body::{Body, Bytes};
use axum::response::Response;
use tokio::time::Instant;

use crate::http::routes::{Work, ROUTES};
use crate::limits::{CONNECTION, IDLE, MIB};
use crate::store::Holder;
use crate::turns::{Pass, Turns};

const SMALL_CHUNKS: usize = 8 * MIB;

pub(crate) fn largest_reserve() -> usize {
    ROUTES
        .iter()
        .map(|route| route.work.reserve())
        .max()
        .unwrap_or(0)
}

pub(crate) fn room(total: usize, connections: usize) -> Result<usize, String> {
    let kept = IDLE.saturating_add(connections.saturating_mul(CONNECTION));
    let largest = largest_reserve();
    let room = total.saturating_sub(kept);
    if room < largest {
        let least = kept.saturating_add(largest);
        return Err(format!(
            "XOTERO_MEMORY_BYTES is {total} and must be at least {least}: {IDLE} for the idle \
             server, {CONNECTION} for each of the {connections} connections of the pool, and \
             {largest} for the largest request"
        ));
    }
    Ok(room)
}

#[derive(Clone)]
pub(crate) struct Held(#[allow(dead_code)] Arc<Reserve>);

struct Reserve {
    work: Work,
    _pass: Pass<(), Holder>,
}

impl Drop for Reserve {
    fn drop(&mut self) {
        if self.work.reserve() > SMALL_CHUNKS {
            return_free_pages();
        }
    }
}

fn return_free_pages() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    unsafe {
        libc::malloc_trim(0);
    }
}

tokio::task_local! {
    static HELD: Held;
}

pub(crate) fn held() -> Option<Held> {
    HELD.try_with(Held::clone).ok()
}

pub(crate) fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> T + Send + 'static,
) -> tokio::task::JoinHandle<T> {
    let held = held();
    tokio::task::spawn_blocking(move || {
        let _held = held;
        work()
    })
}

struct Answer {
    bytes: Bytes,
    _held: Held,
}

impl AsRef<[u8]> for Answer {
    fn as_ref(&self) -> &[u8] {
        &self.bytes
    }
}

pub(crate) struct Memory(Turns<(), Holder>);

impl Memory {
    pub(crate) fn new(room: usize) -> Self {
        Self(Turns::new(room))
    }

    pub(crate) fn wanted(&self) -> bool {
        self.0.waited_for(())
    }

    pub(crate) async fn run(
        &self,
        holder: Holder,
        work: Work,
        deadline: Instant,
        request: impl Future<Output = Response>,
    ) -> Option<Response> {
        if work == Work::Nothing {
            return Some(request.await);
        }
        let pass = self
            .0
            .wait_for_weight((), holder, work.reserve(), deadline)
            .await?;
        let held = Held(Arc::new(Reserve { work, _pass: pass }));
        let (parts, body) = HELD.scope(held.clone(), request).await.into_parts();
        let body = match axum::body::to_bytes(body, usize::MAX).await {
            Ok(bytes) if !bytes.is_empty() => {
                Body::from(Bytes::from_owner(Answer { bytes, _held: held }))
            }
            _ => Body::empty(),
        };
        Some(Response::from_parts(parts, body))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_total_below_the_idle_server_its_connections_and_the_largest_request_is_refused() {
        let least = IDLE + 10 * CONNECTION + largest_reserve();
        assert_eq!(room(least, 10), Ok(largest_reserve()));
        let refused = room(least - 1, 10).unwrap_err();
        for number in [least - 1, least, IDLE, CONNECTION, 10, largest_reserve()] {
            assert!(refused.contains(&number.to_string()), "{refused}");
        }
        assert!(room(least, 11).is_err());
        assert!(room(usize::MAX, usize::MAX).is_err());
    }
}
