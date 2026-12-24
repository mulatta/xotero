use std::collections::BTreeMap;

use reqwest::StatusCode;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::ids::ApiToken;
use super::server::Server;
use super::sync::{
    bytes_of, clock, create, id_at, moved, number, pin, purge, set, shared, tag, text, Desk, Held,
};

pub const A: usize = 0;
pub const B: usize = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    New,
    Sent,
    Aside,
    Held,
    Applied,
    Refused,
    Expired,
    Replaced,
}

struct Edit {
    id: String,
    number: Option<i64>,
    command: Value,
    cells: Vec<(String, String)>,
    creates: Option<String>,
    names: Vec<String>,
    state: State,
    version: Option<String>,
}

impl Edit {
    fn base(&self) -> Option<&str> {
        self.command["base"].as_str()
    }

    fn waits(&self) -> bool {
        matches!(self.state, State::New | State::Sent)
    }

    fn open(&self) -> bool {
        self.waits() || matches!(self.state, State::Aside | State::Held)
    }
}

struct Client {
    desk: Desk,
    log: Vec<Edit>,
    cursor: i64,
    copy: BTreeMap<(String, String), (String, Value, i64)>,
}

struct Request {
    from: usize,
    epoch: String,
    commands: Vec<Value>,
}

struct Reply {
    to: usize,
    epoch: String,
    outcomes: Vec<Value>,
}

struct Text {
    to: usize,
    epoch: String,
    note: String,
    version: String,
    text: Value,
}

pub fn save(server: &Server<'_>) {
    server.sql(
        "drop table if exists saved_cells, saved_outcomes, saved_library; \
         create table saved_cells as select * from cells; \
         create table saved_outcomes as select * from outcomes; \
         create table saved_library as select id, head, time_ms from library",
    );
}

pub fn restore(server: &Server<'_>) {
    server.sql(
        "delete from cells; insert into cells select * from saved_cells; \
         delete from outcomes; insert into outcomes select * from saved_outcomes; \
         update library l set head = s.head, time_ms = s.time_ms \
         from saved_library s where s.id = l.id; \
         update instance set epoch = gen_random_uuid()",
    );
}

pub struct Play {
    pub server: Server<'static>,
    clients: Vec<Client>,
    requests: Vec<Request>,
    replies: Vec<Reply>,
    texts: Vec<Text>,
    now: Option<i64>,
    stamp: Option<i64>,
}

impl Play {
    pub async fn new() -> Self {
        let shared = shared().await;
        let client = |desk: Desk| Client {
            desk,
            log: Vec::new(),
            cursor: 0,
            copy: BTreeMap::new(),
        };
        Self {
            server: shared.server,
            clients: vec![client(shared.alice), client(shared.bob)],
            requests: Vec::new(),
            replies: Vec::new(),
            texts: Vec::new(),
            now: None,
            stamp: None,
        }
    }

    pub async fn born(
        &mut self,
        kind: &str,
        parent: Option<&str>,
        values: Value,
    ) -> (String, String) {
        let (record, made) = (self.fresh(), self.fresh());
        let outcome = self.clients[A]
            .desk
            .one(create(&made, kind, &record, parent, values))
            .await;
        assert_eq!(outcome["result"], json!("applied"), "{outcome}");
        self.pull(A).await;
        self.pull(B).await;
        (record, made)
    }

    pub fn at(&mut self, time: i64) {
        pin(&self.server, &self.clients[A].desk.library, time);
        self.now = Some(time);
    }

    pub fn time(&self) -> i64 {
        self.now.unwrap_or_else(clock)
    }

    pub fn made(&mut self, stamp: i64) -> &mut Self {
        self.stamp = Some(stamp);
        self
    }

    fn fresh(&mut self) -> String {
        let made = self.stamp.take().unwrap_or_else(|| self.time());
        id_at(made)
    }

