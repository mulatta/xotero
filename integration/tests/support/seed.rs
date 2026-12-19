use sha2::{Digest, Sha256};

use super::ids::ApiToken;
use super::server::{Server, ServerConfig};
use super::services::Services;

pub const BOB: &str = "00000000-0000-0000-0000-000000000202";
pub const BOB_LIBRARY: &str = "00000000-0000-0000-0000-000000000022";
pub const GROUP: &str = "00000000-0000-0000-0000-000000000303";
pub const GROUP_LIBRARY: &str = "00000000-0000-0000-0000-000000000033";

pub struct DbKey {
    pub id: &'static str,
    pub token: ApiToken,
}

pub struct KeyAuth {
    pub owner: DbKey,
    pub bob_limited: DbKey,
    pub bob_full: DbKey,
    pub revoked: DbKey,
}

impl KeyAuth {
    fn all(&self) -> [&DbKey; 4] {
        [
            &self.owner,
            &self.bob_limited,
            &self.bob_full,
            &self.revoked,
        ]
    }
}

fn key(id: &'static str, token: &str) -> DbKey {
    DbKey {
        id,
        token: ApiToken::new(token),
    }
}

pub async fn key_auth_server() -> (Server<'static>, KeyAuth) {
    let server = Server::start(Services::shared().await, ServerConfig::new())
        .await
        .expect("server starts");
    let keys = key_auth(&server);
    (server, keys)
}

pub fn key_auth(server: &Server) -> KeyAuth {
    let keys = KeyAuth {
        owner: key(
            "00000000-0000-0000-0000-000000001001",
            "AliceKey23456789AbCdEfGh",
        ),
        bob_limited: key(
            "00000000-0000-0000-0000-000000001002",
            "BobKeyAB23456789CdEfGhJk",
        ),
        bob_full: key(
            "00000000-0000-0000-0000-000000001005",
            "BobFllAB23456789CdEfGhJK",
        ),
        revoked: key(
            "00000000-0000-0000-0000-000000001003",
            "RevokedK23456789AbCdEfGh",
        ),
    };
    let digest = |key: &DbKey| digest(&key.token);
    let owner = server.owner();
    server.sql(&format!(
        r#"insert into users (id, username, display_name) values ('{BOB}', 'bob', 'Bob');
        insert into library (id, kind)
        values ('{BOB_LIBRARY}', 'personal'), ('{GROUP_LIBRARY}', 'group');
        insert into personal_libraries (user_id, library_id) values ('{BOB}', '{BOB_LIBRARY}');
        insert into groups (id, library_id, owner_user_id, name, library_editing, file_editing)
        values ('{GROUP}', '{GROUP_LIBRARY}', '{owner}', 'Alice Research Group', 'admins', 'admins');
        insert into group_memberships (group_id, user_id, role)
        values ('{GROUP}', '{owner}', 'owner'), ('{GROUP}', '{BOB}', 'member');
        insert into api_keys (id, user_id, name, token_hash, revoked_at) values
        ('{owner_id}', '{owner}', 'Alice desktop', decode('{owner_hash}', 'hex'), null),
        ('{limited_id}', '{BOB}', 'Bob limited', decode('{limited_hash}', 'hex'), null),
        ('{full_id}', '{BOB}', 'Bob desktop', decode('{full_hash}', 'hex'), null),
        ('{revoked_id}', '{BOB}', 'Revoked', decode('{revoked_hash}', 'hex'), now());
        insert into api_key_libraries (api_key_id, library_id, write, files)
        select '{owner_id}', library_id, true, true
        from personal_libraries where user_id = '{owner}';
        insert into api_key_libraries (api_key_id, library_id, write, files) values
        ('{owner_id}', '{GROUP_LIBRARY}', true, true),
        ('{limited_id}', '{BOB_LIBRARY}', false, true),
        ('{limited_id}', '{GROUP_LIBRARY}', true, false),
        ('{full_id}', '{BOB_LIBRARY}', true, true),
        ('{full_id}', '{GROUP_LIBRARY}', true, true),
        ('{revoked_id}', '{BOB_LIBRARY}', true, true)"#,
        owner_id = keys.owner.id,
        owner_hash = digest(&keys.owner),
        limited_id = keys.bob_limited.id,
        limited_hash = digest(&keys.bob_limited),
        full_id = keys.bob_full.id,
        full_hash = digest(&keys.bob_full),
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

pub fn personal_library(server: &Server, user: &str) -> String {
    server.sql(&format!(
        "select library_id from personal_libraries where user_id = '{user}'"
    ))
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
