use axum::{
    body::Bytes,
    extract::{rejection::QueryRejection, Path, Query, State},
    http::{header, StatusCode},
    response::{IntoResponse, Response},
    Extension,
};

use crate::domain::{CommandId, Epoch, LibraryId, RecordId, RequestContext};
use crate::error::{repeatable_error, Problem};
use crate::store::{self, Answer, Holder};
use crate::sync::model::{Decision, Final, Millis, Number, Rule};
use crate::sync::parse::{self, Unread};
use crate::AppState;

pub(crate) fn malformed() -> Response {
    Problem::Malformed.at(StatusCode::BAD_REQUEST)
}

fn epoch_changed() -> Response {
    Problem::EpochChanged.at(StatusCode::CONFLICT)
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

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct Outcomes<'a> {
    epoch: Epoch,
    outcomes: Vec<Outcome<'a>>,
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub(crate) struct Outcome<'a> {
    #[cfg_attr(test, ts(type = "CommandId"))]
    id: &'a str,
    #[serde(flatten)]
    result: Decided,
}

#[derive(serde::Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(tag = "result", rename_all = "snake_case")]
pub(crate) enum Decided {
    Applied { number: Number, version: CommandId },
    Conflict,
    Gone,
    Denied,
    FileMissing,
    Invalid { rule: Rule },
    Early,
    Expired,
}

impl From<Decision> for Decided {
    fn from(decision: Decision) -> Self {
        match decision {
            Decision::Final(Final::Applied { number, version }) => {
                Self::Applied { number, version }
            }
            Decision::Final(Final::Conflict) => Self::Conflict,
            Decision::Final(Final::Gone) => Self::Gone,
            Decision::Final(Final::Denied) => Self::Denied,
            Decision::Final(Final::FileMissing) => Self::FileMissing,
            Decision::Final(Final::Invalid(rule)) | Decision::Unread(rule) => {
                Self::Invalid { rule }
            }
            Decision::Early => Self::Early,
            Decision::Expired => Self::Expired,
        }
    }
}

fn answered(answer: sqlx::Result<Answer<(Millis, String)>>, context: &str) -> Response {
    match answer {
        Ok(Answer::Found((now, body))) => dated(now, body),
        Ok(Answer::EpochChanged) => epoch_changed(),
        Ok(Answer::TooLarge) => StatusCode::PAYLOAD_TOO_LARGE.into_response(),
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
                let outcomes = Outcomes {
                    epoch: decided.epoch,
                    outcomes: batch
                        .commands
                        .iter()
                        .zip(decided.decisions)
                        .map(|(sent, decision)| Outcome {
                            id: &sent.id,
                            result: decision.into(),
                        })
                        .collect(),
                };
                let body = serde_json::to_string(&outcomes).unwrap_or_default();
                Answer::Found((decided.now, body))
            }
            Answer::EpochChanged => Answer::EpochChanged,
            Answer::TooLarge => Answer::TooLarge,
            Answer::Missing => Answer::Missing,
        }),
        "decide commands",
    )
}

#[derive(serde::Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub(crate) struct Cursor {
    #[cfg_attr(test, ts(type = "Epoch"))]
    epoch: String,
    #[cfg_attr(test, ts(type = "ChangeNumber"))]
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