    fn issue(
        &mut self,
        who: usize,
        id: String,
        command: Value,
        cells: &[(&str, &str)],
        creates: Option<&str>,
        names: &[&str],
    ) -> String {
        self.clients[who].log.push(Edit {
            id: id.clone(),
            command,
            cells: cells
                .iter()
                .map(|(record, field)| ((*record).to_owned(), (*field).to_owned()))
                .collect(),
            creates: creates.map(str::to_owned),
            names: names.iter().map(|name| (*name).to_owned()).collect(),
            state: State::New,
            version: None,
            number: None,
        });
        id
    }

    pub fn edit(
        &mut self,
        who: usize,
        item: &str,
        field: &str,
        base: Option<&str>,
        value: &str,
    ) -> String {
        let id = self.fresh();
        let command = set(&id, item, field, value, base);
        self.issue(who, id, command, &[(item, field)], None, &[item])
    }

    pub fn write(&mut self, who: usize, note: &str, base: Option<&str>, value: &str) -> String {
        let id = self.fresh();
        let command = text(&id, note, value, base);
        self.issue(who, id, command, &[(note, "text")], None, &[note])
    }

    pub fn create(&mut self, who: usize, kind: &str, parent: Option<&str>) -> (String, String) {
        let (record, id) = (self.fresh(), self.fresh());
        let command = create(&id, kind, &record, parent, json!({}));
        let names: Vec<&str> = parent.into_iter().collect();
        let cells = [(record.as_str(), "purged"), (record.as_str(), "parent")];
        let cells = if kind == "item" {
            &cells[..1]
        } else {
            &cells[..]
        };
        self.issue(who, id.clone(), command, cells, Some(&record), &names);
        (record, id)
    }

    pub fn enter(&mut self, who: usize, record: &str, parent: &str, base: Option<&str>) -> String {
        self.move_to(who, record, Some(parent), base)
    }

    pub fn move_to(
        &mut self,
        who: usize,
        record: &str,
        parent: Option<&str>,
        base: Option<&str>,
    ) -> String {
        let id = self.fresh();
        let command = moved(&id, record, parent, base);
        let names: Vec<&str> = [record].into_iter().chain(parent).collect();
        self.issue(who, id, command, &[(record, "parent")], None, &names)
    }

    pub async fn add_tags(&self, who: usize, item: &str, name: &str, hundreds: usize) {
        for request in 0..hundreds {
            let commands: Vec<Value> = (0..100)
                .map(|n| {
                    tag(
                        &id_at(self.time()),
                        item,
                        &format!("{name}{request}-{n}"),
                        true,
                        None,
                    )
                })
                .collect();
            let outcomes = self.clients[who].desk.send(&commands).await;
            assert!(outcomes
                .iter()
                .all(|outcome| outcome["result"] == "applied"));
        }
    }

    pub fn purge(&mut self, who: usize, record: &str) -> String {
        let client = &self.clients[who];
        let mut seen: BTreeMap<(&str, &str), (&str, Option<&Value>)> = client
            .copy
            .iter()
            .map(|((of, field), (version, value, _))| {
                (
                    (of.as_str(), field.as_str()),
                    (version.as_str(), Some(value)),
                )
            })
            .collect();
        for edit in &client.log {
            let (Some(number), Some(version)) = (edit.number, &edit.version) else {
                continue;
            };
            for cell in &edit.cells {
                if client.copy.get(cell).is_none_or(|(_, _, at)| *at < number) {
                    let value = edit.command.get(&cell.1);
                    seen.insert((&cell.0, &cell.1), (version, value));
                }
            }
        }
        for edit in client.log.iter().filter(|edit| edit.waits()) {
            for cell in &edit.cells {
                let value = edit.command.get(&cell.1);
                seen.insert((&cell.0, &cell.1), (&edit.id, value));
            }
        }
        let mut family = vec![record];
        let mut at = 0;
        while at < family.len() {
            let inside = json!(family[at]);
            let below = seen
                .iter()
                .filter(|((_, field), (_, value))| *field == "parent" && *value == Some(&inside))
                .map(|((child, _), _)| *child);
            family.extend(below.collect::<Vec<&str>>());
            at += 1;
        }
        family[1..].sort_by_key(|below| bytes_of(below));
        let mut hash = Sha256::new();
        for (at, member) in family.iter().enumerate() {
            if at > 0 {
                hash.update([0]);
                hash.update(bytes_of(member));
            }
            for ((_, field), (version, _)) in seen.iter().filter(|((of, _), _)| of == member) {
                hash.update(field.as_bytes());
                hash.update([0]);
                hash.update(bytes_of(version));
            }
        }
        let digest: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
        let cells: Vec<(String, &str)> = family
            .iter()
            .map(|member| ((*member).to_owned(), "purged"))
            .collect();
        let id = self.fresh();
        let command = purge(&id, record, &digest);
        let cells: Vec<(&str, &str)> = cells
            .iter()
            .map(|(member, field)| (member.as_str(), *field))
            .collect();
        self.issue(who, id, command, &cells, None, &[record])
    }

