use std::io::Write;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use reqwest::{Method, StatusCode};
use sha2::{Digest as _, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpSocket, TcpStream};

use super::api::Request;
use super::ids::ApiToken;
use super::seed::{self, personal_library, GROUP, GROUP_LIBRARY};
use super::server::{Server, ServerConfig, OWNER_USERNAME};
use super::services::Services;
use super::sessions::{password_session, LOGIN, PASSWORD};
use super::sync::{bytes_of, id, Desk};
use super::translator::{answer, Asked, Fake, Reply};
use crate::limits::*;
use crate::table::Work;

const CONTROL: &str = "\\u0001";
const LARGEST_EDIT: usize = {
    let fits = (MAX_BATCH - 4 * KIB) / CONTROL.len();
    if fits < MAX_NOTE {
        fits
    } else {
        MAX_NOTE
    }
};
pub const UI: &str = "https://ui.example.test";
const CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const CREDIT: &str = r#"{"role":"author","family":"a","given":"b"}"#;
const CREDITED: &str = r#"{"creatorType":"author","lastName":"a","firstName":"b"}"#;
const DIGEST: &str = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

pub struct Rig {
    pub server: Arc<Server<'static>>,
    pub desk: Desk,
    pub key: ApiToken,
    pub session: ApiToken,
    pub translators: Arc<[Fake; 2]>,
    account: String,
}

pub struct Case {
    pub name: &'static str,
    pub translated: fn() -> String,
    pub make: fn(&Rig) -> Request,
    pub status: StatusCode,
}

pub fn nothing() -> String {
    "[]".to_owned()
}

impl Rig {
    pub async fn new(config: ServerConfig, translated: fn() -> String) -> Self {
        let served = AtomicUsize::new(0);
        Self::translating(config, move |_| {
            match served.fetch_add(1, Ordering::Relaxed) {
                0 => nothing(),
                _ => translated(),
            }
        })
        .await
    }

    pub async fn translating(
        mut config: ServerConfig,
        translated: impl Fn(&Asked) -> String + Send + Sync + 'static,
    ) -> Self {
        let services = Services::shared().await;
        let translated = Arc::new(translated);
        let translator = || {
            let translated = Arc::clone(&translated);
            Fake::start(services, move |asked| {
                let body = translated(asked);
                Reply::Whole(answer("200 OK", "application/json", body.as_bytes()))
            })
        };
        let translators = [translator(), translator()];
        config.environment.extend([
            ("XOTERO_TRANSLATION_LOOKUP_SOCKET", translators[0].socket()),
            ("XOTERO_TRANSLATION_FILES_SOCKET", translators[1].socket()),
        ]);
        let server = Server::start(services, config)
            .await
            .expect("server starts");
        let keys = seed::key_auth(&server);
        let account = server.owner().to_owned();
        let library = personal_library(&server, &account);
        let desk = Desk::open(&server, &keys.owner.token, &library).await;
        let session = password_session(&server, OWNER_USERNAME).await.access;
        let rig = Self {
            server: Arc::new(server),
            desk,
            key: keys.owner.token,
            session,
            translators: Arc::new(translators),
            account,
        };
        rig.settle();
        rig
    }

    pub async fn beside(&self, number: usize) -> Self {
        let name = format!("member{number}");
        let account = format!("00000000-0000-0000-0001-{number:012x}");
        let library = format!("00000000-0000-0000-0002-{number:012x}");
        let key = ApiToken::new(&format!("MemberKey{number:015}"));
        self.server.sql(&format!(
            "insert into users (id, username, display_name) values ('{account}', '{name}', 'M'); \
             insert into library (id, kind) values ('{library}', 'personal'); \
             insert into personal_libraries (user_id, library_id) \
             values ('{account}', '{library}'); \
             insert into api_keys (id, user_id, name, token_hash) \
             values ('{account}', '{account}', 'desktop', decode('{hash}', 'hex')); \
             insert into api_key_libraries (api_key_id, library_id, write, files) \
             values ('{account}', '{library}', true, true)",
            hash = seed::digest(&key)
        ));
        let rig = Self {
            server: Arc::clone(&self.server),
            desk: Desk::open(&self.server, &key, &library).await,
            session: password_session(&self.server, &name).await.access,
            key,
            translators: Arc::clone(&self.translators),
            account,
        };
        rig.settle();
        rig
    }

    fn settle(&self) {
        self.cells(&format!(
            "select 1, '{0}'::uuid, 0, 'purged', 'false' union all \
             select 1, '{0}'::uuid, 0, 'title', '\"a\"'",
            record(0)
        ));
    }

    pub fn cells(&self, rows: &str) {
        self.server.sql(&format!(
            "with made as (insert into cells (number, changed_ms, library_id, record_id, \
                                              command_id, account_id, kind, field, value) \
                           select number, 1, '{library}', record, '{COMMAND}', '{account}', kind, \
                                  field, value \
                           from ({rows}) as r(number, record, kind, field, value) \
                           returning number) \
             update library set head = greatest(head, (select max(number) from made)) \
             where id = '{library}'; analyze cells",
            library = self.desk.library,
            account = self.account,
        ));
    }

    fn commands(&self, commands: &[String]) -> Request {
        self.desk
            .request(Method::POST, "commands")
            .raw(self.batch(commands))
    }

    fn batch(&self, commands: &[String]) -> String {
        format!(
            r#"{{"epoch":"{}","commands":[{}]}}"#,
            self.desk.epoch,
            commands.join(",")
        )
    }

    pub fn page(&self) -> Request {
        let after = format!("changes?epoch={}&after=1", self.desk.epoch);
        self.desk.request(Method::GET, &after)
    }
}

const COMMAND: &str = "0193a1b2-0000-7000-8000-0000000000c1";

