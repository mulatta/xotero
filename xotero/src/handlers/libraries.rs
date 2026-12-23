use axum::{
    extract::State,
    response::{IntoResponse, Response},
    Extension, Json,
};

use crate::domain::{Epoch, GroupId, LibraryId, RequestContext};
use crate::error::server_error;
use crate::store::{self, Holder};
use crate::sync::model::Number;
use crate::AppState;

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct Libraries {
    epoch: Epoch,
    libraries: Vec<Library>,
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct Library {
    id: LibraryId,
    kind: LibraryKind,
    group: Option<GroupId>,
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
    let found = state
        .store
        .on(Holder::of(&context))
        .run(async |conn| {
            let epoch = store::epoch(&mut *conn).await?;
            let user = context.principal.user_id;
            let libraries = store::library_access(conn, user, context.api_key_id, None).await?;
            Ok((epoch, libraries))
        })
        .await;
    match found {
        Ok((epoch, libraries)) => {
            let libraries = libraries
                .iter()
                .map(|access| Library {
                    id: access.library_id,
                    kind: match access.group_id {
                        Some(_) => LibraryKind::Group,
                        None => LibraryKind::Personal,
                    },
                    group: access.group_id,
                    head: Number(access.head),
                    write: access.write,
                    files: access.files,
                    write_files: access.file_write,
                })
                .collect();
            Json(Libraries { epoch, libraries }).into_response()
        }
        Err(error) => server_error("list libraries", error),
    }
}
