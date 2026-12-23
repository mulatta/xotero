use std::borrow::Cow;
use std::ops::{Deref, DerefMut};
use std::time::Duration;

use sha2::{Digest, Sha256};
use sqlx::pool::PoolConnection;
use sqlx::postgres::PgTransactionManager;
use sqlx::{PgConnection, PgPool, Postgres, TransactionManager};
use tokio::sync::oneshot;
use tokio::time::Instant;

use crate::domain::{LibraryId, RequestContext, UserId};
use crate::memory::{self, Held};
use crate::turns::{Pass, Turns};

#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub enum Holder {
    Account(UserId),
    Credential(u64),
    Anonymous,
    Health,
    Collector,
}

impl Holder {
    pub fn of(context: &RequestContext) -> Self {
        Self::Account(context.principal.user_id)
    }

    pub fn credential(presented: &[u8]) -> Self {
        let digest = Sha256::digest(presented);
        let mut prefix = [0; 8];
        prefix.copy_from_slice(&digest[..8]);
        Self::Credential(u64::from_le_bytes(prefix))
    }
}

type Checkout = Pass<(), Holder>;
pub(super) type WriterTurn = Pass<LibraryId, UserId>;

#[derive(Clone)]
pub struct Store {
    pool: PgPool,
    checkouts: Turns<(), Holder>,
    libraries: Turns<LibraryId, UserId>,
}

impl Store {
    pub fn new(pool: PgPool) -> Self {
        let capacity = pool.options().get_max_connections() as usize;
        Self {
            pool,
            checkouts: Turns::new(capacity),
            libraries: Turns::new(1),
        }
    }

    pub fn acquire_timeout(&self) -> Duration {
        self.pool.options().get_acquire_timeout()
    }

    pub fn on(&self, holder: Holder) -> Db<'_> {
        Db {
            store: self,
            holder,
        }
    }

    pub(super) async fn turn(
        &self,
        library: LibraryId,
        account: UserId,
    ) -> sqlx::Result<WriterTurn> {
        let deadline = Instant::now() + self.acquire_timeout();
        match self.libraries.wait(library, account, deadline).await {
            Some(turn) => Ok(turn),
            None => {
                tracing::warn!(%library, "library turn unavailable");
                Err(sqlx::Error::PoolTimedOut)
            }
        }
    }

    pub(super) async fn begin_turn(&self, turn: WriterTurn) -> sqlx::Result<Tx> {
        let conn = self.on(Holder::Account(turn.key())).acquire().await?;
        Tx::begin(conn, None, Some(turn)).await
    }
}

#[derive(Clone, Copy)]
pub struct Db<'s> {
    store: &'s Store,
    holder: Holder,
}

impl<'s> Db<'s> {
    pub(super) fn store(self) -> &'s Store {
        self.store
    }

    pub async fn acquire(self) -> sqlx::Result<Conn> {
        let started = Instant::now();
        let checkout = self.checkout(started + self.store.acquire_timeout()).await;
        crate::http::log::waited_for_connection(started.elapsed());
        checkout
    }

    async fn checkout(self, deadline: Instant) -> sqlx::Result<Conn> {
        let turn = self
            .store
            .checkouts
            .wait((), self.holder, deadline)
            .await
            .ok_or(sqlx::Error::PoolTimedOut)?;
        let conn = tokio::time::timeout_at(deadline, self.store.pool.acquire())
            .await
            .map_err(|_| sqlx::Error::PoolTimedOut)??;
        Ok(Conn {
            live: Some((conn, turn, memory::held())),
            opening: false,
        })
    }

    pub async fn begin(self) -> sqlx::Result<Tx> {
        Tx::begin(self.acquire().await?, None, None).await
    }

    pub async fn run<T>(
        self,
        work: impl AsyncFnOnce(&mut PgConnection) -> sqlx::Result<T>,
    ) -> sqlx::Result<T> {
        work(&mut *self.acquire().await?).await
    }
}

pub struct Conn {
    live: Option<(PoolConnection<Postgres>, Checkout, Option<Held>)>,
    opening: bool,
}

impl Drop for Conn {
    fn drop(&mut self) {
        let Some((mut conn, turn, held)) = self.live.take() else {
            return;
        };
        let opening = self.opening;
        tokio::spawn(async move {
            // sqlx 0.8.6 does not roll back a BEGIN whose answer nobody awaited.
            if opening {
                let _ = conn.close().await;
            } else {
                conn.return_to_pool().await;
            }
            drop((turn, held));
        });
    }
}

impl Deref for Conn {
    type Target = PgConnection;

    fn deref(&self) -> &PgConnection {
        &self.live.as_ref().expect("a checked out connection").0
    }
}

impl DerefMut for Conn {
    fn deref_mut(&mut self) -> &mut PgConnection {
        &mut self.live.as_mut().expect("a checked out connection").0
    }
}

enum End {
    Commit,
    Rollback,
}

fn end(
    mut conn: Conn,
    turn: Option<WriterTurn>,
    ending: End,
) -> oneshot::Receiver<sqlx::Result<()>> {
    let (done, ended) = oneshot::channel();
    tokio::spawn(async move {
        let result = match ending {
            End::Commit => PgTransactionManager::commit(&mut conn).await,
            End::Rollback => PgTransactionManager::rollback(&mut conn).await,
        };
        if result.is_err() {
            PgTransactionManager::start_rollback(&mut conn);
        }
        drop(turn);
        let _ = done.send(result);
    });
    ended
}

pub struct Tx {
    open: Option<(Conn, Option<WriterTurn>)>,
}

impl Tx {
    async fn begin(
        mut conn: Conn,
        statement: Option<Cow<'static, str>>,
        turn: Option<WriterTurn>,
    ) -> sqlx::Result<Self> {
        conn.opening = true;
        PgTransactionManager::begin(&mut conn, statement).await?;
        conn.opening = false;
        Ok(Self {
            open: Some((conn, turn)),
        })
    }

    pub async fn commit(mut self) -> sqlx::Result<()> {
        self.finish(End::Commit).await
    }

    async fn finish(&mut self, ending: End) -> sqlx::Result<()> {
        let (conn, turn) = self.open.take().expect("a transaction is open");
        end(conn, turn, ending)
            .await
            .unwrap_or(Err(sqlx::Error::WorkerCrashed))
    }
}

impl Drop for Tx {
    fn drop(&mut self) {
        if let Some((conn, turn)) = self.open.take() {
            drop(end(conn, turn, End::Rollback));
        }
    }
}

impl Deref for Tx {
    type Target = PgConnection;

    fn deref(&self) -> &PgConnection {
        &self.open.as_ref().expect("a transaction is open").0
    }
}

impl DerefMut for Tx {
    fn deref_mut(&mut self) -> &mut PgConnection {
        &mut self.open.as_mut().expect("a transaction is open").0
    }
}
