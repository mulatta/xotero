use std::ops::{Deref, DerefMut};

use sqlx::PgConnection;

use super::{MutationProof, Store, Tx};

pub(crate) struct WriterTx<'p> {
    tx: Tx,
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
    pub(super) async fn begin(&self, store: &Store) -> sqlx::Result<WriterTx<'_>> {
        let turn = store
            .turn(self.access.library_id, self.context.principal.user_id)
            .await?;
        Ok(WriterTx {
            tx: store.begin_turn(turn).await?,
            proof: self,
        })
    }
}
