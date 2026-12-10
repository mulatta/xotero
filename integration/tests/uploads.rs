use md5::{Digest, Md5};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};

use crate::support::api::{Api, Response};
use crate::support::ids::{ApiToken, Library, LibraryId, LibraryVersion, ObjectKey};
use crate::support::raw::{self, Framing};
use crate::support::seed::{self, admission_snapshot, BOB, BOB_LIBRARY};
use crate::support::server::{Server, OWNER, OWNER_LIBRARY};
use crate::support::services::Services;
use crate::support::upload::Upload;

const HELLO: &[u8] = b"hello";
const WORLD: &[u8] = b"world";
const DENIED_BODY: &[u8] = b"upload access revoked";
const MAX_DECODED_BODY: usize = 256 * 1024 * 1024;
const BOUNDARY_ITEM: &str = "BNDRY222";

fn md5_hex(payload: &[u8]) -> String {
    format!("{:x}", Md5::digest(payload))
}

fn create_attachment(server: &Server, library: LibraryId, item: ObjectKey, filename: &str) {
    server.sql(&format!(
        "insert into object (library_id, kind, key, version, data)
         select id, 'item', '{item}', version,
                jsonb_build_object(
                  'key', '{item}', 'version', version,
                  'itemType', 'attachment', 'linkMode', 'imported_file',
                  'filename', '{filename}')
         from library where id = {library}"
    ));
}

fn file_path(owner: Library, item: ObjectKey) -> String {
    owner.path(&format!("/items/{item}/file"))
}

fn pending_md5(server: &Server, upload: &str) -> String {
    server.sql(&format!(
        "select md5 from pending_uploads where token_hash = decode('{}', 'hex')",
        seed::sha256_hex(upload.as_bytes())
    ))
}

fn file_row(server: &Server, library: LibraryId, item: ObjectKey) -> (String, String) {
    let row = server.sql(&format!(
        "select md5 || '|' || blob_key from file
         where library_id = {library} and item_key = '{item}'"
    ));
    let (md5, blob_key) = row
        .split_once('|')
        .unwrap_or_else(|| panic!("no file row for {library}/{item}: {row:?}"));
    (md5.to_owned(), blob_key.to_owned())
}

async fn authorize(
    server: &Server<'_>,
    path: &str,
    key: &ApiToken,
    condition: (&str, &str),
    payload: &[u8],
) -> Upload {
    let md5 = md5_hex(payload);
    let authorized = server
        .api()
        .post(path)
        .key(key)
        .header(condition.0, condition.1)
        .form(&[
            ("md5", md5.as_str()),
            ("filename", "upload.pdf"),
            ("filesize", payload.len().to_string().as_str()),
            ("mtime", "1"),
        ])
        .send()
        .await;
    assert_eq!(authorized.status, StatusCode::OK, "{path}: {authorized:?}");
    let upload = Upload::parse(&authorized.json());
    assert_eq!(pending_md5(server, &upload.key), md5, "{path}");
    upload
}

async fn upload(api: &Api, upload: &str, payload: &[u8]) -> Response {
    api.post(&format!("/uploads/{upload}"))
        .body(payload.to_vec())
        .send()
        .await
}

async fn register(api: &Api, path: &str, key: &ApiToken, upload: &str) -> Response {
    api.post(path)
        .key(key)
        .header("If-None-Match", "*")
        .form(&[("upload", upload)])
        .send()
        .await
}

async fn store_file(server: &Server<'_>, path: &str, key: &ApiToken, payload: &[u8]) {
    let api = server.api();
    let pending = authorize(server, path, key, ("If-None-Match", "*"), payload).await;
    let uploaded = pending.send(&api, payload).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{path}: {uploaded:?}");
    let registered = register(&api, path, key, &pending.key).await;
    assert_eq!(
        registered.status,
        StatusCode::NO_CONTENT,
        "{path}: {registered:?}"
    );
}