    pub fn replace(
        &mut self,
        who: usize,
        old: &str,
        item: &str,
        field: &str,
        value: &str,
    ) -> String {
        let base = self.take_back(who, old);
        self.edit(who, item, field, base.as_deref(), value)
    }

    pub fn replace_move(
        &mut self,
        who: usize,
        old: &str,
        record: &str,
        parent: Option<&str>,
    ) -> String {
        let base = self.take_back(who, old);
        self.move_to(who, record, parent, base.as_deref())
    }

    fn take_back(&mut self, who: usize, old: &str) -> Option<String> {
        let replaced = self.clients[who]
            .log
            .iter_mut()
            .find(|edit| edit.id == old && edit.state == State::New)
            .expect("an edit that was never sent");
        replaced.state = State::Replaced;
        replaced.base().map(str::to_owned)
    }

    pub fn send(&mut self, who: usize) {
        let client = &mut self.clients[who];
        let mut commands = Vec::new();
        for edit in client.log.iter_mut().filter(|edit| edit.waits()) {
            edit.state = State::Sent;
            commands.push(edit.command.clone());
        }
        assert!(!commands.is_empty(), "nothing to send");
        self.requests.push(Request {
            from: who,
            epoch: client.desk.epoch.clone(),
            commands,
        });
    }

    pub fn lose_request(&mut self, who: usize) {
        let index = self.requests.iter().position(|request| request.from == who);
        self.requests.remove(index.expect("a request in flight"));
    }

    pub async fn receive(&mut self, who: usize, again: bool, heard: bool) -> Vec<Value> {
        let index = self
            .requests
            .iter()
            .position(|request| request.from == who)
            .expect("a request in flight");
        let desk = self.clients[who].desk.of_epoch(&self.requests[index].epoch);
        let response = desk.post(&self.requests[index].commands).await;
        if !again {
            self.requests.remove(index);
        }
        if response.status == StatusCode::CONFLICT {
            assert_eq!(response.json(), json!({"code": "epoch_changed"}));
            return Vec::new();
        }
        assert_eq!(response.status, StatusCode::OK, "{response:?}");
        let body = response.json();
        let outcomes = body["outcomes"].as_array().expect("outcomes").clone();
        if heard {
            self.replies.push(Reply {
                to: who,
                epoch: body["epoch"].as_str().expect("epoch").to_owned(),
                outcomes: outcomes.clone(),
            });
        }
        outcomes
    }

    pub fn hear(&mut self, who: usize) {
        let index = self.replies.iter().position(|reply| reply.to == who);
        self.hear_at(who, index.expect("an answer in flight"));
    }

    pub fn hear_newest(&mut self, who: usize) {
        let index = self.replies.iter().rposition(|reply| reply.to == who);
        self.hear_at(who, index.expect("an answer in flight"));
    }

    fn hear_at(&mut self, who: usize, index: usize) {
        let reply = self.replies.remove(index);
        let client = &mut self.clients[who];
        if reply.epoch != client.desk.epoch {
            return;
        }
        for outcome in &reply.outcomes {
            let result = outcome["result"].as_str().expect("result");
            let decided = !matches!(result, "expired" | "early");
            let heard = client.log.iter_mut().find(|edit| {
                edit.id == outcome["id"].as_str().expect("id")
                    && (edit.open() || (edit.state == State::Expired && decided))
            });
            let Some(edit) = heard else { continue };
            match result {
                "applied" => {
                    edit.state = State::Applied;
                    edit.version = outcome["version"].as_str().map(str::to_owned);
                    edit.number = outcome["number"].as_i64();
                }
                "expired" => edit.state = State::Expired,
                "early" => {}
                _ => edit.state = State::Refused,
            }
        }
        self.proved(who);
    }

