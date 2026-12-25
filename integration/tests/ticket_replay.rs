use std::collections::{BTreeMap, BTreeSet};

use serde_json::{json, Value};

use crate::support::play;
use crate::support::server::{Server, ServerConfig};
use crate::support::services::Session;
use crate::support::sync::{
    alone, create, id, id_at, number, pin, refused, wrote, Desk, DAY, PINNED,
};

const VALID: i64 = 90 * DAY;
const KEPT: i64 = 91 * DAY;
const NONE: i64 = -100;

const REACHED: &[&str] = &[
    "forward",
    "back",
    "create",
    "deliver",
    "sweep",
    "restart",
    "save",
    "restore",
    "decided at 89 days",
    "expired at 90 days",
    "decided at -1 days",
    "early at -2 days",
    "repeat at 90 days",
    "repeat 90 days after its decision",
    "sweep 91 days after the decision",
    "expired after a sweep",
    "decided again after a restore",
    "a delivery while the clock is behind",
];

const FAULTS: &[Fault] = &[
    Fault::NoExpiry,
    Fault::NoFutureCheck,
    Fault::ExpireFirst,
    Fault::NoFloor,
    Fault::NoTolerance,
    Fault::ShortKeep,
];

#[derive(Clone, Copy, Debug)]
enum Fault {
    NoExpiry,
    NoFutureCheck,
    ExpireFirst,
    NoFloor,
    NoTolerance,
    ShortKeep,
}

impl Fault {
    fn in_the_database(self, now: i64, time: i64, command: &str, made: i64) -> Option<String> {
        match self {
            Self::ExpireFirst if made + VALID <= time => Some(format!(
                "delete from outcomes where command_id = '{command}'"
            )),
            Self::NoFloor => Some(format!("update library set time_ms = {now}")),
            Self::ShortKeep => Some(format!(
                "delete from outcomes where decided_ms <= {}",
                time - VALID
            )),
            _ => None,
        }
    }

