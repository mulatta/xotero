use std::collections::hash_map::Entry;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use tokio::sync::oneshot;

use crate::domain::{LibraryId, UserId};

const ACCOUNT_WAITERS: usize = 256;
const TOTAL_WAITERS: usize = 4096;

type Pair = (UserId, LibraryId);

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Refusal {
    Account,
    Total,
    Deadline,
}

impl Refusal {
    pub(crate) fn reason(self) -> &'static str {
        match self {
            Self::Account => "account waiters",
            Self::Total => "total waiters",
            Self::Deadline => "deadline",
        }
    }
}

enum Admitted<W> {
    One,
    Two(VecDeque<(u64, W)>),
}

struct Queue<W> {
    pairs: HashMap<Pair, Admitted<W>>,
    waiting: HashMap<UserId, usize>,
    total: usize,
    next_id: u64,
}

impl<W> Default for Queue<W> {
    fn default() -> Self {
        Self {
            pairs: HashMap::new(),
            waiting: HashMap::new(),
            total: 0,
            next_id: 0,
        }
    }
}

impl<W> Queue<W> {
    fn enter(&mut self, pair: Pair, waiter: impl FnOnce() -> W) -> Result<Option<u64>, Refusal> {
        let admitted = match self.pairs.entry(pair) {
            Entry::Vacant(idle) => {
                idle.insert(Admitted::One);
                return Ok(None);
            }
            Entry::Occupied(busy) => busy.into_mut(),
        };
        let waiters = match admitted {
            Admitted::One => {
                *admitted = Admitted::Two(VecDeque::new());
                return Ok(None);
            }
            Admitted::Two(waiters) => waiters,
        };
        let account = self.waiting.get(&pair.0).copied().unwrap_or(0);
        if account >= ACCOUNT_WAITERS {
            return Err(Refusal::Account);
        }
        if self.total >= TOTAL_WAITERS {
            return Err(Refusal::Total);
        }
        let id = self.next_id;
        self.next_id += 1;
        waiters.push_back((id, waiter()));
        self.waiting.insert(pair.0, account + 1);
        self.total += 1;
        Ok(Some(id))
    }

    fn release(&mut self, pair: Pair) -> Option<W> {
        let Entry::Occupied(mut admitted) = self.pairs.entry(pair) else {
            return None;
        };
        let Admitted::Two(waiters) = admitted.get_mut() else {
            admitted.remove();
            return None;
        };
        let Some((_, waiter)) = waiters.pop_front() else {
            *admitted.get_mut() = Admitted::One;
            return None;
        };
        self.stop_waiting(pair.0);
        Some(waiter)
    }

    fn leave(&mut self, pair: Pair, id: u64) {
        let Some(Admitted::Two(waiters)) = self.pairs.get_mut(&pair) else {
            return;
        };
        let Some(place) = waiters.iter().position(|(waiting, _)| *waiting == id) else {
            return;
        };
        waiters.remove(place);
        self.stop_waiting(pair.0);
    }

    fn stop_waiting(&mut self, account: UserId) {
        self.total -= 1;
        if let Entry::Occupied(mut count) = self.waiting.entry(account) {
            *count.get_mut() -= 1;
            if *count.get() == 0 {
                count.remove();
            }
        }
    }
}

type Shared = Arc<Mutex<Queue<oneshot::Sender<Slot>>>>;

fn lock(queue: &Shared) -> MutexGuard<'_, Queue<oneshot::Sender<Slot>>> {
    queue.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(crate) struct Admission {
    queue: Shared,
    deadline: Duration,
}

pub(crate) struct Slot {
    queue: Option<Shared>,
    pair: Pair,
}

impl Drop for Slot {
    fn drop(&mut self) {
        let Some(queue) = self.queue.take() else {
            return;
        };
        let mut waiters = lock(&queue);
        while let Some(waiter) = waiters.release(self.pair) {
            let slot = Slot {
                queue: Some(Arc::clone(&queue)),
                pair: self.pair,
            };
            match waiter.send(slot) {
                Ok(()) => return,
                Err(mut abandoned) => abandoned.queue = None,
            }
        }
    }
}

struct Waiting {
    queue: Shared,
    pair: Pair,
    id: u64,
}

impl Drop for Waiting {
    fn drop(&mut self) {
        lock(&self.queue).leave(self.pair, self.id);
    }
}

impl Admission {
    pub(crate) fn new(deadline: Duration) -> Self {
        Self {
            queue: Shared::default(),
            deadline,
        }
    }