async fn download(api: &Api, path: &str, key: &ApiToken) -> Vec<u8> {
    let redirect = api.get(path).key(key).send().await;
    assert_eq!(redirect.status, StatusCode::FOUND, "{path}: {redirect:?}");
    let location = redirect.header("Location").expect("signed download URL");
    let downloaded = api.url(Method::GET, location).send().await;
    assert_eq!(downloaded.status, StatusCode::OK, "{path}: {downloaded:?}");
    downloaded.body
}

fn assert_refused(server: &Server, upload_path: &str, refused: &Response, before: &str) {
    assert_eq!(
        refused.status,
        StatusCode::FORBIDDEN,
        "{upload_path}: {refused:?}"
    );
    assert_eq!(refused.body, DENIED_BODY, "{upload_path}: {refused:?}");
    assert_eq!(admission_snapshot(server), before, "{upload_path}");
}

fn incomplete_upload(server: &Server, upload_path: &str) -> u16 {
    raw::incomplete_body(
        &server.address(),
        "POST",
        upload_path,
        None,
        Framing::ContentLength,
    )
}

#[tokio::test]
async fn same_attachment_key_stays_isolated_across_personal_libraries() {
    let (server, keys) = seed::key_auth_server().await;
    let api = server.api();
    let item = ObjectKey::new("SHARED22");
    create_attachment(&server, OWNER_LIBRARY, item, "shared.pdf");
    create_attachment(&server, BOB_LIBRARY, item, "shared.pdf");
    let owner_file = file_path(Library::User(OWNER), item);
    let bob_file = file_path(Library::User(BOB), item);

    store_file(&server, &owner_file, &keys.owner.token, HELLO).await;
    store_file(&server, &bob_file, &keys.bob_full.token, WORLD).await;

    let (owner_md5, owner_blob) = file_row(&server, OWNER_LIBRARY, item);
    let (bob_md5, bob_blob) = file_row(&server, BOB_LIBRARY, item);
    assert_eq!(owner_md5, md5_hex(HELLO));
    assert_eq!(bob_md5, md5_hex(WORLD));
    assert!(
        owner_blob.starts_with(&format!("libraries/{OWNER_LIBRARY}/uploads/")),
        "{owner_blob}"
    );
    assert!(
        bob_blob.starts_with(&format!("libraries/{BOB_LIBRARY}/uploads/")),
        "{bob_blob}"
    );
    let (_, seeded_blob) = file_row(&server, OWNER_LIBRARY, ObjectKey::new("CHKATT22"));
    assert_ne!(bob_blob, seeded_blob);
    assert_ne!(bob_blob, owner_blob);
    assert_eq!(download(&api, &owner_file, &keys.owner.token).await, HELLO);
    assert_eq!(download(&api, &bob_file, &keys.bob_full.token).await, WORLD);
}

#[tokio::test]
async fn recovery_upload_cannot_cross_bootstrap_user_reconfiguration() {
    let (server, keys) = seed::key_auth_server().await;
    let recovery = seed::recovery();
    let item = ObjectKey::new("SHARED22");
    create_attachment(&server, OWNER_LIBRARY, item, "shared.pdf");
    let file = file_path(Library::User(OWNER), item);
    store_file(&server, &file, &keys.owner.token, HELLO).await;
    let hello_md5 = md5_hex(HELLO);
    assert_eq!(file_row(&server, OWNER_LIBRARY, item).0, hello_md5);

    let pending = authorize(
        &server,
        &file,
        &recovery,
        ("If-Match", hello_md5.as_str()),
        WORLD,
    )
    .await;
    let rebind = |user| {
        format!(
            "update pending_uploads set bootstrap_user_id = {user}
             where library_id = {OWNER_LIBRARY} and item_key = '{item}'"
        )
    };
    assert_eq!(
        server.sql(&format!(
            "select bootstrap_user_id from pending_uploads
             where library_id = {OWNER_LIBRARY} and item_key = '{item}'"
        )),
        OWNER.to_string()
    );
    server.sql(&rebind(BOB));
    let server = server
        .restart(seed::key_auth_config())
        .await
        .expect("server restarts");
    let api = server.api();
    let upload_path = format!("/uploads/{}", pending.key);

    let before = admission_snapshot(&server);
    assert_eq!(incomplete_upload(&server, &upload_path), 403);
    assert_eq!(admission_snapshot(&server), before);
    let refused = upload(&api, &pending.key, WORLD).await;
    assert_refused(&server, &upload_path, &refused, &before);

    server.sql(&rebind(OWNER));
    let uploaded = upload(&api, &pending.key, WORLD).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
}

