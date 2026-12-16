use std::collections::hash_map::Entry;
use std::collections::{HashMap, VecDeque};
use std::ops::{Deref, DerefMut};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use sqlx::{PgConnection, PgPool, Postgres, Transaction};
use tokio::sync::oneshot;

use super::MutationProof;
use crate::domain::{LibraryId, UserId};

struct Rotation<W> {
    accounts: VecDeque<UserId>,
    waiting: HashMap<UserId, VecDeque<W>>,
}

impl<W> Default for Rotation<W> {
    fn default() -> Self {
        Self {
            accounts: VecDeque::new(),
            waiting: HashMap::new(),
        }
    }
}

impl<W> Rotation<W> {
    fn push(&mut self, account: UserId, waiter: W) {
        let queue = self.waiting.entry(account).or_default();
        if queue.is_empty() {
            self.accounts.push_back(account);
        }
        queue.push_back(waiter);
    }

    fn next(&mut self, finished: UserId) -> Option<(UserId, W)> {
        if self.accounts.len() > 1 && self.accounts.front() == Some(&finished) {
            self.accounts.rotate_left(1);
        }
        let account = self.accounts.pop_front()?;
        let Entry::Occupied(mut queue) = self.waiting.entry(account) else {
            unreachable!("an account in rotation has waiters");
        };
        let waiter = queue
            .get_mut()
            .pop_front()
            .expect("an account in rotation has waiters");
        if queue.get().is_empty() {
            queue.remove();
        } else {
            self.accounts.push_back(account);
        }
        Some((account, waiter))
    }

    fn remove(&mut self, account: UserId, leaving: impl Fn(&W) -> bool) {
        let Entry::Occupied(mut queue) = self.waiting.entry(account) else {
            return;
        };
        queue.get_mut().retain(|waiter| !leaving(waiter));
        if queue.get().is_empty() {
            queue.remove();
            self.accounts.retain(|waiting| *waiting != account);
        }
    }
}

struct Waiter {
    id: u64,
    turn: oneshot::Sender<Turn>,
}

#[derive(Default)]
struct Libraries {
    held: HashMap<LibraryId, Rotation<Waiter>>,
    next_id: u64,
}

type Shared = Arc<Mutex<Libraries>>;

fn lock(libraries: &Shared) -> MutexGuard<'_, Libraries> {
    libraries.lock().unwrap_or_else(PoisonError::into_inner)
}

pub(super) struct Turn {
    libraries: Option<Shared>,
    library: LibraryId,
    account: UserId,
}

impl Drop for Turn {
    fn drop(&mut self) {
        let Some(libraries) = self.libraries.take() else {
            return;
        };
        let mut held = lock(&libraries);
        let Some(rotation) = held.held.get_mut(&self.library) else {
            return;
        };
        while let Some((account, waiter)) = rotation.next(self.account) {
            let turn = Turn {
                libraries: Some(Arc::clone(&libraries)),
                library: self.library,
                account,
            };
            match waiter.turn.send(turn) {
                Ok(()) => return,
                Err(mut abandoned) => abandoned.libraries = None,
            }
        }
        held.held.remove(&self.library);
    }
}

struct Queued {
    libraries: Shared,
    library: LibraryId,
    account: UserId,
    id: u64,
}

impl Drop for Queued {
    fn drop(&mut self) {
        if let Some(rotation) = lock(&self.libraries).held.get_mut(&self.library) {
            rotation.remove(self.account, |waiter| waiter.id == self.id);
        }
    }
}

#[derive(Clone)]
pub struct Writers {
    pool: PgPool,
    libraries: Shared,
}

impl Writers {
    pub fn new(pool: PgPool) -> Self {
        Self {
            pool,
            libraries: Shared::default(),
        }
    }

    pub(super) fn pool(&self) -> &PgPool {
        &self.pool
    }

    pub(super) async fn turn(&self, library: LibraryId, account: UserId) -> sqlx::Result<Turn> {
        let (receiver, _queued) = {
            let mut guard = lock(&self.libraries);
            let Libraries { held, next_id } = &mut *guard;
            let rotation = match held.entry(library) {
                Entry::Vacant(idle) => {
                    idle.insert(Rotation::default());
                    return Ok(Turn {
                        libraries: Some(Arc::clone(&self.libraries)),
                        library,
                        account,
                    });
                }
                Entry::Occupied(busy) => busy.into_mut(),
            };
            let id = *next_id;
            *next_id += 1;
            let (turn, receiver) = oneshot::channel();
            rotation.push(account, Waiter { id, turn });
            let queued = Queued {
                libraries: Arc::clone(&self.libraries),
                library,
                account,
                id,
            };
            (receiver, queued)
        };
        let deadline = self.pool.options().get_acquire_timeout();
        match tokio::time::timeout(deadline, receiver).await {
            Ok(Ok(turn)) => Ok(turn),
            _ => {
                tracing::warn!(library = library.get(), "library turn unavailable");
                Err(sqlx::Error::PoolTimedOut)
            }
        }
    }

