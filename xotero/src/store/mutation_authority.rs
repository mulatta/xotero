use sha2::{Digest, Sha256};
use sqlx::PgConnection;

use crate::config::Config;
use crate::domain::{
    ApiKeyId, LibraryAccess, LibraryId, Permissions, Principal, RequestContext, RequestCredential,
    SessionId, UserId,
};

use super::web_sessions::SessionCandidate;

/// Original server-authenticated coordinates, never authority cached across
/// body collection. Store callers pass this explicitly; no HTTP task-local is
/// consulted inside a transaction.
pub struct MutationProof<'a> {
    pub access: LibraryAccess,
    pub context: &'a RequestContext,
    pub config: &'a Config,
}

pub(super) enum Permission<'a> {
    LibraryWrite,
    File(FileMode<'a>),
}

pub(super) enum FileMode<'a> {
    Read,
    Write(Option<Credential<'a>>),
}

pub(super) enum Credential<'a> {
    Key {
        hash: &'a [u8],
        bootstrap_user_id: Option<UserId>,
    },
    Session(SessionId),
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct Identity {
    key: Option<ApiKeyId>,
    user: UserId,
    library: LibraryId,
}

impl Identity {
    fn new(key: Option<ApiKeyId>, principal: &Principal) -> Self {
        Self {
            key,
            user: principal.user_id,
            library: principal.library_id,
        }
    }
}

impl Credential<'_> {
    async fn resolve(
        &self,
        conn: &mut PgConnection,
        config: &Config,
    ) -> sqlx::Result<Option<(Identity, Permissions)>> {
        match *self {
            Self::Key {
                hash,
                bootstrap_user_id: Some(user),
            } => {
                let Some((owner, permissions)) = config.recovery_grant(hash) else {
                    return Ok(None);
                };
                if user != owner {
                    return Ok(None);
                }
                Ok(super::recovery_principal(conn, owner)
                    .await?
                    .map(|principal| (Identity::new(None, &principal), permissions)))
            }
            Self::Key {
                hash,
                bootstrap_user_id: None,
            } => Ok(super::authenticate_api_key(conn, hash).await?.map(
                |(key, principal, permissions)| (Identity::new(Some(key), &principal), permissions),
            )),
            Self::Session(session) => Ok(super::auth::session_principal(conn, session)
                .await?
                .map(|principal| (Identity::new(None, &principal), Permissions::FULL))),
        }
    }

    fn session(&self) -> Option<i64> {
        match self {
            Self::Key { .. } => None,
            Self::Session(session) => Some(session.get()),
        }
    }
}

