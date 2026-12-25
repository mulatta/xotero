use sqlx::postgres::PgRow;
use sqlx::Row;

use crate::domain::{ApiKeyId, LibraryAccess, LibraryId, Role, UserId};

pub async fn library_access<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    user: UserId,
    key: Option<ApiKeyId>,
    library: LibraryId,
) -> sqlx::Result<Option<LibraryAccess>> {
    let mut found = None;
    each_library(executor, user, key, Some(library), |access| {
        found = Some(access)
    })
    .await?;
    Ok(found)
}

pub async fn each_library<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    user: UserId,
    key: Option<ApiKeyId>,
    library: Option<LibraryId>,
    mut each: impl FnMut(LibraryAccess) + Send,
) -> sqlx::Result<()> {
    sqlx::query(
        "select l.id as library_id, l.head, g.id as group_id, m.role, \
                g.library_editing, g.file_editing, k.write as key_write, k.files as key_files \
         from library l \
         left join personal_libraries p on p.library_id = l.id and p.user_id = $1 \
         left join groups g on g.library_id = l.id and g.library_kind = l.kind \
         left join group_memberships m on m.group_id = g.id and m.user_id = $1 \
         left join api_key_libraries k on k.api_key_id = $2 and k.library_id = l.id \
         where (p.user_id is not null or m.user_id is not null) \
           and ($2::uuid is null or k.api_key_id is not null) \
           and ($3::uuid is null or l.id = $3) \
         order by l.id",
    )
    .bind(user)
    .bind(key)
    .bind(library)
    .try_map(|row: PgRow| {
        let role: Option<Role> = row.try_get("role")?;
        let (write, file_write) = match role {
            None => (true, true),
            Some(role) => {
                let admin = role != Role::Member;
                let write = admin || row.try_get::<String, _>("library_editing")? == "members";
                let file_write = write
                    && match row.try_get::<String, _>("file_editing")?.as_str() {
                        "members" => true,
                        "admins" => admin,
                        _ => false,
                    };
                (write, file_write)
            }
        };
        let key_write = row.try_get::<Option<bool>, _>("key_write")?.unwrap_or(true);
        let key_files = row.try_get::<Option<bool>, _>("key_files")?.unwrap_or(true);
        each(LibraryAccess {
            library_id: row.try_get("library_id")?,
            head: row.try_get("head")?,
            group_id: row.try_get("group_id")?,
            role: key.is_none().then_some(role.unwrap_or(Role::Owner)),
            write: write && key_write,
            files: key_files,
            file_write: file_write && key_write && key_files,
        });
        Ok(())
    })
    .fetch_all(executor)
    .await?;
    Ok(())
}
