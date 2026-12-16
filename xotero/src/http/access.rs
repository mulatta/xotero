use std::future::Future;

use crate::domain::{LibraryAccess, LibraryId, Permissions, UserId};
use crate::store::Holder;

tokio::task_local! {
    static REQUEST_ACCESS: (LibraryAccess, UserId);
}

pub(crate) fn request_library() -> LibraryId {
    REQUEST_ACCESS
        .try_with(|(access, _)| access.library_id)
        .expect("library store access requires authenticated request context")
}

pub(crate) fn request_access() -> LibraryAccess {
    REQUEST_ACCESS
        .try_with(|(access, _)| *access)
        .expect("library access requires authenticated request context")
}

pub(crate) fn request_permissions() -> Permissions {
    REQUEST_ACCESS
        .try_with(|(access, _)| access.permissions)
        .expect("permission-aware access requires authenticated request context")
}

pub(crate) fn request_holder() -> Holder {
    REQUEST_ACCESS
        .try_with(|(_, account)| Holder::Account(*account))
        .expect("an account checkout requires authenticated request context")
}

pub(crate) async fn request_access_scope<F>(
    access: LibraryAccess,
    account: UserId,
    future: F,
) -> F::Output
where
    F: Future,
{
    REQUEST_ACCESS.scope((access, account), future).await
}