    pub(crate) async fn admit(&self, account: UserId, library: LibraryId) -> Result<Slot, Refusal> {
        let pair = (account, library);
        let mut receiver = None;
        let id = lock(&self.queue).enter(pair, || {
            let (sender, waiting) = oneshot::channel();
            receiver = Some(waiting);
            sender
        })?;
        let (Some(id), Some(receiver)) = (id, receiver) else {
            return Ok(Slot {
                queue: Some(Arc::clone(&self.queue)),
                pair,
            });
        };
        let _waiting = Waiting {
            queue: Arc::clone(&self.queue),
            pair,
            id,
        };
        match tokio::time::timeout(self.deadline, receiver).await {
            Ok(Ok(slot)) => Ok(slot),
            _ => Err(Refusal::Deadline),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(account: i64, library: i64) -> Pair {
        let id = |number: i64| format!("00000000-0000-0000-0000-{number:012x}");
        (
            UserId::parse(&id(account)).unwrap(),
            LibraryId::parse(&id(library)).unwrap(),
        )
    }

    #[test]
    fn two_run_per_pair_and_the_rest_wait_in_order() {
        let mut queue = Queue::default();
        let alice = pair(1, 11);
        assert_eq!(queue.enter(alice, || "first"), Ok(None));
        assert_eq!(queue.enter(alice, || "second"), Ok(None));
        assert_eq!(queue.enter(alice, || "third"), Ok(Some(0)));
        assert_eq!(queue.enter(alice, || "fourth"), Ok(Some(1)));
        assert_eq!(queue.enter(pair(1, 12), || "other library"), Ok(None));
        assert_eq!(queue.enter(pair(2, 11), || "other account"), Ok(None));
        assert_eq!(queue.release(alice), Some("third"));
        assert_eq!(queue.release(alice), Some("fourth"));
        assert_eq!(queue.release(alice), None);
        assert_eq!(queue.release(alice), None);
        assert!(!queue.pairs.contains_key(&alice));
        assert!(queue.waiting.is_empty());
        assert_eq!(queue.total, 0);
    }

    #[test]
    fn an_account_past_its_bound_is_refused_and_others_still_wait() {
        let mut queue = Queue::default();
        for library in 0..=ACCOUNT_WAITERS as i64 {
            let alice = pair(1, 100 + library);
            queue.enter(alice, || ()).unwrap();
            queue.enter(alice, || ()).unwrap();
            let waited = queue.enter(alice, || ());
            if library < ACCOUNT_WAITERS as i64 {
                assert!(matches!(waited, Ok(Some(_))));
            } else {
                assert_eq!(waited, Err(Refusal::Account));
            }
        }
        let bob = pair(2, 100);
        queue.enter(bob, || ()).unwrap();
        queue.enter(bob, || ()).unwrap();
        assert!(matches!(queue.enter(bob, || ()), Ok(Some(_))));
    }

    #[test]
    fn the_total_bound_refuses_every_account() {
        let mut queue = Queue::default();
        for account in 0..TOTAL_WAITERS as i64 {
            let full = pair(1 + account, 11);
            queue.enter(full, || ()).unwrap();
            queue.enter(full, || ()).unwrap();
            assert!(matches!(queue.enter(full, || ()), Ok(Some(_))));
        }
        let late = pair(1 + TOTAL_WAITERS as i64, 11);
        queue.enter(late, || ()).unwrap();
        queue.enter(late, || ()).unwrap();
        assert_eq!(queue.enter(late, || ()), Err(Refusal::Total));
    }

    #[test]
    fn a_waiter_that_leaves_gives_back_its_place_and_its_count() {
        let mut queue = Queue::default();
        let alice = pair(1, 11);
        queue.enter(alice, || "first").unwrap();
        queue.enter(alice, || "second").unwrap();
        let leaving = queue.enter(alice, || "leaving").unwrap().unwrap();
        queue.enter(alice, || "staying").unwrap();
        queue.leave(alice, leaving);
        queue.leave(alice, leaving);
        assert_eq!(queue.waiting[&alice.0], 1);
        assert_eq!(queue.total, 1);
        assert_eq!(queue.release(alice), Some("staying"));
        assert!(queue.waiting.is_empty());
        assert_eq!(queue.total, 0);
    }

    #[tokio::test]
    async fn a_waiter_runs_when_a_slot_is_released_and_gives_up_at_the_deadline() {
        let admission = Admission::new(Duration::from_millis(50));
        let (alice, library) = pair(1, 11);
        let first = admission.admit(alice, library).await.unwrap();
        let _second = admission.admit(alice, library).await.unwrap();
        assert_eq!(
            admission.admit(alice, library).await.err(),
            Some(Refusal::Deadline)
        );
        let third = admission.admit(alice, library);
        tokio::pin!(third);
        assert!(futures_poll_once(third.as_mut()).await.is_none());
        drop(first);
        assert!(third.await.is_ok());
        let queue = lock(&admission.queue);
        assert!(queue.waiting.is_empty());
        assert_eq!(queue.total, 0);
    }

    #[tokio::test]
    async fn released_slots_empty_the_queue() {
        let admission = Admission::new(Duration::from_secs(5));
        let (alice, library) = pair(1, 11);
        let first = admission.admit(alice, library).await.unwrap();
        let second = admission.admit(alice, library).await.unwrap();
        let mut canceled = Box::pin(admission.admit(alice, library));
        assert!(futures_poll_once(canceled.as_mut()).await.is_none());
        drop(canceled);
        drop(first);
        drop(second);
        assert!(lock(&admission.queue).pairs.is_empty());
    }

    async fn futures_poll_once<F: std::future::Future + Unpin>(future: F) -> Option<F::Output> {
        let mut future = future;
        std::future::poll_fn(|context| {
            std::task::Poll::Ready(match std::pin::Pin::new(&mut future).poll(context) {
                std::task::Poll::Ready(output) => Some(output),
                std::task::Poll::Pending => None,
            })
        })
        .await
    }
}
