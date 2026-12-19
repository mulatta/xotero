use axum::{
    extract::State,
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::json;

use crate::domain::RequestContext;
use crate::error::server_error;
use crate::store::{self, Holder};
use crate::AppState;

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
            let libraries: Vec<_> = libraries
                .iter()
                .map(|access| {
                    json!({
                        "id": access.library_id,
                        "kind": if access.group_id.is_some() { "group" } else { "personal" },
                        "group": access.group_id,
                        "head": access.head,
                        "write": access.write,
                        "files": access.files,
                        "write_files": access.file_write,
                    })
                })
                .collect();
            Json(json!({ "epoch": epoch, "libraries": libraries })).into_response()
        }
        Err(error) => server_error("list libraries", error),
    }
}
