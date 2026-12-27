use axum::{
    extract::State,
    http::{header::CONTENT_TYPE, StatusCode},
    response::{IntoResponse, Response},
    Extension,
};

use crate::domain::{GroupId, LibraryId, RequestContext, Role};
use crate::error::server_error;
use crate::store::{self, Holder, Listing};
use crate::sync::model::Number;
use crate::AppState;

const BUILD: &str = env!("XOTERO_BUILD");

#[cfg(test)]
#[derive(serde::Serialize, ts_rs::TS)]
pub(crate) struct Libraries {
    build: String,
    epoch: crate::domain::Epoch,
    account: crate::domain::UserId,
    libraries: Vec<Library>,
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct Library {
    id: LibraryId,
    kind: LibraryKind,
    group: Option<GroupId>,
    role: Option<Role>,
    head: Number,
    write: bool,
    files: bool,
    write_files: bool,
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub(crate) enum LibraryKind {
    Personal,
    Group,
}

pub(crate) async fn list(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
) -> Response {
    let mut listing = Listing::new();
    let account = context.principal.user_id;
    let read = state
        .store
        .on(Holder::of(&context))
        .run(async |conn| {
            let epoch = store::epoch(&mut *conn).await?;
            store::each_library(conn, account, context.api_key_id, None, |access| {
                listing.add(&Library {
                    id: access.library_id,
                    kind: match access.group_id {
                        Some(_) => LibraryKind::Group,
                        None => LibraryKind::Personal,
                    },
                    group: access.group_id,
                    role: access.role,
                    head: Number(access.head),
                    write: access.write,
                    files: access.files,
                    write_files: access.file_write,
                });
            })
            .await?;
            Ok(epoch)
        })
        .await;
    match (read, listing.into_text()) {
        (Ok(epoch), Some(mut text)) => {
            text.insert_str(
                0,
                &format!(
                    r#"{{"build":"{BUILD}","epoch":"{epoch}","account":"{account}","libraries":"#
                ),
            );
            text.push('}');
            ([(CONTENT_TYPE, "application/json")], text).into_response()
        }
        (Ok(_), None) => StatusCode::INSUFFICIENT_STORAGE.into_response(),
        (Err(error), _) => server_error("list libraries", &error),
    }
}
