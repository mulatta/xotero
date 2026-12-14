use sqlx::{Postgres, Transaction};

use crate::domain::UserId;
use crate::domain::{AdminAction, AdminAudit, ApiKeyId, KeyAction};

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

#[derive(Clone, Copy)]
pub(super) enum SessionAction {
    Login,
    Logout,
    Reuse,
}

pub(super) async fn append_session(
    tx: &mut Transaction<'_, Postgres>,
    action: SessionAction,
    user: Option<UserId>,
    outcome: AuditOutcome,
) -> sqlx::Result<()> {
    let action = match action {
        SessionAction::Login => "session.login",
        SessionAction::Logout => "session.logout",
        SessionAction::Reuse => "session.reuse",
    };
    let subject = user.map(UserId::get);
    let actor = match outcome {
        AuditOutcome::Success => subject,
        AuditOutcome::Noop | AuditOutcome::Denied => None,
    };
    append_event(tx, actor, subject, action, outcome).await
}

pub(super) async fn append_password_change(
    tx: &mut Transaction<'_, Postgres>,
    user: UserId,
    outcome: AuditOutcome,
) -> sqlx::Result<()> {
    let user = Some(user.get());
    append_event(tx, user, user, "authority.set-password", outcome).await
}

pub(super) async fn append_initial_administrator(
    tx: &mut Transaction<'_, Postgres>,
    subject: UserId,
) -> sqlx::Result<()> {
    append_event(
        tx,
        None,
        Some(subject.get()),
        "bootstrap.instance-admin",
        AuditOutcome::Success,
    )
    .await
}

#[derive(Clone, Copy)]
pub(super) enum InvitationAction {
    Invite,
    Accept,
}

pub(super) async fn append_invitation(
    tx: &mut Transaction<'_, Postgres>,
    action: InvitationAction,
    user: Option<UserId>,
    invitation: &str,
) -> sqlx::Result<()> {
    let action = match action {
        InvitationAction::Invite => "authority.invite-user",
        InvitationAction::Accept => "authority.accept-invitation",
    };
    let user = user.map(UserId::get);
    sqlx::query(
        "select xotero_append_audit($1,$1,$2::audit_action,'success'::audit_outcome,$3::uuid)",
    )
    .bind(user)
    .bind(action)
    .bind(invitation)
    .execute(&mut **tx)
    .await?;
    Ok(())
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
