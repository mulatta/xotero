use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fmt::Write as _;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use tokio::task::JoinSet;

use crate::support::api::{Api, Response};
use crate::support::ids::{ApiToken, Library};
use crate::support::seed::{self, GROUP};
use crate::support::server::{Server, OWNER};

const SHORT_SEEDS: [u64; 3] = [1, 2, 3];
const KEYS: u8 = 3;
const ALPHABET: &[u8] = b"23456789ABCDEFGHIJKLMNPQRSTUVWXYZ";
const NAMESPACES: usize = 33 * 33 * 33;
const SHRINK_RUNS: usize = 300;

struct Rng(u64);

impl Rng {
    fn below(&mut self, n: usize) -> usize {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ (z >> 31)) % n as u64) as usize
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum Lib {
    Personal,
    Group,
}

impl Lib {
    const ALL: [Lib; 2] = [Lib::Personal, Lib::Group];

    fn path(self, rest: &str) -> String {
        match self {
            Lib::Personal => Library::User(OWNER),
            Lib::Group => Library::Group(GROUP),
        }
        .path(rest)
    }

    fn index(self) -> usize {
        self as usize
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
enum Kind {
    Item,
    Collection,
    Search,
}

impl Kind {
    const ALL: [Kind; 3] = [Kind::Item, Kind::Collection, Kind::Search];

    fn route(self) -> &'static str {
        match self {
            Kind::Item => "items",
            Kind::Collection => "collections",
            Kind::Search => "searches",
        }
    }

    fn selector(self) -> &'static str {
        match self {
            Kind::Item => "itemKey",
            Kind::Collection => "collectionKey",
            Kind::Search => "searchKey",
        }
    }

    fn letter(self) -> u8 {
        match self {
            Kind::Item => b'I',
            Kind::Collection => b'C',
            Kind::Search => b'S',
        }
    }

