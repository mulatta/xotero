use serde_json::json;

use super::api::Api;
use super::ids::ApiToken;
use super::seed::{self, personal_library, sha256_hex, KeyAuth, BOB, GROUP};
use super::server::{Server, ServerConfig, OWNER_USERNAME};
use super::services::Services;
use super::sessions::password_session;
use super::sync::Desk;
use super::translator::{answer, json as answered, Fake, Reply};

pub const CAROL: &str = "00000000-0000-0000-0000-000000000404";
pub const CAROL_LIBRARY: &str = "00000000-0000-0000-0000-000000000044";

pub struct Scene {
    pub server: Server<'static>,
    pub api: Api,
    pub keys: KeyAuth,
    pub alice: ApiToken,
    pub bob: ApiToken,
    pub carol: ApiToken,
    pub own: String,
    _translators: [Fake; 2],
}

impl Scene {
    pub async fn new() -> Self {
        let services = Services::shared().await;
        let translators = [
            Fake::start(services, |_| answered(&json!([]))),
            Fake::start(services, |asked| {
                if asked.line.contains("/export") {
                    Reply::Whole(answer(
                        "200 OK",
                        "application/x-research-info-systems",
                        b"TY  - JOUR\nER  - \n",
                    ))
                } else {
                    answered(&json!([]))
                }
            }),
        ];
        let mut config = ServerConfig::new();
        config.environment = vec![
            ("XOTERO_TRANSLATION_LOOKUP_SOCKET", translators[0].socket()),
            ("XOTERO_TRANSLATION_FILES_SOCKET", translators[1].socket()),
        ];
        let server = Server::start(services, config)
            .await
            .expect("server starts");
        let keys = seed::key_auth(&server);
        server.sql(&format!(
            "insert into users (id, username, display_name) values ('{CAROL}', 'carol', 'Carol');
             insert into library (id, kind) values ('{CAROL_LIBRARY}', 'personal');
             insert into personal_libraries (user_id, library_id)
             values ('{CAROL}', '{CAROL_LIBRARY}')"
        ));
        let alice = password_session(&server, OWNER_USERNAME).await.access;
        let bob = password_session(&server, "bob").await.access;
        let carol = password_session(&server, "carol").await.access;
        let own = personal_library(&server, server.owner());
        Self {
            api: server.api(),
            server,
            keys,
            alice,
            bob,
            carol,
            own,
            _translators: translators,
        }
    }

    pub fn rules(&self, library_editing: &str, file_editing: &str) {
        self.server.sql(&format!(
            "update groups set library_editing = '{library_editing}', \
             file_editing = '{file_editing}' where id = '{GROUP}'"
        ));
    }

    pub fn bob_is(&self, role: &str) {
        self.server.sql(&format!(
            "update group_memberships set role = '{role}' \
             where group_id = '{GROUP}' and user_id = '{BOB}'"
        ));
    }

    pub fn key(&self, user: &str, name: &str, scopes: &[(&str, bool, bool)]) -> ApiToken {
        let token = ApiToken::new(&format!("{name}Key0123456789"));
        let hash = sha256_hex(token.as_str().as_bytes());
        let mut sql = format!(
            "insert into api_keys (id, user_id, name, token_hash) values \
             (gen_random_uuid(), '{user}', '{name}', decode('{hash}', 'hex'));"
        );
        for (library, write, files) in scopes {
            sql.push_str(&format!(
                "insert into api_key_libraries (api_key_id, library_id, write, files) \
                 select id, '{library}', {write}, {files} from api_keys \
                 where token_hash = decode('{hash}', 'hex');"
            ));
        }
        self.server.sql(&sql);
        token
    }

    pub async fn desk(&self, who: &ApiToken, library: &str) -> Desk {
        Desk::open(&self.server, who, library).await
    }

    pub async fn version(&self) -> String {
        let read = self
            .api
            .get(&format!("/v1/groups/{GROUP}"))
            .bearer(&self.alice)
            .send()
            .await;
        read.single("ETag")
            .expect("the version of the group")
            .to_owned()
    }
}
