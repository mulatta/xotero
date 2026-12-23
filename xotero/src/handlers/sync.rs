use axum::{
    body::Bytes,
    extract::{rejection::QueryRejection, Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use serde_json::{json, Value};

use crate::domain::{Epoch, LibraryId, RecordId, RequestContext};
use crate::error::repeatable_error;
use crate::store::{self, Answer, Holder};
use crate::sync::model::{Decision, Final, Millis};
use crate::sync::parse::{self, Unread};
use crate::AppState;

pub(crate) fn malformed() -> Response {
    (
        StatusCode::BAD_REQUEST,
        Json(json!({ "code": "malformed" })),
    )
        .into_response()
}

fn epoch_changed() -> Response {
    (
        StatusCode::CONFLICT,
        Json(json!({ "code": "epoch_changed" })),
    )
        .into_response()
}

fn http_date(now: Millis) -> String {
    let form = time::macros::format_description!(
        "[weekday repr:short], [day] [month repr:short] [year] [hour]:[minute]:[second] GMT"
    );
    now.moment().format(&form).unwrap_or_default()
}

fn dated(now: Millis, body: String) -> Response {
    (
        [
            (header::CONTENT_TYPE, "application/json".to_owned()),
            (header::DATE, http_date(now)),
        ],
        body,
    )
        .into_response()
}

fn outcome(id: &str, decision: Decision) -> Value {
    match decision {
        Decision::Final(Final::Applied { number, version }) => {
            json!({"id": id, "result": "applied", "number": number.0, "version": version})
        }
        Decision::Final(Final::Invalid(rule)) | Decision::Unread(rule) => {
            json!({"id": id, "result": "invalid", "rule": rule.name()})
        }
        Decision::Final(result) => json!({"id": id, "result": result.name()}),
        Decision::Early => json!({"id": id, "result": "early"}),
        Decision::Expired => json!({"id": id, "result": "expired"}),
    }
}

fn answered(answer: sqlx::Result<Answer<(Millis, String)>>, context: &str) -> Response {
    match answer {
        Ok(Answer::Found((now, body))) => dated(now, body),
        Ok(Answer::EpochChanged) => epoch_changed(),
        Ok(Answer::Missing) => StatusCode::NOT_FOUND.into_response(),
        Err(error) => repeatable_error(context, error),
    }
}

pub(crate) async fn commands(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    Path(library): Path<String>,
    body: Bytes,
) -> Response {
    let Some(library) = LibraryId::parse(&library) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let batch = match parse::batch(&body) {
        Ok(batch) => batch,
        Err(Unread::Malformed) => return malformed(),
        Err(Unread::TooLarge) => return StatusCode::PAYLOAD_TOO_LARGE.into_response(),
    };
    drop(body);
    let decided = store::decide_commands(
        state.store.on(Holder::of(&context)),
        library,
        &context,
        batch.epoch,
        &batch.commands,
    )
    .await;
    answered(
        decided.map(|answer| match answer {
            Answer::Found(decided) => {
                let outcomes: Vec<Value> = batch
                    .commands
                    .iter()
                    .zip(decided.decisions)
                    .map(|(sent, decision)| outcome(&sent.id, decision))
                    .collect();
                let body = json!({"epoch": decided.epoch, "outcomes": outcomes});
                Answer::Found((decided.now, body.to_string()))
            }
            Answer::EpochChanged => Answer::EpochChanged,
            Answer::Missing => Answer::Missing,
        }),
        "decide commands",
    )
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Cursor {
    epoch: String,
    after: i64,
}

pub(crate) async fn changes(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    Path(library): Path<String>,
    cursor: Result<Query<Cursor>, QueryRejection>,
) -> Response {
    let Some(library) = LibraryId::parse(&library) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let Ok(Query(Cursor { epoch, after })) = cursor else {
        return malformed();
    };
    let Some(epoch) = Epoch::parse(&epoch).filter(|_| after >= 0) else {
        return malformed();
    };
    let db = state.store.on(Holder::of(&context));
    answered(
        store::read_page(db, library, &context, epoch, after).await,
        "read changes",
    )
}

pub(crate) async fn note_text(
    State(state): State<AppState>,
    Extension(context): Extension<RequestContext>,
    Path((library, note)): Path<(String, String)>,
) -> Response {
    let (Some(library), Some(note)) = (LibraryId::parse(&library), RecordId::parse(&note)) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let db = state.store.on(Holder::of(&context));
    answered(
        store::read_note_text(db, library, &context, note).await,
        "read the text of a note",
    )
}
