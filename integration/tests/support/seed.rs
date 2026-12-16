use sha2::{Digest, Sha256};

use super::ids::{ApiToken, GroupId, LibraryId, UserId};
use super::server::{KeySpec, Server, ServerConfig, OWNER, OWNER_LIBRARY};
use super::services::Services;

pub const BOB: UserId = UserId::new(202);
pub const BOB_LIBRARY: LibraryId = LibraryId::new(22);
pub const GROUP: GroupId = GroupId::new(303);
pub const GROUP_LIBRARY: LibraryId = LibraryId::new(33);
pub const DISABLED_MEMBER: UserId = UserId::new(404);

pub struct DbKey {
    pub id: i64,
    pub token: ApiToken,
}

pub struct KeyAuth {
    pub owner: DbKey,
    pub bob_reader: DbKey,
    pub bob_read_only: DbKey,
    pub bob_full: DbKey,
    pub bob_no_notes_writer: DbKey,
    pub revoked: DbKey,
}

impl KeyAuth {
    fn all(&self) -> [&DbKey; 6] {
        [
            &self.owner,
            &self.bob_reader,
            &self.bob_read_only,
            &self.bob_full,
            &self.bob_no_notes_writer,
            &self.revoked,
        ]
    }
}

fn key(id: i64, token: &str) -> DbKey {
    DbKey {
        id,
        token: ApiToken::new(token),
    }
}

pub fn recovery() -> ApiToken {
    ApiToken::new("recoverytoken")
}

pub fn key_auth_config() -> ServerConfig {
    ServerConfig::owner_keys(KeySpec::read_write(&recovery()), vec![])
}

pub async fn key_auth_server() -> (Server<'static>, KeyAuth) {
    let server = Server::start(Services::shared().await, key_auth_config())
        .await
        .expect("server starts");
    let keys = key_auth(&server);
    (server, keys)
}