    fn field(self) -> &'static str {
        match self {
            Kind::Item => "title",
            Kind::Collection | Kind::Search => "name",
        }
    }

    fn body(self, marker: &str) -> Value {
        match self {
            Kind::Item => json!({
                "itemType": "book",
                "title": marker,
                "tags": [],
                "collections": [],
                "relations": {},
            }),
            Kind::Collection => json!({"name": marker}),
            Kind::Search => json!({
                "name": marker,
                "conditions": [{"condition": "title", "operator": "contains", "value": "x"}],
            }),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
struct Slot {
    lib: Lib,
    kind: Kind,
    index: u8,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Cond {
    Current,
    Stale,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Guard {
    Library(Cond),
    PerObject,
    Unconditional,
}

#[derive(Clone, Debug)]
enum Op {
    Read(Lib, Kind),
    Put(Slot, Cond),
    Patch(Slot, Cond),
    Delete(Slot, Cond),
    Batch(Lib, Kind, Vec<u8>, Guard),
    BulkDelete(Lib, Kind, Vec<u8>, Guard),
}

type Schedule = Vec<Vec<Op>>;

fn schedule(seed: u64, tasks: usize, ops: usize) -> Schedule {
    let mut rng = Rng(seed);
    (0..tasks)
        .map(|_| (0..ops).map(|_| op(&mut rng)).collect())
        .collect()
}

fn op(rng: &mut Rng) -> Op {
    let lib = Lib::ALL[rng.below(Lib::ALL.len())];
    let kind = Kind::ALL[rng.below(Kind::ALL.len())];
    let slot = Slot {
        lib,
        kind,
        index: rng.below(usize::from(KEYS)) as u8,
    };
    let cond = if rng.below(4) == 0 {
        Cond::Stale
    } else {
        Cond::Current
    };
    let mut keys: Vec<u8> = (0..KEYS).collect();
    for i in (1..keys.len()).rev() {
        keys.swap(i, rng.below(i + 1));
    }
    keys.truncate(1 + rng.below(usize::from(KEYS)));
    match rng.below(20) {
        0..=2 => Op::Read(lib, kind),
        3..=5 => Op::Put(slot, cond),
        6..=8 => Op::Patch(slot, cond),
        9..=10 => Op::Delete(slot, cond),
        11..=16 => {
            let guard = match rng.below(4) {
                0 => Guard::Library(Cond::Stale),
                1 => Guard::Library(Cond::Current),
                _ => Guard::PerObject,
            };
            Op::Batch(lib, kind, keys, guard)
        }
        _ => {
            let guard = match rng.below(3) {
                0 => Guard::Library(Cond::Stale),
                1 => Guard::Library(Cond::Current),
                _ => Guard::Unconditional,
            };
            Op::BulkDelete(lib, kind, keys, guard)
        }
    }
}

#[derive(Clone, Copy)]
struct Namespace(usize);

impl Namespace {
    fn key(self, kind: Kind, index: u8) -> String {
        let digit = |n: usize| ALPHABET[n % ALPHABET.len()];
        let n = self.0;
        String::from_utf8(vec![
            b'W',
            digit(n / (33 * 33)),
            digit(n / 33),
            digit(n),
            kind.letter(),
            ALPHABET[usize::from(index)],
            b'2',
            b'2',
        ])
        .expect("ASCII key")
    }

    fn slot_key(self, slot: Slot) -> String {
        self.key(slot.kind, slot.index)
    }
}

struct Shared {
    api: Api,
    token: ApiToken,
    ns: Namespace,
    floors: [AtomicI64; 2],
}

impl Shared {
    async fn send(
        &self,
        method: Method,
        path: &str,
        version: Option<i64>,
        body: Option<&Value>,
    ) -> Response {
        let mut request = self.api.request(method, path).key(&self.token);
        if let Some(version) = version {
            request = request.header("If-Unmodified-Since-Version", &version.to_string());
        }
        if let Some(body) = body {
            request = request.json(body);
        }
        request.send().await
    }

    fn floor(&self, lib: Lib) -> i64 {
        self.floors[lib.index()].load(Ordering::SeqCst)
    }

    fn raise(&self, lib: Lib, version: i64) {
        self.floors[lib.index()].fetch_max(version, Ordering::SeqCst);
    }
}

struct Observed {
    objects: HashMap<Slot, Option<i64>>,
    seen: HashMap<Slot, i64>,
    start: [i64; 2],
    library: [i64; 2],
}

impl Observed {
    fn current(&self, slot: Slot) -> i64 {
        self.objects.get(&slot).copied().flatten().unwrap_or(0)
    }

    fn expected(&self, slot: Slot, cond: Cond) -> i64 {
        match (cond, self.seen.get(&slot)) {
            (Cond::Current, _) => self.current(slot),
            (Cond::Stale, Some(&seen)) => seen - 1,
            (Cond::Stale, None) => self.start[slot.lib.index()],
        }
    }

    fn live(&mut self, slot: Slot, version: i64) {
        self.objects.insert(slot, Some(version));
        let seen = self.seen.entry(slot).or_insert(version);
        *seen = (*seen).max(version);
    }

    fn gone(&mut self, slot: Slot) {
        self.objects.insert(slot, None);
    }

    fn library(&mut self, lib: Lib, version: i64) {
        let library = &mut self.library[lib.index()];
        *library = (*library).max(version);
    }

    fn library_guard(&self, lib: Lib, guard: Guard) -> Option<(i64, bool)> {
        let library = self.library[lib.index()];
        match guard {
            Guard::Library(Cond::Current) => Some((library, false)),
            Guard::Library(Cond::Stale) => Some((library - 1, true)),
            Guard::PerObject | Guard::Unconditional => None,
        }
    }
}

type At = (usize, usize);

#[derive(Debug)]
enum Effect {
    Write(String),
    Delete,
}

struct Step {
    version: i64,
    slots: Vec<Slot>,
    expected: Option<i64>,
    effect: Effect,
}

struct Unit {
    at: At,
    lib: Lib,
    library_guard: Option<i64>,
    steps: Vec<Step>,
    refused: Vec<(Slot, i64, u64)>,
}

enum Refusal {
    Object {
        slot: Slot,
        expected: i64,
        current: Option<i64>,
    },
    Library {
        lib: Lib,
        expected: i64,
        current: i64,
    },
}

struct Record {
    at: At,
    request: String,
    response: String,
}

#[derive(Default)]
struct Log {
    records: Vec<Record>,
    units: Vec<Unit>,
    refusals: Vec<(At, Refusal)>,
    violations: Vec<String>,
}

impl Log {
    fn merge(&mut self, other: Log) {
        self.records.extend(other.records);
        self.units.extend(other.units);
        self.refusals.extend(other.refusals);
        self.violations.extend(other.violations);
    }

    fn report(&mut self) -> String {
        self.records.sort_by_key(|record| record.at);
        let mut report = String::from("violations:\n");
        for violation in &self.violations {
            let _ = writeln!(report, "  {violation}");
        }
        report.push_str("history:\n");
        for record in &self.records {
            let (task, index) = record.at;
            let _ = writeln!(
                report,
                "  t{task}#{index} {} -> {}",
                record.request, record.response
            );
        }
        report
    }
}

fn describe(response: &Response) -> String {
    let body = String::from_utf8_lossy(&response.body);
    let body: String = body.chars().take(300).collect();
    match response.header("Last-Modified-Version") {
        Some(version) => format!("{} v{version} {body}", response.status),
        None => format!("{} {body}", response.status),
    }
}

fn header_version(response: &Response) -> Option<i64> {
    response.version().ok().map(|version| version.get())
}

fn versions(response: &Response) -> BTreeMap<String, i64> {
    response
        .json()
        .as_object()
        .expect("a version listing is an object")
        .iter()
        .map(|(key, version)| (key.clone(), version.as_i64().expect("integer version")))
        .collect()
}

struct Task {
    shared: Arc<Shared>,
    id: usize,
    observed: Observed,
    log: Log,
}

impl Task {
    async fn run(mut self, ops: Vec<Op>) -> Log {
        for (index, op) in ops.into_iter().enumerate() {
            let (request, response) = match op {
                Op::Read(lib, kind) => self.read(index, lib, kind).await,
                Op::Put(slot, cond) => self.single(index, slot, cond, Method::PUT).await,
                Op::Patch(slot, cond) => self.single(index, slot, cond, Method::PATCH).await,
                Op::Delete(slot, cond) => self.single(index, slot, cond, Method::DELETE).await,
                Op::Batch(lib, kind, keys, guard) => {
                    self.batch(index, lib, kind, &keys, guard).await
                }
                Op::BulkDelete(lib, kind, keys, guard) => {
                    self.bulk_delete(index, lib, kind, &keys, guard).await
                }
            };
            self.log.records.push(Record {
                at: (self.id, index),
                request,
                response: describe(&response),
            });
        }
        self.log
    }

    fn violation(&mut self, index: usize, message: String) {
        self.log
            .violations
            .push(format!("t{}#{index}: {message}", self.id));
    }

    fn marker(&self, index: usize, entry: usize) -> String {
        format!("t{}o{index}e{entry}", self.id)
    }

    fn unexpected(&mut self, index: usize, response: &Response) {
        self.violation(index, format!("unexpected response {}", describe(response)));
    }

    fn accepted_version(&mut self, index: usize, version: i64, floor: i64) {
        if version <= floor {
            self.violation(
                index,
                format!(
                    "accepted write got version {version}, \
                     not above {floor} reported before it was sent"
                ),
            );
        }
    }

    fn library_header(&mut self, index: usize, lib: Lib, response: &Response, floor: i64) -> i64 {
        let Some(version) = header_version(response) else {
            self.violation(index, "response has no Last-Modified-Version".into());
            return floor;
        };
        if version < floor {
            self.violation(
                index,
                format!(
                    "library version went back to {version} \
                     after {floor} was reported before the request"
                ),
            );
        }
        self.shared.raise(lib, version);
        self.observed.library(lib, version);
        version
    }

    async fn read(&mut self, index: usize, lib: Lib, kind: Kind) -> (String, Response) {
        let path = lib.path(&format!("/{}?format=versions", kind.route()));
        let floor = self.shared.floor(lib);
        let response = self.shared.send(Method::GET, &path, None, None).await;
        if response.status != StatusCode::OK {
            self.unexpected(index, &response);
            return (format!("GET {path}"), response);
        }
        let library = self.library_header(index, lib, &response, floor);
        let listed = versions(&response);
        for (key, version) in &listed {
            if *version > library {
                self.violation(
                    index,
                    format!("{key} has version {version} above library version {library}"),
                );
            }
        }
        for index in 0..KEYS {
            let slot = Slot { lib, kind, index };
            match listed.get(&self.shared.ns.slot_key(slot)) {
                Some(&version) => self.observed.live(slot, version),
                None => self.observed.gone(slot),
            }
        }
        (format!("GET {path}"), response)
    }

    async fn single(
        &mut self,
        index: usize,
        slot: Slot,
        cond: Cond,
        method: Method,
    ) -> (String, Response) {
        let expected = self.observed.expected(slot, cond);
        let key = self.shared.ns.slot_key(slot);
        let path = slot.lib.path(&format!("/{}/{key}", slot.kind.route()));
        let marker = self.marker(index, 0);
        let body = (method != Method::DELETE).then(|| slot.kind.body(&marker));
        let request = match &body {
            Some(body) => format!("{method} {path} @{expected} {body}"),
            None => format!("{method} {path} @{expected}"),
        };
        let floor = self.shared.floor(slot.lib);
        let response = self
            .shared
            .send(method.clone(), &path, Some(expected), body.as_ref())
            .await;
        let at = (self.id, index);
        match response.status {
            StatusCode::NO_CONTENT => {
                if cond == Cond::Stale {
                    self.violation(
                        index,
                        format!("write at stale version {expected} was accepted"),
                    );
                }
                let version = self.library_header(index, slot.lib, &response, floor);
                self.accepted_version(index, version, floor);
                let effect = if method == Method::DELETE {
                    self.observed.gone(slot);
                    Effect::Delete
                } else {
                    self.observed.live(slot, version);
                    Effect::Write(marker)
                };
                self.log.units.push(Unit {
                    at,
                    lib: slot.lib,
                    library_guard: None,
                    steps: vec![Step {
                        version,
                        slots: vec![slot],
                        expected: Some(expected),
                        effect,
                    }],
                    refused: Vec::new(),
                });
            }
            StatusCode::PRECONDITION_FAILED => {
                let current = header_version(&response);
                match current {
                    Some(version) => self.observed.live(slot, version),
                    None => self.observed.gone(slot),
                }
                self.log.refusals.push((
                    at,
                    Refusal::Object {
                        slot,
                        expected,
                        current,
                    },
                ));
            }
            _ => self.unexpected(index, &response),
        }
        (request, response)
    }

    fn refused_by_library(
        &mut self,
        index: usize,
        lib: Lib,
        expected: i64,
        response: &Response,
        floor: i64,
    ) {
        let current = self.library_header(index, lib, response, floor);
        self.log.refusals.push((
            (self.id, index),
            Refusal::Library {
                lib,
                expected,
                current,
            },
        ));
    }

    async fn batch(
        &mut self,
        index: usize,
        lib: Lib,
        kind: Kind,
        keys: &[u8],
        guard: Guard,
    ) -> (String, Response) {
        let library_guard = self.observed.library_guard(lib, guard);
        let slots: Vec<Slot> = keys
            .iter()
            .map(|&index| Slot { lib, kind, index })
            .collect();
        let expected: Vec<Option<i64>> = slots
            .iter()
            .map(|&slot| (guard == Guard::PerObject).then(|| self.observed.current(slot)))
            .collect();
        let markers: Vec<String> = (0..slots.len())
            .map(|entry| self.marker(index, entry))
            .collect();
        let body: Vec<Value> = slots
            .iter()
            .zip(&expected)
            .zip(&markers)
            .map(|((&slot, expected), marker)| {
                let mut entry = kind.body(marker);
                entry["key"] = json!(self.shared.ns.slot_key(slot));
                if let Some(version) = expected {
                    entry["version"] = json!(version);
                }
                entry
            })
            .collect();
        let body = Value::Array(body);
        let path = lib.path(&format!("/{}", kind.route()));
        let header = library_guard.map(|(version, _)| version);
        let request = match header {
            Some(version) => format!("POST {path} @{version} {body}"),
            None => format!("POST {path} {body}"),
        };
        let floor = self.shared.floor(lib);
        let response = self
            .shared
            .send(Method::POST, &path, header, Some(&body))
            .await;
        let at = (self.id, index);
        match (response.status, library_guard) {
            (StatusCode::OK, _) => {
                if let Some((version, true)) = library_guard {
                    self.violation(
                        index,
                        format!("batch at stale library version {version} was accepted"),
                    );
                }
                let library = self.library_header(index, lib, &response, floor);
                let result = response.json();
                if result["unchanged"]
                    .as_object()
                    .is_some_and(|map| !map.is_empty())
                {
                    self.violation(
                        index,
                        "entries reported unchanged although each carries a new value".into(),
                    );
                }
                let mut steps = Vec::new();
                let mut refused = Vec::new();
                for (entry, slot) in slots.iter().enumerate() {
                    let position = entry.to_string();
                    if let Some(saved) = result["successful"].get(&position) {
                        let version = saved["version"].as_i64().unwrap_or(-1);
                        self.accepted_version(index, version, floor);
                        if saved["data"][kind.field()] != json!(markers[entry]) {
                            self.violation(
                                index,
                                format!("entry {entry} saved other data: {saved}"),
                            );
                        }
                        self.observed.live(*slot, version);
                        steps.push(Step {
                            version,
                            slots: vec![*slot],
                            expected: expected[entry],
                            effect: Effect::Write(markers[entry].clone()),
                        });
                    } else if let Some(failed) = result["failed"].get(&position) {
                        let code = failed["code"].as_u64().unwrap_or(0);
                        match (expected[entry], code) {
                            (Some(version), 404 | 412) => refused.push((*slot, version, code)),
                            _ => self.violation(
                                index,
                                format!("entry {entry} failed unexpectedly: {failed}"),
                            ),
                        }
                    } else {
                        self.violation(index, format!("entry {entry} has no outcome"));
                    }
                }
                steps.sort_by_key(|step| step.version);
                if let Some(last) = steps.last() {
                    if last.version != library {
                        self.violation(
                            index,
                            format!(
                                "Last-Modified-Version {library} differs from \
                                 the last entry version {}",
                                last.version
                            ),
                        );
                    }
                    self.log.units.push(Unit {
                        at,
                        lib,
                        library_guard: header,
                        steps,
                        refused,
                    });
                }
            }
            (StatusCode::PRECONDITION_FAILED, Some((version, _))) => {
                self.refused_by_library(index, lib, version, &response, floor)
            }
            _ => self.unexpected(index, &response),
        }
        (request, response)
    }

    async fn bulk_delete(
        &mut self,
        index: usize,
        lib: Lib,
        kind: Kind,
        keys: &[u8],
        guard: Guard,
    ) -> (String, Response) {
        let library_guard = self.observed.library_guard(lib, guard);
        let slots: Vec<Slot> = keys
            .iter()
            .map(|&index| Slot { lib, kind, index })
            .collect();
        let listed: Vec<String> = slots
            .iter()
            .map(|&slot| self.shared.ns.slot_key(slot))
            .collect();
        let path = lib.path(&format!(
            "/{}?{}={}",
            kind.route(),
            kind.selector(),
            listed.join(",")
        ));
        let header = library_guard.map(|(version, _)| version);
        let request = match header {
            Some(version) => format!("DELETE {path} @{version}"),
            None => format!("DELETE {path}"),
        };
        let floor = self.shared.floor(lib);
        let response = self.shared.send(Method::DELETE, &path, header, None).await;
        match (response.status, library_guard) {
            (StatusCode::NO_CONTENT, _) => {
                if let Some((version, true)) = library_guard {
                    self.violation(
                        index,
                        format!("deletion at stale library version {version} was accepted"),
                    );
                }
                let version = self.library_header(index, lib, &response, floor);
                self.accepted_version(index, version, floor);
                for &slot in &slots {
                    self.observed.gone(slot);
                }
                self.log.units.push(Unit {
                    at: (self.id, index),
                    lib,
                    library_guard: header,
                    steps: vec![Step {
                        version,
                        slots,
                        expected: None,
                        effect: Effect::Delete,
                    }],
                    refused: Vec::new(),
                });
            }
            (StatusCode::PRECONDITION_FAILED, Some((version, _))) => {
                self.refused_by_library(index, lib, version, &response, floor)
            }
            _ => self.unexpected(index, &response),
        }
        (request, response)
    }
}

struct Model {
    library: i64,
    objects: BTreeMap<Slot, (i64, String)>,
    deletions: BTreeMap<Slot, i64>,
    written: BTreeSet<(Slot, i64)>,
}

impl Model {
    fn new(library: i64) -> Self {
        Self {
            library,
            objects: BTreeMap::new(),
            deletions: BTreeMap::new(),
            written: BTreeSet::new(),
        }
    }

    fn apply(&mut self, unit: &Unit, violations: &mut Vec<String>) {
        let (task, index) = unit.at;
        let at = format!("t{task}#{index}");
        if let Some(guard) = unit.library_guard {
            if self.library != guard {
                violations.push(format!(
                    "{at}: accepted at library version {guard} while the library was at {}",
                    self.library
                ));
            }
        }
        for &(slot, expected, code) in &unit.refused {
            let state = self.objects.get(&slot).map(|(version, _)| *version);
            match (state, code) {
                (Some(current), 412) if current > expected => {}
                (None, 404) if expected > 0 => {}
                _ => violations.push(format!(
                    "{at}: {slot:?} at version {expected} refused with {code} \
                     while its stored version was {state:?}"
                )),
            }
        }
        for step in &unit.steps {
            if step.version != self.library + 1 {
                violations.push(format!(
                    "{at}: accepted at version {}, but the accepted writes before it \
                     left the library at {}",
                    step.version, self.library
                ));
            }
            for &slot in &step.slots {
                let state = self.objects.get(&slot).map(|(version, _)| *version);
                if let Some(expected) = step.expected {
                    let allowed = match state {
                        Some(current) => current <= expected,
                        None => expected == 0,
                    };
                    if !allowed {
                        violations.push(format!(
                            "{at}: {slot:?} at version {expected} accepted \
                             while its stored version was {state:?}"
                        ));
                    }
                }
                match &step.effect {
                    Effect::Write(marker) => {
                        self.objects.insert(slot, (step.version, marker.clone()));
                        self.deletions.remove(&slot);
                        self.written.insert((slot, step.version));
                    }
                    Effect::Delete => {
                        if self.objects.remove(&slot).is_some() {
                            self.deletions.insert(slot, step.version);
                        }
                    }
                }
            }
            self.library = step.version;
        }
    }

    fn check_refusal(&self, at: At, refusal: &Refusal, violations: &mut Vec<String>) {
        let (task, index) = at;
        match *refusal {
            Refusal::Object {
                slot,
                expected,
                current: Some(current),
            } => {
                if current <= expected || !self.written.contains(&(slot, current)) {
                    violations.push(format!(
                        "t{task}#{index}: {slot:?} at version {expected} refused \
                         with object version {current}, which no accepted write produced"
                    ));
                }
            }
            Refusal::Object {
                slot,
                expected,
                current: None,
            } => {
                if expected == 0 {
                    violations.push(format!(
                        "t{task}#{index}: {slot:?} at version 0 refused as missing"
                    ));
                }
            }
            Refusal::Library {
                expected, current, ..
            } => {
                if current <= expected || current > self.library {
                    violations.push(format!(
                        "t{task}#{index}: library version {expected} refused with \
                         library version {current}, final {}",
                        self.library
                    ));
                }
            }
        }
    }

    fn listed(&self, ns: Namespace, kind: Kind, since: i64) -> BTreeMap<String, i64> {
        self.objects
            .iter()
            .filter(|(slot, (version, _))| slot.kind == kind && *version > since)
            .map(|(&slot, (version, _))| (ns.slot_key(slot), *version))
            .collect()
    }

    fn deleted(&self, ns: Namespace, kind: Kind, since: i64) -> BTreeSet<String> {
        self.deletions
            .iter()
            .filter(|(slot, version)| slot.kind == kind && **version > since)
            .map(|(&slot, _)| ns.slot_key(slot))
            .collect()
    }
}

async fn library_version(shared: &Shared, lib: Lib) -> i64 {
    let response = shared
        .send(Method::GET, &lib.path("/items?format=versions"), None, None)
        .await;
    assert_eq!(response.status, StatusCode::OK, "{response:?}");
    header_version(&response).expect("library version header")
}

async fn verify(shared: &Shared, lib: Lib, start: i64, log: &Log) -> Vec<String> {
    let mut violations = Vec::new();
    let mut units: Vec<&Unit> = log.units.iter().filter(|unit| unit.lib == lib).collect();
    units.sort_by_key(|unit| unit.steps[0].version);
    let mut model = Model::new(start);
    for unit in units {
        model.apply(unit, &mut violations);
    }
    let library = library_version(shared, lib).await;
    if library != model.library {
        violations.push(format!(
            "{lib:?} library is at {library}, but the accepted writes account for {}",
            model.library
        ));
    }
    for (at, refusal) in &log.refusals {
        let refused_lib = match refusal {
            Refusal::Object { slot, .. } => slot.lib,
            Refusal::Library { lib, .. } => *lib,
        };
        if refused_lib == lib {
            model.check_refusal(*at, refusal, &mut violations);
        }
    }
    let mut checkpoints = BTreeSet::from([start, library]);
    checkpoints.extend(model.deletions.values().map(|version| version - 1));
    checkpoints.extend(model.objects.values().map(|(version, _)| version - 1));
    for since in checkpoints {
        for kind in Kind::ALL {
            let path = lib.path(&format!("/{}?format=versions&since={since}", kind.route()));
            let response = shared.send(Method::GET, &path, None, None).await;
            let expected = model.listed(shared.ns, kind, since);
            if response.status != StatusCode::OK || versions(&response) != expected {
                violations.push(format!(
                    "GET {path} returned {}, expected {expected:?}",
                    describe(&response)
                ));
            }
        }
        let path = lib.path(&format!("/deleted?since={since}"));
        let response = shared.send(Method::GET, &path, None, None).await;
        let feed = response.json();
        for kind in Kind::ALL {
            let expected = model.deleted(shared.ns, kind, since);
            let deleted: BTreeSet<String> = feed[kind.route()]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|key| key.as_str().map(str::to_owned))
                .collect();
            if deleted != expected {
                violations.push(format!(
                    "GET {path} listed {} {deleted:?}, expected {expected:?}",
                    kind.route()
                ));
            }
        }
    }
    for kind in Kind::ALL {
        for index in 0..KEYS {
            let slot = Slot { lib, kind, index };
            let path = lib.path(&format!("/{}/{}", kind.route(), shared.ns.slot_key(slot)));
            let response = shared.send(Method::GET, &path, None, None).await;
            let matches = match model.objects.get(&slot) {
                Some((version, marker)) => {
                    response.status == StatusCode::OK && {
                        let object = response.json();
                        object["version"] == json!(version)
                            && object["data"]["version"] == json!(version)
                            && object["data"][kind.field()] == json!(marker)
                    }
                }
                None => response.status == StatusCode::NOT_FOUND,
            };
            if !matches {
                violations.push(format!(
                    "GET {path} returned {}, expected {:?}",
                    describe(&response),
                    model.objects.get(&slot)
                ));
            }
        }
    }
    violations
}

struct Runner {
    server: Server<'static>,
    token: ApiToken,
    runs: usize,
}

impl Runner {
    async fn start() -> Self {
        let (server, keys) = seed::key_auth_server().await;
        Self {
            server,
            token: keys.owner.token,
            runs: 0,
        }
    }

    async fn run(&mut self, schedule: &Schedule) -> Result<(), String> {
        assert!(self.runs < NAMESPACES, "key namespaces are exhausted");
        let ns = Namespace(self.runs);
        self.runs += 1;
        let probe = Shared {
            api: self.server.api(),
            token: self.token.clone(),
            ns,
            floors: [AtomicI64::new(0), AtomicI64::new(0)],
        };
        let start = [
            library_version(&probe, Lib::Personal).await,
            library_version(&probe, Lib::Group).await,
        ];
        let shared = Arc::new(Shared {
            floors: start.map(AtomicI64::new),
            ..probe
        });
        let mut tasks = JoinSet::new();
        for (id, ops) in schedule.iter().enumerate() {
            let task = Task {
                shared: shared.clone(),
                id,
                observed: Observed {
                    objects: HashMap::new(),
                    seen: HashMap::new(),
                    start,
                    library: start,
                },
                log: Log::default(),
            };
            tasks.spawn(task.run(ops.clone()));
        }
        let mut log = Log::default();
        while let Some(done) = tasks.join_next().await {
            log.merge(done.expect("task finishes"));
        }
        for lib in Lib::ALL {
            let violations = verify(&shared, lib, start[lib.index()], &log).await;
            log.violations.extend(violations);
        }
        if log.violations.is_empty() {
            Ok(())
        } else {
            Err(log.report())
        }
    }

    async fn shrink(&mut self, mut schedule: Schedule, mut report: String) -> (Schedule, String) {
        let mut budget = SHRINK_RUNS;
        'smaller: while budget > 0 {
            for candidate in candidates(&schedule) {
                for _ in 0..2 {
                    if budget == 0 {
                        break 'smaller;
                    }
                    budget -= 1;
                    if let Err(failure) = self.run(&candidate).await {
                        schedule = candidate;
                        report = failure;
                        continue 'smaller;
                    }
                }
            }
            break;
        }
        (schedule, report)
    }

    async fn check(&mut self, seed: u64, tasks: usize, ops: usize) {
        let schedule = schedule(seed, tasks, ops);
        if let Err(report) = self.run(&schedule).await {
            let (smallest, report) = self.shrink(schedule, report).await;
            let mut listing = String::new();
            for (task, ops) in smallest.iter().enumerate() {
                let _ = writeln!(listing, "  t{task}: {ops:?}");
            }
            panic!(
                "seed {seed} ({tasks} tasks of {ops} operations) broke the version rules\n\
                 smallest failing schedule, {} operations:\n{listing}{report}",
                smallest.iter().map(Vec::len).sum::<usize>()
            );
        }
    }
}

fn candidates(schedule: &Schedule) -> Vec<Schedule> {
    let mut candidates = Vec::new();
    if schedule.len() > 1 {
        for task in 0..schedule.len() {
            let mut candidate = schedule.clone();
            candidate.remove(task);
            candidates.push(candidate);
        }
    }
    for task in 0..schedule.len() {
        let len = schedule[task].len();
        if len > 1 {
            let mut candidate = schedule.clone();
            candidate[task].truncate(len / 2);
            candidates.push(candidate);
            let mut candidate = schedule.clone();
            candidate[task].drain(..len / 2);
            candidates.push(candidate);
        }
    }
    for task in 0..schedule.len() {
        for index in (0..schedule[task].len()).rev() {
            let mut candidate = schedule.clone();
            candidate[task].remove(index);
            candidates.push(candidate);
        }
    }
    candidates
}

fn env_number(name: &str) -> Option<u64> {
    std::env::var(name).ok().map(|value| {
        value
            .parse()
            .unwrap_or_else(|_| panic!("{name} is a number"))
    })
}

#[tokio::test]
async fn seeded_overlapping_writes_keep_library_versions() {
    let mut runner = Runner::start().await;
    for seed in SHORT_SEEDS {
        runner.check(seed, 4, 12).await;
    }
}

#[tokio::test]
#[ignore]
async fn randomized_overlapping_writes_keep_library_versions() {
    let first = env_number("XOTERO_VERSION_FUZZ_SEED").unwrap_or_else(|| {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock after 1970")
            .as_secs()
    });
    let rounds = env_number("XOTERO_VERSION_FUZZ_ROUNDS").unwrap_or(200);
    eprintln!("first seed {first}, {rounds} rounds");
    let mut runner = Runner::start().await;
    for round in 0..rounds {
        if runner.runs + SHRINK_RUNS >= NAMESPACES {
            runner = Runner::start().await;
        }
        runner.check(first.wrapping_add(round), 6, 40).await;
    }
}
