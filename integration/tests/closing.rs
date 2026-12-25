use std::cell::Cell;
use std::future::Future;
use std::pin::Pin;
use std::time::Duration;

use reqwest::{Method, StatusCode};
use serde_json::json;

use crate::authorize::{authorized_as, exchanged, listed};
use crate::support::api::{Api, Response};
use crate::support::ids::ApiToken;
use crate::support::locks::{blocked_by, Holder};
use crate::support::seed::personal_library;
use crate::support::server::{Server, OWNER_USERNAME};
use crate::support::sessions::{
    device_cookie, password_session, remembered_login, set_password, with_device, Pair, LOGIN,
    PASSWORD, REFRESH,
};

const USERNAME: &str = "carol";
const LIBRARIES: &str = "/v1/libraries";

#[derive(Clone, Copy, Debug, PartialEq)]
enum Closing {
    Disabling,
    NewPassword,
    CommandSetsPassword,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Making {
    Login,
    LoginOnADevice,
    Exchange,
    Refresh,
    Key,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum First {
    Closing,
    Making,
}

struct Scene<'s> {
    server: Server<'s>,
    api: Api,
    administrator: Pair,
    carol: String,
}

impl Scene<'_> {
    async fn start() -> Self {
        let server = listed().await;
        let administrator = password_session(&server, OWNER_USERNAME).await;
        let carol = server.sql(
            "with l as (insert into library(kind) values ('personal') returning id), \
                  u as (insert into users(username, display_name) \
                        values ('carol', 'Carol') returning id), \
                  p as (insert into personal_libraries(user_id, library_id) \
                        select u.id, l.id from u, l returning user_id) \
             select user_id from p",
        );
        set_password(&server, USERNAME, PASSWORD).await;
        Self {
            api: server.api(),
            server,
            administrator,
            carol,
        }
    }

    async fn disable(&self, disabled: bool) {
        let changed = self
            .api
            .request(Method::PATCH, &format!("/v1/admin/users/{}", self.carol))
            .bearer(&self.administrator.access)
            .json(&json!({"disabled": disabled}))
            .send()
            .await;
        assert_eq!(changed.status, StatusCode::NO_CONTENT, "{changed:?}");
    }

    async fn close(&self, closing: Closing, page: &Pair) {
        match closing {
            Closing::Disabling => self.disable(true).await,
            Closing::NewPassword => {
                let changed = self
                    .api
                    .post("/v1/me/password")
                    .bearer(&page.access)
                    .json(&json!({"currentPassword": PASSWORD, "newPassword": PASSWORD}))
                    .send()
                    .await;
                assert_eq!(changed.status, StatusCode::NO_CONTENT, "{changed:?}");
            }
            Closing::CommandSetsPassword => set_password(&self.server, USERNAME, PASSWORD).await,
        }
    }
}

async fn overlapped<A, B>(
    server: &Server<'_>,
    holder: Holder,
    first: impl Future<Output = A>,
    second: impl Future<Output = B>,
) -> (A, B) {
    let finished = Cell::new(false);
    let then = async {
        let behind = blocked_by(server, holder.pid, &[]).await;
        let second = async {
            let answer = second.await;
            finished.set(true);
            answer
        };
        let release = async {
            while !finished.get()
                && server.sql(&format!(
                    "select count(*) from pg_stat_activity where pid <> {behind} \
                     and pg_blocking_pids(pid) && array[{behind}, {}]",
                    holder.pid
                )) == "0"
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            holder.rollback();
        };
        tokio::join!(second, release).0
    };
    tokio::join!(first, then)
}

async fn used(api: &Api, made: &Response) -> Vec<Response> {
    let body = made.json();
    let field = |name: &str| body[name].as_str();
    let mut answers = Vec::new();
    if let Some(token) = field("accessToken").or(field("token")) {
        let token = ApiToken::new(token);
        answers.push(api.get(LIBRARIES).bearer(&token).send().await);
    }
    if let Some(token) = field("refreshToken") {
        let renewal = api.post(REFRESH).json(&json!({"refreshToken": token}));
        answers.push(renewal.send().await);
    }
    answers
}