fn record(n: usize) -> String {
    format!("0193a1b2-0000-7000-8000-{n:012x}")
}

const RECORD: &str = "('0193a1b2-0000-7000-8000-' || lpad(to_hex(g), 12, '0'))::uuid";

fn live(kind: usize, records: usize) -> String {
    format!("select g, {RECORD}, {kind}, 'purged', 'false' from generate_series(1, {records}) g")
}

fn note(text: &str) -> String {
    format!(
        r#"{{"id":"{}","type":"note.create","note":"{}","parent":null,"values":{{"text":"{text}"}}}}"#,
        id(),
        id()
    )
}

fn purge(purged: usize) -> String {
    format!(
        r#"{{"id":"{}","type":"record.purge","record":"{}","base":"{DIGEST}"}}"#,
        id(),
        record(purged)
    )
}

fn moved(moved: usize, parent: usize) -> String {
    format!(
        r#"{{"id":"{}","type":"record.move","record":"{}","parent":"{}","base":null}}"#,
        id(),
        record(moved),
        record(parent)
    )
}

fn rewritten(note: usize, text: &str) -> String {
    format!(
        r#"{{"id":"{}","type":"note.set_text","note":"{}","base":null,"text":"{text}"}}"#,
        id(),
        record(note)
    )
}

fn texts(first: usize, count: usize, unit: &str) -> String {
    format!(
        "select g, {RECORD}, 1, f.field, \
                case f.field when 'text' then '\"' || repeat('{unit}', {LARGEST_EDIT}) || '\"' \
                             else 'false' end \
         from generate_series({first}, {first} + {count} - 1) g, \
              (values ('purged'), ('text')) as f(field)"
    )
}

fn chain(depth: usize) -> String {
    format!(
        "select g, {RECORD}, 4, 'purged', 'false' from generate_series(1, {depth}) g \
         union all \
         select g, {RECORD}, 4, 'parent', \
                case g when 1 then 'null' else '\"0193a1b2-0000-7000-8000-' \
                     || lpad(to_hex(g - 1), 12, '0') || '\"' end \
         from generate_series(1, {depth}) g"
    )
}

fn filled(mut commands: Vec<String>, last: Vec<String>) -> Vec<String> {
    commands.extend(last);
    let used: usize = commands.iter().map(|command| command.len() + 1).sum();
    commands.extend(notes(MAX_BATCH - used, "a"));
    commands
}

fn wide(rig: &Rig) -> Vec<String> {
    const TAGGED: usize = 20_001;
    const PARENTS: usize = 30_000;
    let depth = MAX_CELLS_READ - 1;
    let lists = MAX_NAMES_AND_CELLS / MAX_CREATORS;
    let parents = MAX_COMMANDS - 2 - lists - MAX_BATCH / MAX_NOTE - 1;
    rig.cells(&chain(depth));
    long_tags(rig, TAGGED, MAX_CELLS_READ - 1 - parents);
    rig.cells(&format!(
        "select 1, '{}'::uuid, 0, 'purged', 'false' union all \
         select g, {RECORD}, 4, 'purged', 'false' \
         from generate_series({PARENTS} + 1, {PARENTS} + {parents}) g",
        record(TAGGED)
    ));
    let mut commands = vec![moved(depth - 1, depth), purge(TAGGED)];
    commands.extend((1..=parents).map(|n| purge(PARENTS + n)));
    commands.extend(credits(lists));
    commands
}

fn family(rig: &Rig) -> Vec<String> {
    const HEAD: usize = 50_000;
    let below = (MAX_CELLS_READ - 1) / 2;
    rig.cells(&format!(
        "select 1, '{head}'::uuid, 0, 'purged', 'false' union all \
         select g, {RECORD}, 1, cell.field, cell.value \
         from generate_series({HEAD} + 1, {HEAD} + {below}) g, \
              (values ('purged', 'false'), ('parent', '\"{head}\"')) as cell(field, value)",
        head = record(HEAD)
    ));
    let version = bytes_of(COMMAND);
    let mut hash = Sha256::new();
    let cell = |hash: &mut Sha256, name: &str| {
        hash.update(name.as_bytes());
        hash.update([0]);
        hash.update(&version);
    };
    cell(&mut hash, "purged");
    for n in 1..=below {
        hash.update([0]);
        hash.update(bytes_of(&record(HEAD + n)));
        cell(&mut hash, "parent");
        cell(&mut hash, "purged");
    }
    let digest: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    vec![format!(
        r#"{{"id":"{}","type":"record.purge","record":"{}","base":"{digest}"}}"#,
        id(),
        record(HEAD)
    )]
}

fn notes(left: usize, unit: &str) -> Vec<String> {
    let encoded = unit.len();
    let frame = note("").len() + 1;
    let mut left = left - 128;
    let mut made = Vec::new();
    while left > frame + encoded {
        let units = MAX_NOTE.min((left - frame) / encoded);
        left -= frame + units * encoded;
        made.push(note(&unit.repeat(units)));
    }
    made
}

fn credits(lists: usize) -> Vec<String> {
    let most = (MAX_NAMES_AND_CELLS - 2 * MAX_COMMANDS) / lists;
    let list = vec![CREDIT; most.min(MAX_CREATORS)].join(",");
    (0..lists)
        .map(|_| {
            format!(
                r#"{{"id":"{}","type":"item.create","item":"{}","values":{{"creators":[{list}]}}}}"#,
                id(),
                id()
            )
        })
        .collect()
}

fn long_tags(rig: &Rig, record: usize, tags: usize) {
    rig.cells(&format!(
        "select 1, '{}'::uuid, 0, 'tag:' || lpad(g::text, {MAX_NAME}, 't'), 'true' \
         from generate_series(1, {tags}) g",
        self::record(record)
    ));
}