impl MutationProof<'_> {
    /// Discovery supplies lock candidates only. Rebinding discovered identities
    /// fails closed rather than acquiring an earlier library lock out of order.
    pub(super) async fn lock_authority(
        &self,
        conn: &mut PgConnection,
        permission: Permission<'_>,
    ) -> sqlx::Result<Option<(LibraryAccess, i64)>> {
        let context = self.context;
        let access = self.access;
        let caller = Identity::new(context.api_key_id, &context.principal);
        let digest: [u8; 32];
        let (credential, session) = match &context.credential {
            RequestCredential::ApiKey(token) => {
                digest = Sha256::digest(token.as_bytes()).into();
                let credential = Credential::Key {
                    hash: &digest,
                    bootstrap_user_id: caller.key.is_none().then_some(caller.user),
                };
                (credential, None)
            }
            RequestCredential::Session(session) => (Credential::Session(*session), None),
            RequestCredential::WebSession { proof, key_digest } => {
                if matches!(permission, Permission::LibraryWrite)
                    && (proof.csrf.is_none() || proof.origin != self.config.web_origin)
                {
                    return Ok(None);
                }
                let Some(candidate) = SessionCandidate::discover(conn, proof).await? else {
                    return Ok(None);
                };
                if Some(candidate.key) != caller.key.map(ApiKeyId::get)
                    || candidate.user() != caller.user.get()
                    || candidate.library() != caller.library.get()
                {
                    return Ok(None);
                }
                let credential = Credential::Key {
                    hash: key_digest,
                    bootstrap_user_id: None,
                };
                (credential, Some((proof, candidate)))
            }
        };
        let mut credentials = vec![(&credential, caller)];
        let expected_owner = match (&permission, access.group_id) {
            (Permission::LibraryWrite, Some(group)) => {
                let Some(owner) = sqlx::query_scalar::<_, i64>(
                    "select owner_user_id from groups where id=$1 and library_id=$2",
                )
                .bind(group.get())
                .bind(access.library_id.get())
                .fetch_optional(&mut *conn)
                .await?
                else {
                    return Ok(None);
                };
                Some(owner)
            }
            (Permission::LibraryWrite, None) => None,
            (Permission::File(mode), _) => {
                let Some((current, _)) = credential.resolve(conn, self.config).await? else {
                    return Ok(None);
                };
                if current != caller {
                    return Ok(None);
                }
                if let FileMode::Write(Some(authorizer)) = mode {
                    let Some((identity, _)) = authorizer.resolve(conn, self.config).await? else {
                        return Ok(None);
                    };
                    credentials.push((authorizer, identity));
                }
                None
            }
        };
        let mut libraries = vec![access.library_id.get()];
        let mut owners = Vec::new();
        let mut keys = Vec::new();
        for (_, identity) in &credentials {
            libraries.push(identity.library.get());
            owners.push(identity.user.get());
            keys.extend(identity.key.map(ApiKeyId::get));
        }
        owners.sort_unstable();
        owners.dedup();
        let mut users = owners.clone();
        let read = matches!(permission, Permission::File(FileMode::Read));
        libraries.sort_unstable();
        libraries.dedup();
        let mut current_version = None;
        for library in libraries {
            let query = if library == access.library_id.get() && !read {
                "select version from library where id = $1 for update"
            } else {
                "select version from library where id = $1 for share"
            };
            let version: Option<i64> = sqlx::query_scalar(query)
                .bind(library)
                .fetch_optional(&mut *conn)
                .await?;
            let Some(version) = version else {
                return Ok(None);
            };
            if library == access.library_id.get() {
                current_version = Some(version);
            }
        }
        if let Some(group) = access.group_id {
            let owner: Option<i64> = sqlx::query_scalar(
                "select owner_user_id from groups where id = $1 and library_id = $2 for share",
            )
            .bind(group.get())
            .bind(access.library_id.get())
            .fetch_optional(&mut *conn)
            .await?;
            let Some(owner) = owner else {
                return Ok(None);
            };
            if expected_owner.is_some_and(|expected| expected != owner) {
                return Ok(None);
            }
            users.push(owner);
        }
        users.sort_unstable();
        users.dedup();
        for (query, ids) in [
            (
                "select id from users where id = any($1) order by id for share",
                &users,
            ),
            (
                "select user_id from personal_libraries \
                 where user_id = any($1) order by user_id for share",
                &owners,
            ),
        ] {
            let rows = sqlx::query(query).bind(ids).fetch_all(&mut *conn).await?;
            if rows.len() != ids.len() {
                return Ok(None);
            }
        }
        let mut sessions: Vec<i64> = credentials
            .iter()
            .filter_map(|(credential, _)| credential.session())
            .collect();
        sessions.sort_unstable();
        sessions.dedup();
        if !sessions.is_empty() {
            let rows =
                sqlx::query("select id from sessions where id = any($1) order by id for share")
                    .bind(&sessions)
                    .fetch_all(&mut *conn)
                    .await?;
            if rows.len() != sessions.len() {
                return Ok(None);
            }
        }
        if let Some((_, candidate)) = &session {
            if !candidate.lock_identity(conn).await? {
                return Ok(None);
            }
        }
        keys.sort_unstable();
        keys.dedup();
        let check_keys = !keys.is_empty() || matches!(permission, Permission::File(_));
        if check_keys {
            for query in [
                "select id from api_keys where id = any($1) order by id for share",
                "select api_key_id from api_key_user_permissions \
                 where api_key_id = any($1) order by api_key_id for share",
            ] {
                let rows = sqlx::query(query).bind(&keys).fetch_all(&mut *conn).await?;
                if rows.len() != keys.len() {
                    return Ok(None);
                }
            }
        }
        let mut all_grants: Vec<i64> = Vec::new();
        let mut explicit_grants: Vec<i64> = Vec::new();
        if let Some(group) = access.group_id {
            let memberships = sqlx::query(
                "select user_id from group_memberships \
                 where group_id = $1 and user_id = any($2) order by user_id for share",
            )
            .bind(group.get())
            .bind(&owners)
            .fetch_all(&mut *conn)
            .await?;
            if memberships.len() != owners.len() {
                return Ok(None);
            }
            if check_keys {
                all_grants = sqlx::query_scalar(
                    "select api_key_id from api_key_all_groups_permissions \
                     where api_key_id = any($1) order by api_key_id for share",
                )
                .bind(&keys)
                .fetch_all(&mut *conn)
                .await?;
                explicit_grants = sqlx::query_scalar(
                    "select api_key_id from api_key_group_permissions \
                     where group_id = $1 and api_key_id = any($2) order by api_key_id for share",
                )
                .bind(group.get())
                .bind(&keys)
                .fetch_all(&mut *conn)
                .await?;
            }
        }
        if let Some((proof, candidate)) = session {
            let valid = if read {
                candidate.valid_read(conn, proof).await?
            } else {
                let Some(csrf) = &proof.csrf else {
                    return Ok(None);
                };
                candidate.valid_item_write(conn, proof, csrf).await?
            };
            if !valid {
                return Ok(None);
            }
        }
        // Recompute after the last wait, preserving every original association.
        // Missing optional grants must not become new, unlocked positive
        // evidence if a concurrent transaction inserts them.
        let mut caller_access = None;
        for (credential, discovered) in credentials {
            let Some((identity, permissions)) = credential.resolve(conn, self.config).await? else {
                return Ok(None);
            };
            if identity != discovered {
                return Ok(None);
            }
            let current = if let Some(group) = access.group_id {
                let grants = (
                    identity
                        .key
                        .is_some_and(|key| all_grants.contains(&key.get())),
                    identity
                        .key
                        .is_some_and(|key| explicit_grants.contains(&key.get())),
                );
                let super::GroupLibraryResolution::Allowed(current) =
                    super::groups::resolve_group_library_with_grants(
                        &mut *conn,
                        group,
                        identity.user,
                        identity.key,
                        identity.key.is_none().then_some(permissions),
                        grants,
                    )
                    .await?
                else {
                    return Ok(None);
                };
                current
            } else {
                LibraryAccess {
                    library_id: identity.library,
                    group_id: None,
                    permissions,
                    is_admin: true,
                    file_write: permissions.write && permissions.files,
                }
            };
            let allowed = match permission {
                Permission::LibraryWrite => current.permissions.write,
                Permission::File(FileMode::Read) => current.permissions.files,
                Permission::File(FileMode::Write(_)) => current.file_write,
            };
            if current.library_id != access.library_id || !current.permissions.library || !allowed {
                return Ok(None);
            }
            caller_access.get_or_insert(current);
        }
        Ok(caller_access.zip(current_version))
    }
}

pub(super) fn protected_setting(access: LibraryAccess, key: &str) -> bool {
    access.group_id.is_some()
        && !access.is_admin
        && matches!(
            key,
            "attachmentRenameTemplate" | "autoRenameFiles" | "autoRenameFilesFileTypes"
        )
}