    fn proved(&mut self, who: usize) {
        let log = &mut self.clients[who].log;
        for _ in 0..2 {
            let wrote: Vec<String> = log
                .iter()
                .filter(|edit| {
                    edit.state == State::Applied && edit.version.as_deref() == Some(&edit.id)
                })
                .filter_map(|edit| edit.base().map(str::to_owned))
                .collect();
            for edit in log.iter_mut() {
                if (edit.open() || edit.state == State::Expired) && wrote.contains(&edit.id) {
                    edit.state = State::Applied;
                    edit.version = Some(edit.id.clone());
                }
            }
        }
    }

    pub async fn pull(&mut self, who: usize) -> Value {
        let client = &mut self.clients[who];
        let page = client.desk.page(client.cursor).await;
        for entry in page["changes"].as_array().expect("changes") {
            let record = entry["record"].as_str().expect("record").to_owned();
            let version = entry["command"].as_str().expect("command").to_owned();
            if entry["cells"]["purged"] == json!(true) {
                client.copy.retain(|(of, _), _| *of != record);
            }
            let at = number(&entry["number"]);
            for (field, value) in entry["cells"].as_object().expect("cells") {
                let held = (version.clone(), value.clone(), at);
                client.copy.insert((record.clone(), field.clone()), held);
            }
            for field in entry["large"].as_array().into_iter().flatten() {
                let own = client.log.iter().find(|edit| edit.id == version);
                let value = own.map_or(json!({"large": true}), |edit| edit.command["text"].clone());
                let field = field.as_str().expect("the name of a cell").to_owned();
                client
                    .copy
                    .insert((record.clone(), field), (version.clone(), value, at));
            }
        }
        client.cursor = number(&page["through"]);
        for edit in client.log.iter_mut() {
            let delivered = edit
                .cells
                .iter()
                .any(|cell| client.copy.get(cell).is_some_and(|held| held.0 == edit.id));
            if (edit.open() || edit.state == State::Expired) && delivered {
                edit.state = State::Applied;
                edit.version = Some(edit.id.clone());
            }
        }
        self.proved(who);
        page
    }

    pub async fn deliver(&mut self, who: usize) -> Vec<Value> {
        self.send(who);
        let outcomes = self.receive(who, false, true).await;
        self.hear(who);
        outcomes
    }

    pub async fn lose(&mut self, who: usize) -> Vec<Value> {
        self.send(who);
        self.receive(who, false, false).await
    }

    pub fn put_aside(&mut self, who: usize) {
        let log = &mut self.clients[who].log;
        let first = log
            .iter()
            .find(|edit| edit.waits())
            .filter(|edit| edit.state == State::Sent)
            .expect("the oldest command was sent")
            .id
            .clone();
        let mut on = vec![first.clone()];
        let mut unborn: Vec<String> = Vec::new();
        for edit in log.iter_mut().filter(|edit| edit.waits()) {
            let builds = edit
                .base()
                .is_some_and(|base| on.iter().any(|id| id == base))
                || edit.names.iter().any(|name| unborn.contains(name));
            if edit.id == first || builds {
                on.push(edit.id.clone());
                unborn.extend(edit.creates.clone());
                edit.state = if edit.id == first {
                    State::Aside
                } else {
                    State::Held
                };
            }
        }
    }

    pub fn ask_aside(&mut self, who: usize) {
        let client = &self.clients[who];
        let first = client
            .log
            .iter()
            .find(|edit| matches!(edit.state, State::Aside | State::Held))
            .expect("a command put aside");
        self.requests.push(Request {
            from: who,
            epoch: client.desk.epoch.clone(),
            commands: vec![first.command.clone()],
        });
    }