    pub(super) async fn begin_library(&self, turn: Option<Turn>) -> sqlx::Result<LibraryTx> {
        let tx = self.pool.begin().await?;
        Ok(LibraryTx {
            open: Some((tx, turn)),
        })
    }
}

enum End {
    Commit,
    Rollback,
}

fn end(
    tx: Transaction<'static, Postgres>,
    turn: Option<Turn>,
    end: End,
) -> tokio::task::JoinHandle<sqlx::Result<()>> {
    tokio::spawn(async move {
        let ended = match end {
            End::Commit => tx.commit().await,
            End::Rollback => tx.rollback().await,
        };
        drop(turn);
        ended
    })
}

pub(super) struct LibraryTx {
    open: Option<(Transaction<'static, Postgres>, Option<Turn>)>,
}

impl LibraryTx {
    pub(super) async fn commit(mut self) -> sqlx::Result<()> {
        self.finish(End::Commit).await
    }

    pub(super) async fn rollback(mut self) -> sqlx::Result<()> {
        self.finish(End::Rollback).await
    }

    async fn finish(&mut self, ending: End) -> sqlx::Result<()> {
        let (tx, turn) = self.open.take().expect("a library transaction is open");
        end(tx, turn, ending)
            .await
            .unwrap_or(Err(sqlx::Error::WorkerCrashed))
    }
}

impl Drop for LibraryTx {
    fn drop(&mut self) {
        if let Some((tx, turn)) = self.open.take() {
            drop(end(tx, turn, End::Rollback));
        }
    }
}

impl Deref for LibraryTx {
    type Target = PgConnection;

    fn deref(&self) -> &PgConnection {
        &self.open.as_ref().expect("a library transaction is open").0
    }
}

impl DerefMut for LibraryTx {
    fn deref_mut(&mut self) -> &mut PgConnection {
        &mut self.open.as_mut().expect("a library transaction is open").0
    }
}

pub(crate) struct WriterTx<'p> {
    tx: LibraryTx,
    proof: &'p MutationProof<'p>,
}

impl<'p> WriterTx<'p> {
    pub(super) fn proof(&self) -> &'p MutationProof<'p> {
        self.proof
    }

    pub(super) async fn commit(self) -> sqlx::Result<()> {
        self.tx.commit().await
    }

    pub(super) async fn rollback(self) -> sqlx::Result<()> {
        self.tx.rollback().await
    }
}

impl Deref for WriterTx<'_> {
    type Target = PgConnection;

    fn deref(&self) -> &PgConnection {
        &self.tx
    }
}

impl DerefMut for WriterTx<'_> {
    fn deref_mut(&mut self) -> &mut PgConnection {
        &mut self.tx
    }
}

impl MutationProof<'_> {
    pub(super) async fn begin(&self, writers: &Writers) -> sqlx::Result<WriterTx<'_>> {
        let turn = writers
            .turn(self.access.library_id, self.context.principal.user_id)
            .await?;
        Ok(WriterTx {
            tx: writers.begin_library(Some(turn)).await?,
            proof: self,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn account(id: i64) -> UserId {
        UserId::new(id).unwrap()
    }

    fn drain(rotation: &mut Rotation<&'static str>, mut finished: UserId) -> Vec<&'static str> {
        let mut order = Vec::new();
        while let Some((account, waiter)) = rotation.next(finished) {
            order.push(waiter);
            finished = account;
        }
        order
    }

    #[test]
    fn turns_alternate_between_accounts_in_arrival_order_within_each() {
        let mut rotation = Rotation::default();
        for (id, waiter) in [
            (1, "a1"),
            (1, "a2"),
            (2, "b1"),
            (1, "a3"),
            (3, "c1"),
            (2, "b2"),
        ] {
            rotation.push(account(id), waiter);
        }
        assert_eq!(
            drain(&mut rotation, account(9)),
            ["a1", "b1", "c1", "a2", "b2", "a3"]
        );
        assert!(rotation.accounts.is_empty() && rotation.waiting.is_empty());
    }

    #[test]
    fn the_account_that_just_ran_goes_after_another_waiting_account() {
        let mut rotation = Rotation::default();
        rotation.push(account(1), "a2");
        rotation.push(account(2), "b1");
        assert_eq!(drain(&mut rotation, account(1)), ["b1", "a2"]);
    }

    #[test]
    fn a_lone_account_keeps_its_turns() {
        let mut rotation = Rotation::default();
        rotation.push(account(1), "a2");
        rotation.push(account(1), "a3");
        assert_eq!(drain(&mut rotation, account(1)), ["a2", "a3"]);
    }

    #[test]
    fn a_waiter_that_leaves_loses_only_its_own_place() {
        let mut rotation = Rotation::default();
        for (id, waiter) in [(1, "a1"), (2, "b1"), (1, "a2"), (3, "c1")] {
            rotation.push(account(id), waiter);
        }
        rotation.remove(account(2), |waiter| *waiter == "b1");
        rotation.remove(account(1), |waiter| *waiter == "a1");
        assert_eq!(rotation.accounts, [account(1), account(3)]);
        assert_eq!(drain(&mut rotation, account(9)), ["a2", "c1"]);
    }
}