pub fn key_auth(server: &Server) -> KeyAuth {
    let keys = KeyAuth {
        owner: key(1001, "AliceKey23456789AbCdEfGh"),
        bob_reader: key(1002, "BobKeyAB23456789CdEfGhJk"),
        bob_read_only: key(1006, "BobROAB23456789CdEfGhJKL"),
        bob_full: key(1005, "BobFllAB23456789CdEfGhJK"),
        bob_no_notes_writer: key(1007, "BobNwrtAB23456789CdEfGh"),
        revoked: key(1003, "RevokedK23456789AbCdEfGh"),
    };
    let digest = |key: &DbKey| digest(&key.token);
    let owner = OWNER;
    let owner_library = OWNER_LIBRARY;
    server.sql(&format!(
        r#"update library set version = 7 where id = {owner_library};
        insert into object (library_id, kind, key, version, data) values
        ({owner_library}, 'item', 'CHKATT22', 7,
         '{{"key":"CHKATT22","version":7,"itemType":"attachment",
           "linkMode":"imported_file","filename":"fixture.pdf",
           "contentType":"application/pdf","title":"Alice attachment"}}'),
        ({owner_library}, 'item', 'GRPBKK22', 7,
         '{{"key":"GRPBKK22","version":7,"itemType":"book",
           "title":"Personal collision fixture"}}');
        insert into file
        (library_id, item_key, md5, blob_md5, blob_key, filename, filesize, mtime, version)
        values ({owner_library}, 'CHKATT22', '5d41402abc4b2a76b9719d911017c592',
                '5d41402abc4b2a76b9719d911017c592',
                'libraries/{owner_library}/uploads/11111111111111111111111111111111',
                'fixture.pdf', 5, 1700000000000, 7);
        insert into users (id, username, display_name) values ({BOB}, 'bob', 'Bob');
        insert into users (id, username, display_name, disabled_at)
        values ({DISABLED_MEMBER}, 'disabled-member', 'Disabled Member', now());
        insert into library (id, version, kind)
        values ({BOB_LIBRARY}, 3, 'personal'), ({GROUP_LIBRARY}, 17, 'group');
        insert into personal_libraries (user_id, library_id) values ({BOB}, {BOB_LIBRARY});
        insert into groups
        (id, library_id, owner_user_id, name, description, url, type,
         library_reading, library_editing, file_editing, version, created_at, updated_at)
        values ({GROUP}, {GROUP_LIBRARY}, {owner}, 'Alice Research Group', 'Private collaboration fixture',
                'https://groups.example.test/alice-research', 'Private',
                'members', 'admins', 'admins', 4,
                '2024-01-02 03:04:05+00', '2024-02-03 04:05:06+00');
        insert into group_memberships (group_id, user_id, role)
        values ({GROUP}, {owner}, 'owner'), ({GROUP}, {BOB}, 'member'),
               ({GROUP}, {DISABLED_MEMBER}, 'member');
        insert into setting (library_id, key, version, value)
        values ({GROUP_LIBRARY}, 'groupSetting', 17, '"shared"');
        insert into object (library_id, kind, key, version, data) values
        ({GROUP_LIBRARY}, 'item', 'GRPBKK22', 17,
         '{{"key":"GRPBKK22","version":17,"itemType":"book","title":"Group fixture item"}}'),
        ({GROUP_LIBRARY}, 'item', 'GRPTRS22', 17,
         '{{"key":"GRPTRS22","version":17,"itemType":"book",
           "title":"Trashed group fixture item","deleted":true}}'),
        ({BOB_LIBRARY}, 'item', 'CHKATT22', 3,
         '{{"key":"CHKATT22","version":3,"itemType":"book","title":"Bob private item",
           "collections":["COLL2222"],
           "tags":[{{"tag":"shared-tag"}},{{"tag":"book-only"}}]}}'),
        ({BOB_LIBRARY}, 'item', 'PRIVNTE2', 3,
         '{{"key":"PRIVNTE2","version":3,"itemType":"note","note":"Bob private note",
           "collections":["COLL2222"],
           "tags":[{{"tag":"shared-tag"}},{{"tag":"note-only"}}]}}'),
        ({BOB_LIBRARY}, 'item', 'PRIVATCH', 3,
         '{{"key":"PRIVATCH","version":3,"itemType":"attachment",
           "linkMode":"imported_file","filename":"private.pdf",
           "contentType":"application/pdf","title":"Bob attachment",
           "collections":["COLL2222"]}}'),
        ({BOB_LIBRARY}, 'item', 'PRIVANN2', 3,
         '{{"key":"PRIVANN2","version":3,"itemType":"annotation",
           "parentItem":"PRIVATCH","annotationType":"highlight",
           "annotationText":"Visible annotation","tags":[{{"tag":"annotation-only"}}]}}'),
        ({BOB_LIBRARY}, 'item', 'TRSHNTE2', 3,
         '{{"key":"TRSHNTE2","version":3,"itemType":"note",
           "note":"Trashed private note","deleted":true}}'),
        ({BOB_LIBRARY}, 'item', 'TRSHANN2', 3,
         '{{"key":"TRSHANN2","version":3,"itemType":"annotation",
           "parentItem":"PRIVATCH","annotationType":"highlight",
           "annotationText":"Trashed annotation","deleted":true}}'),
        ({BOB_LIBRARY}, 'collection', 'COLL2222', 3,
         '{{"key":"COLL2222","version":3,"name":"Private collection",
           "parentCollection":false}}');
        insert into api_keys (id, user_id, name, token_hash) values
        ({owner_id}, {owner}, 'Alice desktop', decode('{owner_hash}', 'hex')),
        ({reader_id}, {BOB}, 'Bob reader', decode('{reader_hash}', 'hex')),
        ({read_only_id}, {BOB}, 'Bob read only', decode('{read_only_hash}', 'hex')),
        ({full_id}, {BOB}, 'Bob desktop', decode('{full_hash}', 'hex')),
        ({writer_id}, {BOB}, 'Bob no-notes writer', decode('{writer_hash}', 'hex')),
        ({revoked_id}, {BOB}, 'Revoked', decode('{revoked_hash}', 'hex'));
        insert into api_key_user_permissions (api_key_id, library, notes, write, files) values
        ({owner_id}, true, true, true, true),
        ({reader_id}, true, false, false, true),
        ({read_only_id}, true, true, false, true),
        ({full_id}, true, true, true, true),
        ({writer_id}, true, false, true, true),
        ({revoked_id}, true, true, true, true);
        insert into api_key_all_groups_permissions (api_key_id, library, write)
        values ({owner_id}, true, true);
        insert into api_key_group_permissions (api_key_id, user_id, group_id, library, write)
        values ({reader_id}, {BOB}, {GROUP}, true, false);
        update api_keys set revoked_at = now() where id = {revoked_id}"#,
        owner_id = keys.owner.id,
        owner_hash = digest(&keys.owner),
        reader_id = keys.bob_reader.id,
        reader_hash = digest(&keys.bob_reader),
        read_only_id = keys.bob_read_only.id,
        read_only_hash = digest(&keys.bob_read_only),
        full_id = keys.bob_full.id,
        full_hash = digest(&keys.bob_full),
        writer_id = keys.bob_no_notes_writer.id,
        writer_hash = digest(&keys.bob_no_notes_writer),
        revoked_id = keys.revoked.id,
        revoked_hash = digest(&keys.revoked),
    ));
    let mut issued = keys.all().map(|key| (key.id, digest(key)));
    issued.sort_unstable();
    assert_eq!(
        server.sql(
            "select string_agg(id || ':' || encode(token_hash, 'hex'), ',' order by id) \
             from api_keys"
        ),
        issued.map(|(id, hash)| format!("{id}:{hash}")).join(","),
        "api_keys holds exactly the issued keys"
    );
    keys
}

pub fn digest(token: &ApiToken) -> String {
    sha256_hex(token.as_str().as_bytes())
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub fn admission_snapshot(server: &Server) -> String {
    server.sql(
        "select json_build_array(
           (select json_agg(l order by id) from library l),
           (select json_agg(f order by library_id, item_key) from file f),
           (select count(*) from object),
           (select json_agg(p order by token_hash) from pending_uploads p))",
    )
}