#[tokio::test]
async fn revoked_key_cannot_finish_an_authorized_upload() {
    let (server, keys) = seed::key_auth_server().await;
    let item = ObjectKey::new("REVKE222");
    create_attachment(&server, BOB_LIBRARY, item, "revoked.pdf");
    let file = file_path(Library::User(BOB), item);
    let pending = authorize(
        &server,
        &file,
        &keys.bob_full.token,
        ("If-None-Match", "*"),
        WORLD,
    )
    .await;
    let server = server
        .restart(seed::key_auth_config())
        .await
        .expect("server restarts");
    let api = server.api();
    let upload_path = format!("/uploads/{}", pending.key);
    let set_revoked = |revoked_at| {
        format!(
            "update api_keys set revoked_at = {revoked_at} where id = {}",
            keys.bob_full.id
        )
    };

    server.sql(&set_revoked("now()"));
    let before = admission_snapshot(&server);
    assert_eq!(incomplete_upload(&server, &upload_path), 403);
    assert_eq!(admission_snapshot(&server), before);
    let refused = upload(&api, &pending.key, WORLD).await;
    assert_refused(&server, &upload_path, &refused, &before);

    server.sql(&set_revoked("null"));
    let uploaded = upload(&api, &pending.key, WORLD).await;
    assert_eq!(uploaded.status, StatusCode::CREATED, "{uploaded:?}");
}

const CRC_TABLE: [u32; 256] = {
    let mut table = [0; 256];
    let mut index = 0;
    while index < 256 {
        let mut crc = index as u32;
        let mut bit = 0;
        while bit < 8 {
            crc = if crc & 1 == 1 {
                0xEDB8_8320 ^ (crc >> 1)
            } else {
                crc >> 1
            };
            bit += 1;
        }
        table[index] = crc;
        index += 1;
    }
    table
};

struct Crc32(u32);

impl Crc32 {
    fn update(&mut self, bytes: impl IntoIterator<Item = u8>) {
        for byte in bytes {
            self.0 = CRC_TABLE[usize::from((self.0 as u8) ^ byte)] ^ (self.0 >> 8);
        }
    }
}

struct Bits {
    out: Vec<u8>,
    pending: u64,
    count: u32,
}

impl Bits {
    fn put(&mut self, value: u32, width: u32) {
        self.pending |= u64::from(value) << self.count;
        self.count += width;
        while self.count >= 8 {
            self.out.push(self.pending as u8);
            self.pending >>= 8;
            self.count -= 8;
        }
    }

    fn code(&mut self, code: u32, width: u32) {
        self.put(code.reverse_bits() >> (32 - width), width);
    }

    fn literal(&mut self, byte: u8) {
        self.code(0x30 + u32::from(byte), 8);
    }
}

enum Corruption {
    Truncated,
    Crc,
}

