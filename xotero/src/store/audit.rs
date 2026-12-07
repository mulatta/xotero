use sqlx::{Postgres, Transaction};

use crate::domain::UserId;
use crate::domain::{AdminAction, AdminAudit, ApiKeyId, KeyAction};

pub(super) enum BootstrapAction {
    Identity,
    InstanceAdmin,
}

impl BootstrapAction {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Identity => "bootstrap.identity",
            Self::InstanceAdmin => "bootstrap.instance-admin",
        }
    }
}

pub(super) enum AuditOutcome {
    Success,
    Noop,
    Denied,
}

pub(super) async fn append_group(
    tx: &mut Transaction<'_, Postgres>,
    audit: &AdminAudit,
    target: crate::domain::GroupTarget,
    outcome: AuditOutcome,
) -> sqlx::Result<()> {
    let outcome = match outcome {
        AuditOutcome::Success => "success",
        AuditOutcome::Noop => "noop",
        AuditOutcome::Denied => "denied",
    };
    sqlx::query(
        "insert into audit_events \
         (actor_user_id,subject_user_id,subject_group_id,action,outcome,request_id) \
         values($1,$2,$3,$4::audit_action,$5::audit_outcome,$6::uuid)",
    )
    .bind(audit.actor.map(UserId::get))
    .bind(target.member.or(target.owner).map(UserId::get))
    .bind(target.id.map(crate::domain::GroupId::get))
    .bind(target.action.as_str())
    .bind(outcome)
    .bind(&audit.request_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn append_key(
    tx: &mut Transaction<'_, Postgres>,
    audit: &AdminAudit,
    action: KeyAction,
    key: Option<ApiKeyId>,
    outcome: AuditOutcome,
) -> sqlx::Result<()> {
    let outcome = match outcome {
        AuditOutcome::Success => "success",
        AuditOutcome::Noop => "noop",
        AuditOutcome::Denied => "denied",
    };
    sqlx::query(
        "insert into audit_events \
         (actor_user_id,subject_user_id,subject_key_id,action,outcome,request_id) \
         values($1,$2,$3,$4::audit_action,$5::audit_outcome,$6::uuid)",
    )
    .bind(audit.actor.map(UserId::get))
    .bind(audit.subject.map(UserId::get))
    .bind(key.map(ApiKeyId::get))
    .bind(action.as_str())
    .bind(outcome)
    .bind(&audit.request_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn append_admin(
    tx: &mut Transaction<'_, Postgres>,
    event: (&AdminAudit, AdminAction, AuditOutcome),
) -> sqlx::Result<()> {
    let (audit, action, outcome) = event;
    let outcome = match outcome {
        AuditOutcome::Success => "success",
        AuditOutcome::Noop => "noop",
        AuditOutcome::Denied => "denied",
    };
    sqlx::query("select xotero_append_audit($1,$2,$3::audit_action,$4::audit_outcome,$5::uuid)")
        .bind(audit.actor.map(UserId::get))
        .bind(audit.subject.map(UserId::get))
        .bind(action.as_str())
        .bind(outcome)
        .bind(&audit.request_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

#[derive(Clone, Copy)]
pub enum WebSessionAction {
    Login,
    Logout,
}

pub(super) async fn append_web(
    tx: &mut Transaction<'_, Postgres>,
    action: WebSessionAction,
    user: Option<i64>,
) -> sqlx::Result<()> {
    let action = match action {
        WebSessionAction::Login => "web.login",
        WebSessionAction::Logout => "web.logout",
    };
    let outcome = match user {
        Some(_) => AuditOutcome::Success,
        None => AuditOutcome::Denied,
    };
    append_event(tx, user, user, action, outcome).await
}

pub(super) async fn append(
    tx: &mut Transaction<'_, Postgres>,
    subject: UserId,
    action: &BootstrapAction,
    outcome: AuditOutcome,
) -> sqlx::Result<()> {
    append_event(tx, None, Some(subject.get()), action.as_str(), outcome).await
}

async fn append_event(
    tx: &mut Transaction<'_, Postgres>,
    actor: Option<i64>,
    subject: Option<i64>,
    action: &str,
    outcome: AuditOutcome,
) -> sqlx::Result<()> {
    let outcome = match outcome {
        AuditOutcome::Success => "success",
        AuditOutcome::Noop => "noop",
        AuditOutcome::Denied => "denied",
    };
    sqlx::query(
        "select xotero_append_audit($1,$2,$3::audit_action,$4::audit_outcome,gen_random_uuid())",
    )
    .bind(actor)
    .bind(subject)
    .bind(action)
    .bind(outcome)
    .execute(&mut **tx)
    .await?;
    Ok(())
}