async fn overlap(scene: &Scene<'_>, closing: Closing, making: Making, first: First) -> bool {
    let Scene { server, api, .. } = scene;
    let what = format!("{making:?} and {closing:?}, first {first:?}");
    let anchor = remembered_login(api, USERNAME).await;
    let page = remembered_login(api, USERNAME).await;
    let sign_in = || {
        api.post(LOGIN)
            .json(&json!({"username": USERNAME, "password": PASSWORD, "remember": true}))
    };
    let make: Pin<Box<dyn Future<Output = Response>>> = match making {
        Making::Login => Box::pin(sign_in().send()),
        Making::LoginOnADevice => {
            let device = device_cookie(&sign_in().send().await);
            Box::pin(with_device(sign_in(), &device).send())
        }
        Making::Exchange => {
            let code = authorized_as(api, USERNAME, true).await;
            Box::pin(async move { exchanged(api, &code).await })
        }
        Making::Refresh => {
            let device = remembered_login(api, USERNAME).await;
            let request = api
                .post(REFRESH)
                .json(&json!({"refreshToken": device.refresh}));
            Box::pin(request.send())
        }
        Making::Key => {
            let library = personal_library(server, &scene.carol);
            let request = api
                .post("/v1/me/keys")
                .bearer(&page.access)
                .json(&json!({"name": "script",
                    "libraries": [{"library": library, "write": true, "files": true}]}));
            Box::pin(request.send())
        }
    };
    let close = scene.close(closing, &page);
    let made = match first {
        First::Closing => {
            let holder = Holder::begin(
                server,
                &format!(
                    "select id from sessions where access_hash = sha256('{}'::bytea) for update",
                    anchor.access.as_str()
                ),
            );
            overlapped(server, holder, close, make).await.1
        }
        First::Making => {
            let holder = Holder::begin(
                server,
                match making {
                    Making::Key => "lock table api_key_libraries in share mode",
                    _ => "lock table refresh_tokens in share mode",
                },
            );
            let made = overlapped(server, holder, make, close).await.0;
            assert!(made.status.is_success(), "{what}: {made:?}");
            made
        }
    };
    if closing == Closing::Disabling {
        scene.disable(false).await;
    }
    let answers = used(api, &made).await;
    let refused = |answer: &Response| answer.status == StatusCode::UNAUTHORIZED;
    if !answers.iter().all(refused) {
        return true;
    }
    if closing == Closing::Disabling && making != Making::Key {
        for answer in &answers {
            assert_eq!(answer.json()["code"], "delete_copy", "{what}: {answer:?}");
        }
    }
    false
}

#[tokio::test]
async fn no_session_that_is_made_while_the_account_is_closed_outlives_it() {
    let scene = Scene::start().await;
    let mut alive = Vec::new();
    for closing in [
        Closing::Disabling,
        Closing::NewPassword,
        Closing::CommandSetsPassword,
    ] {
        for making in [
            Making::Login,
            Making::LoginOnADevice,
            Making::Exchange,
            Making::Refresh,
        ] {
            for first in [First::Closing, First::Making] {
                if overlap(&scene, closing, making, first).await {
                    alive.push((closing, making, first));
                }
            }
        }
    }
    assert_eq!(alive, []);
}

#[tokio::test]
async fn no_key_that_is_made_while_the_account_is_disabled_outlives_it() {
    let scene = Scene::start().await;
    for first in [First::Closing, First::Making] {
        assert!(
            !overlap(&scene, Closing::Disabling, Making::Key, first).await,
            "{first:?}"
        );
    }
}

#[tokio::test]
async fn a_code_from_before_a_disabling_is_refused_after_the_enabling() {
    let scene = Scene::start().await;
    let code = authorized_as(&scene.api, USERNAME, true).await;
    let untouched = authorized_as(&scene.api, OWNER_USERNAME, true).await;

    scene.disable(true).await;
    scene.disable(false).await;

    let refused = exchanged(&scene.api, &code).await;
    assert_eq!(refused.status, StatusCode::BAD_REQUEST, "{refused:?}");
    assert_eq!(refused.json()["error"], "invalid_grant");
    let other = exchanged(&scene.api, &untouched).await;
    assert_eq!(other.status, StatusCode::OK, "{other:?}");
}