fn export_tags(rig: &Rig, each: usize) {
    rig.cells(&format!(
        "select g, {RECORD}, 0, 'tag:' || lpad(t::text, {MAX_NAME}, 't'), 'true' \
         from generate_series(1, {EXPORT_RECORDS}) g, generate_series(1, {each}) t"
    ));
}

fn groups(rig: &Rig, count: usize, described: usize) {
    rig.server.sql(&format!(
        "with l as (insert into library (kind) select 'group' from generate_series(1, {count}) \
                    returning id), \
              g as (insert into groups (library_id, owner_user_id, name, description) \
                    select id, '{owner}', 'group', repeat('d', {described}) from l returning id) \
         insert into group_memberships (group_id, user_id, role) \
         select id, '{owner}', 'owner' from g",
        owner = rig.server.owner()
    ));
}

fn keys(rig: &Rig, count: usize) {
    rig.server.sql(&format!(
        "insert into api_keys (id, user_id, name, token_hash) \
         select gen_random_uuid(), '{}', repeat('k', 255), \
                decode(lpad(to_hex(g), 64, '0'), 'hex') \
         from generate_series(1, {count}) g",
        rig.server.owner()
    ));
}

fn files(rig: &Rig, count: usize) {
    rig.server.sql(&format!(
        "insert into files (size, library_id, attachment_id, sha256, content_type) \
         select 1, '{GROUP_LIBRARY}', {RECORD}, encode(sha256(g::text::bytea), 'hex'), \
                'application/pdf' \
         from generate_series(1, {count}) g"
    ));
}

fn delete_group(rig: &Rig, groups: &str) -> Request {
    api(rig, Method::DELETE, &format!("{groups}/{GROUP}")).header("If-Match", "\"1\"")
}

fn sessions(rig: &Rig, count: usize) {
    rig.server.sql(&format!(
        "insert into sessions (user_id, method, remember, expires_at, access_hash, \
                               access_expires_at, device) \
         select '{}', 'password', true, now() + interval '1 day', sha256(g::text::bytea), now(), \
                'Samsung Internet on ChromeOS' \
         from generate_series(1, {count}) g",
        rig.server.owner()
    ));
}

fn users(rig: &Rig, count: usize) {
    rig.server.sql(&format!(
        "insert into users (username, display_name) \
         select 'reader' || g, repeat('r', 255) from generate_series(1, {count}) g"
    ));
}

fn members(rig: &Rig, count: usize) {
    rig.server.sql(&format!(
        "with u as (insert into users (username, display_name) \
                    select 'member' || g, repeat('m', 255) from generate_series(1, {count}) g \
                    returning id) \
         insert into group_memberships (group_id, user_id, role) select '{GROUP}', id, 'member' from u"
    ));
}

fn finished_uploads(rig: &Rig, count: usize) {
    rig.server.sql(&format!(
        "insert into uploads (expires_at, size, account_id, library_id, finished, sha256) \
         select now() + interval '1 day', 1, '{}', '{}', true, '{DIGEST}' \
         from generate_series(1, {count})",
        rig.account, rig.desk.library
    ));
}

fn filled_form(form: String) -> String {
    let spaces = " ".repeat(MAX_FORM - form.len());
    form + &spaces
}

fn gzip(bytes: &[u8]) -> Vec<u8> {
    let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::none());
    encoder.write_all(bytes).expect("gzip in memory");
    encoder.finish().expect("gzip in memory")
}

pub fn api(rig: &Rig, method: Method, path: &str) -> Request {
    rig.server.api().request(method, path).bearer(&rig.session)
}

fn list_of(entry: &str, most: usize, entries: usize, frame: usize) -> String {
    vec![entry; entries.min((most - frame) / (entry.len() + 1))].join(",")
}

pub fn small(rig: &Rig, work: Work) -> Request {
    match work {
        Work::Nothing => api(rig, Method::GET, "/health/live"),
        Work::Small => api(rig, Method::GET, &format!("/v1/groups/{GROUP}")),
        Work::List => api(rig, Method::GET, "/v1/libraries"),
        Work::Password => api(rig, Method::POST, LOGIN).raw("{}".to_owned()),
        Work::Commands => rig.commands(&[note("a")]),
        Work::Page => rig.page(),
        Work::Note => rig
            .desk
            .request(Method::GET, &format!("notes/{}/text", id())),
        Work::Text => rig
            .desk
            .request(Method::PUT, &format!("files/{}/text?sha256={DIGEST}", id()))
            .bytes(b"a".to_vec()),
        Work::Search => rig.desk.request(Method::GET, "search?q=nothing"),
        Work::Export => export(rig, 0..1),
        Work::Lookup => lookup(rig),
        Work::Convert => api(rig, Method::POST, "/v1/convert").bytes(b"a".to_vec()),
    }
}