    fn in_the_answer(self, answer: String, time: i64, made: i64) -> String {
        match (self, answer.as_str()) {
            (Self::NoExpiry, "expired") | (Self::NoFutureCheck, "early") => "decided".to_owned(),
            (Self::NoTolerance, "decided") if made > time => "early".to_owned(),
            _ => answer,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
struct View {
    answer: String,
    time: i64,
    outcomes: BTreeMap<String, i64>,
    records: BTreeSet<String>,
}

struct Step {
    kind: String,
    id: String,
    now: i64,
    made: BTreeMap<String, i64>,
    view: View,
}

impl Step {
    fn read(state: &Value) -> Self {
        let state = plain(state);
        let of = |name: &str| &state[format!("ticketsServer::tickets::{name}")];
        let text = |name: &str| state["event"][name].as_str().expect("a text").to_owned();
        let moment = |days: i64| PINNED + days * DAY;
        let moments = |days: &Value| -> BTreeMap<String, i64> {
            days_of(days)
                .filter(|(_, days)| *days != NONE)
                .map(|(id, days)| (id, moment(days)))
                .collect()
        };
        let db = of("db");
        Self {
            kind: text("kind"),
            id: text("id"),
            now: moment(number(of("now"))),
            made: moments(of("stamp")),
            view: View {
                answer: text("answer"),
                time: moment(number(&db["floor"])),
                outcomes: moments(&db["kept"]),
                records: days_of(&db["count"])
                    .filter(|(_, count)| *count > 0)
                    .map(|(id, _)| id)
                    .collect(),
            },
        }
    }

    fn time(&self) -> i64 {
        self.now.max(self.view.time)
    }
}

fn days_of(map: &Value) -> impl Iterator<Item = (String, i64)> + '_ {
    let map = map.as_object().expect("a map");
    map.iter().map(|(id, days)| (id.clone(), number(days)))
}

fn plain(value: &Value) -> Value {
    match value {
        Value::Object(fields) => {
            if let Some(digits) = fields.get("#bigint").and_then(Value::as_str) {
                return json!(digits.parse::<i64>().expect("an integer"));
            }
            if let Some(pairs) = fields.get("#map").and_then(Value::as_array) {
                let pair = |pair: &Value| {
                    let key = pair[0].as_str().expect("a map from texts").to_owned();
                    (key, plain(&pair[1]))
                };
                return pairs.iter().map(pair).collect();
            }
            let plain = |(name, value): (&String, &Value)| (name.clone(), plain(value));
            fields.iter().map(plain).collect()
        }
        other => other.clone(),
    }
}

struct Trace {
    name: String,
    steps: Vec<Step>,
}

fn traces() -> Vec<Trace> {
    let directory =
        std::env::var("XOTERO_TICKET_TRACES").expect("XOTERO_TICKET_TRACES names no traces");
    let mut files: Vec<_> = std::fs::read_dir(&directory)
        .unwrap_or_else(|error| panic!("read {directory}: {error}"))
        .map(|entry| entry.expect("an entry").path())
        .collect();
    files.sort();
    assert!(!files.is_empty(), "{directory} holds no trace");
    files
        .iter()
        .map(|file| {
            let text = std::fs::read(file).expect("a trace");
            let trace: Value = serde_json::from_slice(&text).expect("a trace in ITF");
            let states = trace["states"].as_array().expect("states");
            Trace {
                name: file.file_name().unwrap().to_string_lossy().into_owned(),
                steps: states.iter().map(Step::read).collect(),
            }
        })
        .collect()
}

struct Replay {
    server: Option<Server<'static>>,
    session: Session,
    desk: Desk,
    fault: Option<Fault>,
    commands: BTreeMap<String, Value>,
    answers: BTreeMap<String, Value>,
    head: i64,
    time: i64,
}

impl Replay {
    async fn new() -> Self {
        let (server, desk) = alone().await;
        Self {
            session: server.session(),
            server: Some(server),
            desk,
            fault: None,
            commands: BTreeMap::new(),
            answers: BTreeMap::new(),
            head: 0,
            time: 0,
        }
    }

    fn server(&self) -> &Server<'static> {
        self.server.as_ref().expect("a server")
    }

    async fn play(&mut self, trace: &Trace) -> Result<(), String> {
        for (at, step) in trace.steps.iter().enumerate() {
            let answer = self.act(step).await;
            let server = self.view(answer);
            let mut model = step.view.clone();
            model.outcomes.retain(|id, decided| {
                server.outcomes.contains_key(id) || *decided + KEPT > step.time()
            });
            if model != server {
                let path: Vec<String> = trace.steps[..=at]
                    .iter()
                    .map(|step| {
                        let day = (step.now - PINNED) / DAY;
                        format!("day {day}: {} {}", step.kind, step.id)
                    })
                    .collect();
                return Err(format!(
                    "{} step {at}\nmodel  {model:?}\nserver {server:?}\n{}",
                    trace.name,
                    path.join("\n")
                ));
            }
        }
        Ok(())
    }

    async fn act(&mut self, step: &Step) -> String {
        match step.kind.as_str() {
            "start" => {
                self.commands.clear();
                self.answers.clear();
                self.server().sql(&format!(
                    "delete from cells; delete from outcomes; \
                     update library set head = 0, time_ms = {PINNED}"
                ));
            }
            "forward" | "back" => {}
            "create" => {
                let made = id_at(step.made[&step.id]);
                let command = create(&made, "item", &id(), None, json!({}));
                self.commands.insert(step.id.clone(), command);
            }
            "deliver" => {
                let command = self.commands[&step.id].clone();
                return self.deliver(step, command).await;
            }
            "sweep" => {
                let old = id_at(step.time() - VALID);
                let outcome = self
                    .post(step, create(&old, "item", &id(), None, json!({})))
                    .await;
                assert_eq!(outcome, refused(&old, "expired"));
            }
            "restart" => {
                let server = self.server.take().expect("a server");
                let server = server
                    .restart(ServerConfig::new())
                    .await
                    .expect("server restarts");
                self.desk = self.desk.on(&server);
                self.server = Some(server);
            }
            "save" => play::save(self.server()),
            "restore" => {
                play::restore(self.server());
                self.desk = self.desk.fresh(self.server()).await;
            }
            other => panic!("the replayer has no step for {other}"),
        }
        String::new()
    }

    async fn post(&self, step: &Step, command: Value) -> Value {
        if step.now > self.time {
            pin(self.server(), &self.desk.library, step.now);
        }
        self.desk.one(command).await
    }

    async fn deliver(&mut self, step: &Step, command: Value) -> String {
        let (made, id) = (step.made[&step.id], command["id"].as_str().expect("an id"));
        let time = step.now.max(self.time);
        let planted = self
            .fault
            .and_then(|fault| fault.in_the_database(step.now, time, id, made));
        if let Some(sql) = planted {
            self.server().sql(&sql);
        }
        let outcome = self.post(step, command.clone()).await;
        let answer = if outcome == wrote(id, self.head + 1) {
            self.answers.insert(step.id.clone(), outcome);
            "decided".to_owned()
        } else if self.answers.get(&step.id) == Some(&outcome) {
            "repeat".to_owned()
        } else {
            ["early", "expired"]
                .into_iter()
                .find(|result| outcome == refused(id, result))
                .map_or_else(|| outcome.to_string(), str::to_owned)
        };
        match self.fault {
            Some(fault) => fault.in_the_answer(answer, time, made),
            None => answer,
        }
    }

    fn view(&mut self, answer: String) -> View {
        let line = self.session.query(&format!(
            "select json_build_object('head', head, 'time', time_ms, \
             'outcomes', (select coalesce(json_object_agg(command_id, decided_ms), '{{}}') \
                          from outcomes where library_id = l.id), \
             'records', (select coalesce(json_object_agg(command_id, number), '{{}}') \
                         from cells where library_id = l.id)) \
             from library l where id = '{}';",
            self.desk.library
        ));
        let row: Value = serde_json::from_str(&line).expect("a row in JSON");
        self.head = number(&row["head"]);
        self.time = number(&row["time"]);
        let named = |(command, value): (String, i64)| {
            let known = self.commands.iter().find(|(_, of)| of["id"] == command);
            (known.map_or(command, |(id, _)| id.clone()), value)
        };
        View {
            answer,
            time: self.time,
            outcomes: days_of(&row["outcomes"]).map(named).collect(),
            records: days_of(&row["records"]).map(|row| named(row).0).collect(),
        }
    }
}

fn reached(trace: &Trace) -> BTreeSet<String> {
    let mut reached = BTreeSet::new();
    let mut swept = BTreeSet::new();
    let mut decided = BTreeSet::new();
    for (before, step) in trace.steps.iter().zip(&trace.steps[1..]) {
        reached.insert(step.kind.clone());
        let since = |from: i64| (step.time() - from) / DAY;
        let held = before.view.outcomes.get(&step.id);
        match step.kind.as_str() {
            "sweep" => {
                reached.insert(format!(
                    "sweep {} days after the decision",
                    since(held.copied().unwrap())
                ));
                swept.insert(&step.id);
            }
            "deliver" => {
                let answer = &step.view.answer;
                reached.insert(format!("{answer} at {} days", since(step.made[&step.id])));
                if step.now < before.view.time {
                    reached.insert("a delivery while the clock is behind".to_owned());
                }
                match answer.as_str() {
                    "repeat" => {
                        let held = since(held.copied().unwrap());
                        reached.insert(format!("repeat {held} days after its decision"));
                    }
                    "expired" if swept.contains(&step.id) => {
                        reached.insert("expired after a sweep".to_owned());
                    }
                    "decided" if !decided.insert(&step.id) => {
                        reached.insert("decided again after a restore".to_owned());
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
    reached
}

#[test]
#[ignore = "XOTERO_TICKET_TRACES names no traces, the integration check samples them"]
fn the_sample_reaches_each_action_each_answer_and_each_limit() {
    let reached: BTreeSet<String> = traces().iter().flat_map(reached).collect();
    let missing: Vec<&&str> = REACHED
        .iter()
        .filter(|of| !reached.contains(**of))
        .collect();
    assert!(missing.is_empty(), "no sampled trace has {missing:?}");
}

#[tokio::test]
#[ignore = "XOTERO_TICKET_TRACES names no traces, the integration check samples them"]
async fn the_server_does_what_the_model_does_in_each_sampled_trace() {
    let mut replay = Replay::new().await;
    for trace in traces() {
        if let Err(disagreement) = replay.play(&trace).await {
            panic!("the model and the server disagree in {disagreement}");
        }
    }
}

#[tokio::test]
#[ignore = "XOTERO_TICKET_TRACES names no traces, the integration check samples them"]
async fn each_planted_fault_is_a_disagreement() {
    let traces = traces();
    let mut replay = Replay::new().await;
    for fault in FAULTS {
        replay.fault = Some(*fault);
        let mut caught = None;
        for trace in &traces {
            if let Err(disagreement) = replay.play(trace).await {
                caught = Some(disagreement);
                break;
            }
        }
        let caught = caught.unwrap_or_else(|| panic!("{fault:?} passes in every sampled trace"));
        eprintln!("{fault:?} is caught in {caught}\n");
    }
}