fn gzip_items(size: usize, corruption: Option<Corruption>) -> Vec<u8> {
    let prefix = format!(r#"[{{"key":"{BOUNDARY_ITEM}","itemType":"book"}}]"#);
    let padding = size - prefix.len();
    let mut bits = Bits {
        out: vec![0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff],
        pending: 0,
        count: 0,
    };
    bits.put(1, 1);
    bits.put(1, 2);
    prefix.bytes().for_each(|byte| bits.literal(byte));
    bits.literal(b' ');
    let mut remaining = padding - 1;
    while remaining >= 258 {
        bits.code(0xC5, 8);
        bits.code(0, 5);
        remaining -= 258;
    }
    (0..remaining).for_each(|_| bits.literal(b' '));
    bits.code(0, 7);
    bits.put(0, 7);
    let mut gzip = bits.out;
    let mut crc = Crc32(!0);
    crc.update(prefix.bytes());
    crc.update(std::iter::repeat_n(b' ', padding));
    gzip.extend((!crc.0).to_le_bytes());
    gzip.extend(u32::try_from(size).expect("size fits ISIZE").to_le_bytes());
    match corruption {
        None => {}
        Some(Corruption::Truncated) => gzip.truncate(gzip.len() - 4),
        Some(Corruption::Crc) => {
            let crc_byte = gzip.len() - 8;
            gzip[crc_byte] ^= 1;
        }
    }
    gzip
}

async fn post_gzip(
    api: &Api,
    key: &ApiToken,
    version: LibraryVersion,
    size: usize,
    corruption: Option<Corruption>,
) -> Response {
    api.post(&Library::User(OWNER).path("/items"))
        .key(key)
        .unmodified_since(version)
        .header("Content-Encoding", "gzip")
        .header("Content-Type", "application/json")
        .body(gzip_items(size, corruption))
        .send()
        .await
}

fn snapshot_json(server: &Server) -> Value {
    serde_json::from_str(&admission_snapshot(server)).expect("admission snapshot is JSON")
}

#[tokio::test]
async fn gzip_admission_enforces_exact_public_and_authenticated_boundaries() {
    let recovery = seed::recovery();
    let server = Server::start(Services::shared().await, seed::key_auth_config())
        .await
        .expect("server starts");
    let api = server.api();
    let version = server.library_version(OWNER_LIBRARY);
    let boundary_count = || {
        server.sql(&format!(
            "select count(*) from object
             where library_id = {OWNER_LIBRARY} and key = '{BOUNDARY_ITEM}'"
        ))
    };

    let before = admission_snapshot(&server);
    for corruption in [Corruption::Truncated, Corruption::Crc] {
        let refused = post_gzip(&api, &recovery, version, 64, Some(corruption)).await;
        assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{refused:?}");
    }
    let refused = post_gzip(&api, &recovery, version, MAX_DECODED_BODY + 1, None).await;
    assert_eq!(refused.status, StatusCode::PAYLOAD_TOO_LARGE, "{refused:?}");
    assert_eq!(admission_snapshot(&server), before);
    assert_eq!(boundary_count(), "0");

    let before = snapshot_json(&server);
    let accepted = post_gzip(&api, &recovery, version, MAX_DECODED_BODY, None).await;
    assert_eq!(accepted.status, StatusCode::OK, "{accepted:?}");
    assert_eq!(
        accepted.json()["successful"]["0"]["key"],
        BOUNDARY_ITEM,
        "{accepted:?}"
    );
    let after_version = server.library_version(OWNER_LIBRARY);
    assert_eq!(after_version.get(), version.get() + 1);
    assert_eq!(accepted.version(), Ok(after_version));
    let after = snapshot_json(&server);
    assert_eq!(after[2], before[2].as_i64().expect("object count") + 1);
    assert_eq!(after[1], before[1]);
    assert_eq!(after[3], before[3]);
    assert_eq!(boundary_count(), "1");
    let stored = api
        .get(&Library::User(OWNER).path(&format!("/items/{BOUNDARY_ITEM}")))
        .key(&recovery)
        .send()
        .await;
    assert_eq!(stored.status, StatusCode::OK, "{stored:?}");
    assert_eq!(
        stored.json()["data"],
        json!({"key": BOUNDARY_ITEM, "version": after_version.get(), "itemType": "book"})
    );
}