pub fn lookup(rig: &Rig) -> Request {
    api(rig, Method::POST, "/v1/lookup").raw(r#"{"identifier":"10.1234/example"}"#.to_owned())
}

fn export(rig: &Rig, records: std::ops::Range<usize>) -> Request {
    let records: Vec<String> = records.map(|n| format!("\"{}\"", record(n))).collect();
    api(rig, Method::POST, &rig.desk.path("export")).raw(format!(
        r#"{{"format":"ris","records":[{}]}}"#,
        records.join(",")
    ))
}

pub fn convert(rig: &Rig) -> Request {
    api(rig, Method::POST, "/v1/convert")
        .header("Content-Encoding", "gzip")
        .bytes(gzip(&vec![b'a'; MAX_IMPORT - KIB]))
}

pub fn login(rig: &Rig, username: &str) -> Request {
    let login = format!(r#"{{"username":"{username}","password":"{PASSWORD}"}}"#);
    rig.server
        .api()
        .request(Method::POST, LOGIN)
        .raw(filled_form(login))
}

fn invited() -> String {
    format!("xoi{}", "0".repeat(64))
}

pub fn invite(rig: &Rig, username: &str) {
    rig.server.sql(&format!(
        "insert into invitations (token_hash, username, display_name) \
         values (sha256('{}'), '{username}', 'Invited')",
        invited()
    ));
}

pub fn invitation(rig: &Rig) -> Request {
    let form = format!(r#"{{"token":"{}","password":"{PASSWORD}"}}"#, invited());
    rig.server
        .api()
        .request(Method::POST, "/v1/auth/accept")
        .raw(filled_form(form))
}

pub fn full_body(rig: &Rig) -> Request {
    rig.commands(&notes(MAX_BATCH, "a"))
}

pub fn group_commands(rig: &Rig) -> Request {
    let mut desk = rig.desk.clone();
    desk.library = GROUP_LIBRARY.to_owned();
    desk.request(Method::POST, "commands")
        .raw(rig.batch(&[note("a")]))
}

pub fn by_key(rig: &Rig, method: Method, path: &str) -> Request {
    rig.server.api().request(method, path).bearer(&rig.key)
}

fn head(rig: &Rig, line: &str, more: &str) -> String {
    format!(
        "{line} HTTP/1.1\r\nHost: {}\r\nXotero-Client: 1\r\nAuthorization: Bearer {}\r\n{more}\r\n",
        rig.server.address(),
        rig.session.as_str()
    )
}

pub async fn after_a_large_body(rig: &Rig) -> TcpStream {
    let address = rig.server.address();
    let mut stream = TcpStream::connect(address).await.expect("connect");
    let line = format!("POST {}", rig.desk.path("commands"));
    let head = head(rig, &line, &format!("Content-Length: {MIB}\r\n"));
    stream.write_all(head.as_bytes()).await.expect("ask");
    stream.write_all(&vec![b'x'; MIB]).await.expect("send");
    let mut answer = [0; KIB];
    let read = stream.read(&mut answer).await.expect("an answer");
    assert!(answer[..read].starts_with(b"HTTP/1.1 400"));
    stream
}

pub async fn ask_for_a_page(rig: &Rig, stream: &mut TcpStream) {
    let changes = format!("changes?epoch={}&after=1", rig.desk.epoch);
    let head = head(rig, &format!("GET {}", rig.desk.path(&changes)), "");
    stream.write_all(head.as_bytes()).await.expect("ask");
}

pub async fn unread_note(rig: &Rig) -> TcpStream {
    let socket = TcpSocket::new_v4().expect("a socket");
    socket
        .set_recv_buffer_size(64 * KIB as u32)
        .expect("a small receive buffer");
    let address = rig.server.address().parse().expect("an address");
    let mut stream = socket.connect(address).await.expect("connect");
    let note = format!("notes/{}/text", record(FILLED_NOTE));
    let line = format!("GET {}", rig.desk.path(&note));
    let head = head(rig, &line, "Connection: close\r\n");
    stream.write_all(head.as_bytes()).await.expect("ask");
    stream.readable().await.expect("the answer begins");
    stream
}

pub fn translated() -> impl Fn(&Asked) -> String + Send + Sync + 'static {
    let found = full_of(TITLED, LOOKUP_ANSWER, 2);
    let converted = beside_long_notes(&full_of_creators(CONVERT_ANSWER));
    let exported = "a".repeat(EXPORT_ANSWER);
    move |asked| {
        match &asked.line {
            line if line.contains("/search") => &found,
            line if line.contains("/import") => &converted,
            _ => &exported,
        }
        .clone()
    }
}

const FILLED_NOTE: usize = 50_000;
const FILLED_ITEMS: usize = 60_000;

fn credited_items(first: usize) -> (usize, String) {
    let records = EXPORT_VALUES / ((CREDIT.len() + 1) * MAX_CREATORS);
    let rows = format!(
        "select g, {RECORD}, 0, f.field, \
                case f.field when 'purged' then 'false' \
                             else '[' || repeat('{CREDIT},', {}) || '{CREDIT}]' end \
         from generate_series({first}, {first} + {records} - 1) g, \
              (values ('purged'), ('creators')) as f(field)",
        MAX_CREATORS - 1
    );
    (records, rows)
}

fn full_page_and_a_creation() -> String {
    format!(
        "select g + 1, {RECORD}, 0, 'title', '\"' || repeat('a', {MAX_VALUE}) || '\"' \
         from generate_series(1, {}) g union all \
         select 1000, '{1}'::uuid, 0, 'f' || g, \
                '\"' || repeat('{CONTROL}', {MAX_VALUE}) || '\"' \
         from generate_series(1, {2}) g union all \
         select 1000, '{1}'::uuid, 0, 'creators', \
                '\"' || repeat('{CONTROL}', {MAX_CREATORS_BYTES}) || '\"'",
        PAGE_BYTES / MAX_VALUE - 1,
        record(1000),
        (MAX_COMMAND_BYTES - MAX_CREATORS_BYTES) / MAX_VALUE
    )
}

pub fn fill(rig: &Rig) {
    rig.cells(&full_page_and_a_creation());
    rig.cells(&texts(FILLED_NOTE, 1, CONTROL));
    rig.cells(&credited_items(FILLED_ITEMS).1);
}

pub fn filled_note(rig: &Rig) -> Request {
    rig.desk
        .request(Method::GET, &format!("notes/{}/text", record(FILLED_NOTE)))
}

pub fn filled_export(rig: &Rig) -> Request {
    export(
        rig,
        FILLED_ITEMS..FILLED_ITEMS + credited_items(FILLED_ITEMS).0,
    )
}

pub fn rewrite(
    rig: &Rig,
    notes: &[String; 2],
    versions: Option<&[String]>,
    round: usize,
) -> Request {
    let unit = ["\\u0001", "\\u0002"][round % 2];
    let first = LARGEST_EDIT;
    let second = ((MAX_BATCH - KIB) / unit.len() - first).max(1);
    let commands: Vec<String> = notes
        .iter()
        .zip([first, second])
        .enumerate()
        .map(|(at, (note, units))| {
            let text = unit.repeat(units);
            match versions {
                Some(versions) => format!(
                    r#"{{"id":"{}","type":"note.set_text","note":"{note}","base":"{}","text":"{text}"}}"#,
                    id(),
                    versions[at]
                ),
                None => format!(
                    r#"{{"id":"{}","type":"note.create","note":"{note}","parent":null,"values":{{"text":"{text}"}}}}"#,
                    id()
                ),
            }
        })
        .collect();
    rig.commands(&commands)
}

fn case(name: &'static str, make: fn(&Rig) -> Request) -> Case {
    Case {
        name,
        translated: nothing,
        make,
        status: StatusCode::OK,
    }
}

pub fn worst(work: Work) -> Vec<Case> {
    match work {
        Work::Nothing => Vec::new(),
        Work::Small => vec![
            Case {
                status: StatusCode::CREATED,
                ..case("a key for as many libraries as its body names", |rig| {
                    groups(rig, MAX_FORM / 90, 1);
                    let libraries = rig.server.sql(
                        "select l.id from library l join groups g on g.library_id = l.id \
                         where g.name = 'group'",
                    );
                    let scopes: Vec<String> = libraries
                        .lines()
                        .map(|id| format!(r#"{{"library":"{id}","write":false,"files":true}}"#))
                        .collect();
                    api(rig, Method::POST, "/v1/me/keys").raw(format!(
                        r#"{{"name":"wide","libraries":[{}]}}"#,
                        scopes.join(",")
                    ))
                })
            },
            Case {
                status: StatusCode::BAD_REQUEST,
                ..case("a login page with a long query", |rig| {
                    let state = "%22".repeat(20_000);
                    rig.server
                        .api()
                        .bare(Method::GET, &format!("/v1/auth/authorize?state={state}"))
                })
            },
        ],
        Work::List => vec![
            case("keys up to the limit of a list", |rig| {
                keys(rig, MAX_LIST / 500);
                api(rig, Method::GET, "/v1/me/keys")
            }),
            case("groups up to the limit of a list", |rig| {
                groups(rig, MAX_LIST / 600, 100);
                api(rig, Method::GET, "/v1/groups")
            }),
            case("libraries up to the limit of a list", |rig| {
                groups(rig, MAX_LIST / 180, 1);
                api(rig, Method::GET, "/v1/libraries")
            }),
            case("sessions up to the limit of a list", |rig| {
                sessions(rig, MAX_LIST / 290);
                api(rig, Method::GET, "/v1/me/sessions")
            }),
            case("users up to the limit of a list", |rig| {
                users(rig, MAX_LIST / 420);
                api(rig, Method::GET, "/v1/admin/users")
            }),
            case("members up to the limit of a list", |rig| {
                members(rig, MAX_LIST / 370);
                api(rig, Method::GET, &format!("/v1/groups/{GROUP}/members"))
            }),
            case("groups up to the limit, for an administrator", |rig| {
                groups(rig, MAX_LIST / 600, 100);
                api(rig, Method::GET, "/v1/admin/groups")
            }),
            case("keys up to the limit, for an administrator", |rig| {
                keys(rig, MAX_LIST / 500);
                let owner = rig.server.owner();
                api(rig, Method::GET, &format!("/v1/admin/users/{owner}/keys"))
            }),
            Case {
                status: StatusCode::NO_CONTENT,
                ..case("a group that many keys name", |rig| {
                    keys(rig, MAX_LIST / 50);
                    rig.server.sql(&format!(
                        "insert into api_key_libraries (api_key_id, library_id, write, files) \
                         select id, '{GROUP_LIBRARY}', true, true from api_keys \
                         where length(name) = 255"
                    ));
                    delete_group(rig, "/v1/groups")
                })
            },
            Case {
                status: StatusCode::INSUFFICIENT_STORAGE,
                ..case("libraries far above the limit of a list", |rig| {
                    groups(rig, MAX_LIST / 50, 1);
                    api(rig, Method::GET, "/v1/libraries")
                })
            },
            Case {
                status: StatusCode::INSUFFICIENT_STORAGE,
                ..case("groups far above the limit of a list", |rig| {
                    groups(rig, 3 * MAX_GROUPS, 1);
                    api(rig, Method::GET, "/v1/groups")
                })
            },
            Case {
                status: StatusCode::INSUFFICIENT_STORAGE,
                ..case("keys far above the limit of a list", |rig| {
                    keys(rig, MAX_LIST / 50);
                    api(rig, Method::GET, "/v1/me/keys")
                })
            },
            Case {
                status: StatusCode::INSUFFICIENT_STORAGE,
                ..case("members far above the limit of a list", |rig| {
                    members(rig, MAX_LIST / 50);
                    api(rig, Method::GET, &format!("/v1/groups/{GROUP}/members"))
                })
            },
            Case {
                status: StatusCode::INSUFFICIENT_STORAGE,
                ..case("a group with more files than a deletion takes", |rig| {
                    files(rig, 3 * MAX_FILES_DELETED);
                    delete_group(rig, "/v1/groups")
                })
            },
            Case {
                status: StatusCode::NO_CONTENT,
                ..case("a group with as many files as a deletion takes", |rig| {
                    files(rig, MAX_FILES_DELETED);
                    delete_group(rig, "/v1/groups")
                })
            },
            Case {
                status: StatusCode::NO_CONTENT,
                ..case("the same group, for an administrator", |rig| {
                    files(rig, MAX_FILES_DELETED);
                    delete_group(rig, "/v1/admin/groups")
                })
            },
        ],
        Work::Password => vec![
            case("a login", |rig| login(rig, OWNER_USERNAME)),
            Case {
                status: StatusCode::SEE_OTHER,
                ..case("a login on the page", |rig| {
                    rig.server
                        .api()
                        .request(Method::POST, "/v1/auth/authorize")
                        .form(&[
                            ("response_type", "code"),
                            ("redirect_uri", &format!("{UI}/callback")),
                            ("code_challenge", CHALLENGE),
                            ("code_challenge_method", "S256"),
                            ("state", &"s".repeat(MAX_FORM - KIB)),
                            ("username", OWNER_USERNAME),
                            ("password", PASSWORD),
                        ])
                })
            },
            Case {
                status: StatusCode::NO_CONTENT,
                ..case("an invitation", |rig| {
                    invite(rig, "invited");
                    invitation(rig)
                })
            },
            Case {
                status: StatusCode::NO_CONTENT,
                ..case("a new password", |rig| {
                    api(rig, Method::POST, "/v1/me/password").raw(format!(
                        r#"{{"currentPassword":"{PASSWORD}","newPassword":"{PASSWORD} again"}}"#
                    ))
                })
            },
        ],
        Work::Commands => vec![
            case("notes in plain letters", |rig| {
                rig.commands(&notes(MAX_BATCH, "a"))
            }),
            case("notes in control characters", |rig| {
                rig.commands(&notes(MAX_BATCH, CONTROL))
            }),
            case("notes and every name", |rig| {
                rig.commands(&filled(credits(4), Vec::new()))
            }),
            case("notes and every row that a request may read", |rig| {
                rig.commands(&filled(wide(rig), Vec::new()))
            }),
            case("notes and a purge of the most records", |rig| {
                rig.commands(&filled(family(rig), Vec::new()))
            }),
            case(
                "a large edit beside every row that a request may read",
                |rig| {
                    rig.cells(&texts(60_000, 1, "\\u0002"));
                    let edit = rewritten(60_000, &CONTROL.repeat(LARGEST_EDIT));
                    rig.commands(&filled(wide(rig), vec![edit]))
                },
            ),
            case(
                "large edits with a stale base and texts of the same length",
                |rig| {
                    let rest = MAX_BATCH - CONTROL.len() * LARGEST_EDIT;
                    let plain = (rest / LARGEST_EDIT).saturating_sub(1);
                    rig.cells(&texts(1, 1, "\\u0002"));
                    rig.cells(&texts(2, plain, "b"));
                    let mut commands = vec![rewritten(1, &CONTROL.repeat(LARGEST_EDIT))];
                    commands
                        .extend((2..2 + plain).map(|n| rewritten(n, &"a".repeat(LARGEST_EDIT))));
                    rig.commands(&filled(commands, Vec::new()))
                },
            ),
            case("notes and a file that was uploaded many times", |rig| {
                rig.cells(&live(2, 1));
                finished_uploads(rig, 400_000);
                let file = format!(
                    r#"{{"id":"{}","type":"attachment.set_file","attachment":"{}","sha256":"{DIGEST}","size":1,"filename":"{}","content_type":"{}","base":null}}"#,
                    id(),
                    record(1),
                    "f".repeat(MAX_NAME),
                    "c".repeat(MAX_CONTENT_TYPE)
                );
                rig.commands(&filled(vec![file], Vec::new()))
            }),
            Case {
                status: StatusCode::PAYLOAD_TOO_LARGE,
                ..case("a purge of more cells than a request may read", |rig| {
                    rig.cells(&live(0, 1));
                    long_tags(rig, 1, 3 * MAX_CELLS_READ);
                    rig.commands(&filled(vec![purge(1)], Vec::new()))
                })
            },
            Case {
                status: StatusCode::PAYLOAD_TOO_LARGE,
                ..case("a move below more records than a request may read", |rig| {
                    let depth = 3 * MAX_CELLS_READ;
                    rig.cells(&chain(depth));
                    rig.commands(&filled(vec![moved(depth - 1, depth)], Vec::new()))
                })
            },
            case("an id as long as the body", |rig| {
                rig.commands(&[format!(
                    r#"{{"id":"{}","type":"record.trash","record":"","trashed":true,"base":null}}"#,
                    "a".repeat(MAX_BATCH - KIB)
                )])
            }),
            case("a hundred moves below a chain of collections", |rig| {
                let depth = MAX_CELLS_READ - 1;
                rig.cells(&chain(depth));
                let commands: Vec<String> = (0..MAX_COMMANDS)
                    .map(|n| moved(depth - 1 - n, depth))
                    .collect();
                rig.commands(&commands)
            }),
            case("notes in a body of stored gzip", |rig| {
                let sent = gzip(rig.batch(&notes(MAX_BATCH - 8 * KIB, "a")).as_bytes());
                rig.desk
                    .request(Method::POST, "commands")
                    .header("Content-Encoding", "gzip")
                    .bytes(sent)
            }),
            case(
                "edits with a stale base and texts of the same length",
                |rig| {
                    let edits = MAX_BATCH / LARGEST_EDIT - 1;
                    rig.cells(&texts(1, edits, "b"));
                    let commands: Vec<String> = (1..=edits)
                        .map(|n| rewritten(n, &"a".repeat(LARGEST_EDIT)))
                        .collect();
                    rig.commands(&commands)
                },
            ),
            case(
                "a hundred small edits of large notes with a stale base",
                |rig| {
                    rig.cells(&texts(1, MAX_COMMANDS, CONTROL));
                    let commands: Vec<String> =
                        (1..=MAX_COMMANDS).map(|n| rewritten(n, "a")).collect();
                    rig.commands(&commands)
                },
            ),
        ],
        Work::Page => vec![
            case(
                "one creation in control characters after a full page",
                |rig| {
                    rig.cells(&format!(
                        "select g + 1, {RECORD}, 0, 'title', '\"' || repeat('a', {MAX_VALUE}) || '\"' \
                     from generate_series(1, {}) g",
                        PAGE_BYTES / MAX_VALUE - 1
                    ));
                    rig.cells(&format!(
                        "select 1000, '{}'::uuid, 0, 'f' || g, \
                            '\"' || repeat('{CONTROL}', {MAX_VALUE}) || '\"' \
                     from generate_series(1, {}) g",
                        record(1000),
                        MAX_COMMAND_BYTES / MAX_VALUE
                    ));
                    rig.page()
                },
            ),
            case("one creation in control characters", |rig| {
                rig.cells(&format!(
                    "select 1000, '{}'::uuid, 0, 'f' || g, \
                            '\"' || repeat('{CONTROL}', {MAX_VALUE}) || '\"' \
                     from generate_series(1, {}) g",
                    record(1000),
                    MAX_COMMAND_BYTES / MAX_VALUE
                ));
                rig.page()
            }),
            case(
                "one creation with a list of creators after a full page",
                |rig| {
                    rig.cells(&full_page_and_a_creation());
                    rig.page()
                },
            ),
            case("lists of creators at their limit in every row", |rig| {
                rig.cells(&format!(
                    "select g + 1, {RECORD}, 0, 'creators', '\"' || repeat('{CONTROL}', {MAX_CREATORS_BYTES}) || '\"' \
                     from generate_series(1, 512) g"
                ));
                rig.page()
            }),
            case("long names of tags in every row", |rig| {
                long_tags(rig, 1, 200);
                rig.cells(&format!(
                    "select g + 1, {RECORD}, 0, 'tag:' || lpad(g::text, {MAX_NAME}, '\"'), 'true' \
                     from generate_series(2, 20000) g"
                ));
                rig.page()
            }),
        ],
        Work::Note => vec![case("a note in control characters", |rig| {
            rig.cells(&texts(1, 1, CONTROL));
            rig.desk
                .request(Method::GET, &format!("notes/{}/text", record(1)))
        })],
        Work::Text => vec![Case {
            status: StatusCode::NO_CONTENT,
            ..case("a text in a body of stored gzip", |rig| {
                rig.cells(&live(2, 1));
                rig.server.sql(&format!(
                    "insert into files (size, library_id, attachment_id, sha256, content_type) \
                     values (1, '{}', '{}', '{DIGEST}', 'application/pdf')",
                    rig.desk.library,
                    record(1)
                ));
                let words = "word ".repeat((MAX_FILE_TEXT - KIB) / 5);
                rig.desk
                    .request(
                        Method::PUT,
                        &format!("files/{}/text?sha256={DIGEST}", record(1)),
                    )
                    .header("Content-Encoding", "gzip")
                    .bytes(gzip(words.as_bytes()))
            })
        }],
        Work::Search => vec![case("a thousand results", |rig| {
            rig.cells(&live(2, MAX_RESULTS));
            rig.server.sql(&format!(
                "insert into files (size, library_id, attachment_id, sha256, content_type) \
                 select 1, '{library}', {RECORD}, '{DIGEST}', 'application/pdf' \
                 from generate_series(1, {MAX_RESULTS} + 1) g; \
                 insert into file_text (library_id, attachment_id, sha256, words) \
                 select '{library}', {RECORD}, '{DIGEST}', to_tsvector('simple', 'word') \
                 from generate_series(1, {MAX_RESULTS} + 1) g",
                library = rig.desk.library
            ));
            rig.desk.request(
                Method::GET,
                &format!("search?q={}", "word+".repeat(MAX_QUERY / 5)),
            )
        })],
        Work::Export => {
            let whole = || "a".repeat(EXPORT_ANSWER);
            vec![
                Case {
                    translated: whole,
                    ..case("records full of short tags", |rig| {
                        rig.cells(&live(0, EXPORT_RECORDS));
                        rig.cells(&format!(
                            "select g, {RECORD}, 0, 'tag:' || t, 'true' \
                             from generate_series(1, {EXPORT_RECORDS}) g, \
                                  generate_series(1, {}) t",
                            EXPORT_CELLS / EXPORT_RECORDS - 1
                        ));
                        export(rig, 1..EXPORT_RECORDS + 1)
                    })
                },
                Case {
                    translated: whole,
                    ..case("records full of long tags", |rig| {
                        rig.cells(&live(0, EXPORT_RECORDS));
                        export_tags(rig, EXPORT_VALUES / (MAX_NAME + 64) / EXPORT_RECORDS);
                        export(rig, 1..EXPORT_RECORDS + 1)
                    })
                },
                Case {
                    translated: whole,
                    status: StatusCode::PAYLOAD_TOO_LARGE,
                    ..case("records with more long tags than an export takes", |rig| {
                        rig.cells(&live(0, EXPORT_RECORDS));
                        export_tags(rig, 3 * EXPORT_VALUES / MAX_NAME / EXPORT_RECORDS);
                        export(rig, 1..EXPORT_RECORDS + 1)
                    })
                },
                Case {
                    translated: whole,
                    ..case("every cell and every byte that an export takes", |rig| {
                        let each = EXPORT_CELLS / EXPORT_RECORDS;
                        let name = EXPORT_VALUES / EXPORT_CELLS - "tag:true".len() - 1;
                        rig.cells(&live(0, EXPORT_RECORDS));
                        rig.cells(&format!(
                            "select g, {RECORD}, 0, 'tag:' || lpad(t::text, {name}, '\"'), 'true' \
                             from generate_series(1, {EXPORT_RECORDS}) g, \
                                  generate_series(1, {each} - 1) t"
                        ));
                        export(rig, 1..EXPORT_RECORDS + 1)
                    })
                },
                Case {
                    translated: whole,
                    status: StatusCode::PAYLOAD_TOO_LARGE,
                    ..case("records with more cells than an export takes", |rig| {
                        let each = EXPORT_VALUES / "tag:000true".len() / EXPORT_RECORDS - 10;
                        rig.cells(&live(0, EXPORT_RECORDS));
                        rig.cells(&format!(
                            "select g, {RECORD}, 0, 'tag:' || t, 'true' \
                             from generate_series(1, {EXPORT_RECORDS}) g, \
                                  generate_series(1, {each}) t"
                        ));
                        export(rig, 1..EXPORT_RECORDS + 1)
                    })
                },
                Case {
                    translated: whole,
                    ..case("records full of creators", |rig| {
                        let (records, rows) = credited_items(1);
                        rig.cells(&rows);
                        export(rig, 1..records + 1)
                    })
                },
                Case {
                    translated: whole,
                    ..case("records full of control characters", |rig| {
                        let records = EXPORT_VALUES / (CONTROL.len() * MAX_VALUE);
                        rig.cells(&live(0, records));
                        rig.cells(&format!(
                            "select g, {RECORD}, 0, 'title', \
                                    '\"' || repeat('{CONTROL}', {MAX_VALUE} - 100) || '\"' \
                             from generate_series(1, {records}) g"
                        ));
                        export(rig, 1..records + 1)
                    })
                },
            ]
        }
        Work::Lookup => full_answers(
            lookup,
            [
                || full_of(BARE, LOOKUP_ANSWER, 1),
                || full_of(TAGGED, LOOKUP_ANSWER, 2),
                || full_of(TITLED, LOOKUP_ANSWER, 2),
                || full_of_notes(LOOKUP_ANSWER),
                || full_of_creators(LOOKUP_ANSWER),
            ],
        ),
        Work::Convert => {
            let mut cases = full_answers(
                convert,
                [
                    || full_of(BARE, CONVERT_ANSWER, 1),
                    || full_of(TAGGED, CONVERT_ANSWER, 2),
                    || full_of(TITLED, CONVERT_ANSWER, 2),
                    || full_of_notes(CONVERT_ANSWER),
                    || full_of_creators(CONVERT_ANSWER),
                ],
            );
            cases.push(Case {
                translated: || {
                    let note = format!(
                        r#"{{"itemType":"note","parentItem":"K","note":"{}"}}"#,
                        "a".repeat(MAX_NOTE)
                    );
                    let notes = CONVERT_ANSWER / MAX_NOTE - 1;
                    format!(r#"[{PARENT},{}]"#, vec![note; notes].join(","))
                },
                ..case("an answer full of long notes", convert)
            });
            cases.extend([
                Case {
                    translated: || beside_long_notes(&full_of(BARE, CONVERT_ANSWER, 1)),
                    ..case("bare items beside long notes", convert)
                },
                Case {
                    translated: || beside_long_notes(&full_of(TAGGED, CONVERT_ANSWER, 2)),
                    ..case("items with a tag beside long notes", convert)
                },
                Case {
                    translated: || beside_long_notes(&full_of(TITLED, CONVERT_ANSWER, 2)),
                    ..case("items with a title beside long notes", convert)
                },
                Case {
                    translated: || beside_long_notes(&full_of_creators(CONVERT_ANSWER)),
                    ..case("creators beside long notes", convert)
                },
            ]);
            cases
        }
    }
}

const BARE: &str = r#"{"itemType":"book"}"#;
const TAGGED: &str = r#"{"itemType":"book","tags":[{"tag":"a"}]}"#;
const TITLED: &str = r#"{"itemType":"book","title":"a"}"#;
const PARENT: &str = r#"{"itemType":"book","key":"K"}"#;

fn full_of(item: &str, most: usize, entries: usize) -> String {
    format!(
        "[{}]",
        list_of(item, most, (ANSWER_ENTRIES - 100) / entries, 64)
    )
}

fn beside_long_notes(items: &str) -> String {
    let mut answer = format!("[{PARENT}");
    let mut left = CONVERT_ANSWER.saturating_sub(items.len() + KIB);
    while left > KIB {
        let text = MAX_NOTE.min(left - KIB);
        answer.push_str(r#",{"itemType":"note","parentItem":"K","note":""#);
        answer.push_str(&"a".repeat(text));
        answer.push_str(r#""}"#);
        left -= text + KIB;
    }
    answer + "," + &items[1..]
}

fn full_of_notes(most: usize) -> String {
    let note = r#"{"itemType":"note","parentItem":"K","note":"a"}"#;
    format!("[{PARENT},{}]", list_of(note, most, ANSWER_ENTRIES - 1, 64))
}

fn full_of_creators(most: usize) -> String {
    let list = list_of(CREDITED, most, MAX_CREATORS, 64);
    let item = format!(r#"{{"itemType":"book","creators":[{list}]}}"#);
    let items = ((ANSWER_ENTRIES - 100) / (MAX_CREATORS + 1)).min((most - 64) / (item.len() + 1));
    format!("[{}]", vec![item; items.max(1)].join(","))
}

fn full_answers(make: fn(&Rig) -> Request, answers: [fn() -> String; 5]) -> Vec<Case> {
    const NAMES: [&str; 5] = [
        "an answer full of bare items",
        "an answer full of items with a tag",
        "an answer full of items with a title",
        "an answer full of short notes",
        "an answer full of creators",
    ];
    NAMES
        .into_iter()
        .zip(answers)
        .map(|(name, translated)| Case {
            translated,
            ..case(name, make)
        })
        .collect()
}