    pub async fn answer_aside(&mut self, who: usize) {
        self.ask_aside(who);
        self.receive(who, false, true).await;
        self.hear(who);
    }

    pub async fn ask_text(&mut self, who: usize, note: &str) {
        let desk = &self.clients[who].desk;
        let read = desk.get(&format!("notes/{note}/text")).await;
        assert_eq!(read.status, StatusCode::OK, "{read:?}");
        let body = read.json();
        self.texts.push(Text {
            to: who,
            epoch: body["epoch"].as_str().expect("epoch").to_owned(),
            note: note.to_owned(),
            version: body["version"].as_str().expect("version").to_owned(),
            text: body["text"].clone(),
        });
    }

    pub fn take_text(&mut self, who: usize) -> bool {
        let index = self.texts.iter().position(|text| text.to == who);
        let text = self.texts.remove(index.expect("a text in flight"));
        let client = &mut self.clients[who];
        let cell = client.copy.get_mut(&(text.note, "text".to_owned()));
        match cell {
            Some((version, value, _))
                if *version == text.version && text.epoch == client.desk.epoch =>
            {
                *value = text.text;
                true
            }
            _ => false,
        }
    }

    pub fn save(&self) {
        save(&self.server);
    }

    pub fn restore(&mut self) {
        restore(&self.server);
    }

    pub async fn restored(
        self,
        restore: impl AsyncFnOnce(Server<'static>) -> Server<'static>,
    ) -> Self {
        Self {
            server: restore(self.server).await,
            ..self
        }
    }

    pub fn desk(&self, who: usize) -> &Desk {
        &self.clients[who].desk
    }

    pub fn sign_in(&mut self, who: usize, token: &ApiToken) {
        let desk = &mut self.clients[who].desk;
        *desk = desk.signed_in(&self.server, token);
    }

    pub async fn reset(&mut self, who: usize) {
        let client = &mut self.clients[who];
        client.desk = client.desk.fresh(&self.server).await;
        client.cursor = 0;
        client.copy.clear();
    }

    pub fn state(&self, who: usize, id: &str) -> State {
        self.edit_of(who, id).state
    }

    pub fn version(&self, who: usize, id: &str) -> Option<String> {
        self.edit_of(who, id).version.clone()
    }

    fn edit_of(&self, who: usize, id: &str) -> &Edit {
        self.clients[who]
            .log
            .iter()
            .find(|edit| edit.id == id)
            .expect("an edit of this client")
    }

    pub fn outbox(&self, who: usize) -> Vec<String> {
        let log = self.clients[who].log.iter();
        log.filter(|edit| edit.waits())
            .map(|edit| edit.id.clone())
            .collect()
    }

    pub fn copy(&self, who: usize, record: &str, field: &str) -> Option<(String, Value)> {
        self.clients[who]
            .copy
            .get(&(record.to_owned(), field.to_owned()))
            .map(|(version, value, _)| (version.clone(), value.clone()))
    }

    pub fn cursor(&self, who: usize) -> i64 {
        self.clients[who].cursor
    }

    pub fn epoch(&self, who: usize) -> String {
        self.clients[who].desk.epoch.clone()
    }

    pub async fn held(&self, record: &str, field: &str) -> Option<Held> {
        let desk = self.clients[A].desk.fresh(&self.server).await;
        desk.cell(record, field).await
    }

    pub async fn head(&self) -> i64 {
        self.clients[A].desk.fresh(&self.server).await.head().await
    }

    pub async fn settled(&self) -> bool {
        let desk = self.clients[A].desk.fresh(&self.server).await;
        let cells = desk.cells().await;
        let head = desk.head().await;
        self.clients.iter().all(|client| {
            client.desk.epoch == desk.epoch
                && client.cursor == head
                && client.log.iter().all(|edit| !edit.open())
                && client.copy.len() == cells.len()
                && cells.iter().all(|(cell, held)| {
                    client
                        .copy
                        .get(cell)
                        .is_some_and(|shown| shown.0 == held.version)
                })
        })
    }
}
