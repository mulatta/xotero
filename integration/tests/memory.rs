use std::collections::BTreeMap;
use std::future::Future;
use std::panic::resume_unwind;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::available_parallelism;
use std::time::{Duration, Instant};

use reqwest::{Method, StatusCode};
use tokio::io::AsyncReadExt;
use tokio::sync::Semaphore;

use crate::limits::{CONNECTION, IDLE, KIB, MIB};
use crate::routes::called;
use crate::support::api::{Request, Response};
use crate::support::crowd::{Ask, Member, Wanted};
use crate::support::ids::ApiToken;
use crate::support::locks::{blocked_by, Holder};
use crate::support::resident::Resident;
use crate::support::seed::GROUP;
use crate::support::server::{DatabasePoolLimits, ServerConfig, OWNER_USERNAME};
use crate::support::services::Services;
use crate::support::slow_begin::SlowBegin;
use crate::support::worst::{self, nothing, small, worst, Case, Rig};
use crate::table::{Id, Work, ROUTES};

const SETTLED: Duration = Duration::from_millis(300);
const CONNECTIONS: usize = 10;
const DEFAULT_TOTAL: usize = 512 * MIB;
const TIGHT_TOTAL: usize = 256 * MIB;
const FOR_EVER: Duration = Duration::from_secs(120);

fn mib(bytes: usize) -> String {
    format!("{:.1}", bytes as f64 / MIB as f64)
}

fn processors() -> &'static Semaphore {
    static FREE: OnceLock<Semaphore> = OnceLock::new();
    FREE.get_or_init(|| Semaphore::new(available_parallelism().map_or(1, usize::from)))
}

async fn measured(work: Work, case: Case) -> (Id, Option<String>) {
    let _processor = processors().acquire().await.expect("an open semaphore");
    let config = ServerConfig {
        one_cpu: true,
        ui_origins: Some(worst::UI.to_owned()),
        ..ServerConfig::new()
    };
    let rig = Rig::new(config, case.translated).await;
    let resident = rig.server.resident();
    small(&rig, work).send().await;
    let request = (case.make)(&rig);
    let route = called(&request);
    assert_eq!(route.work, work, "{}: {route:?}", case.name);
    tokio::time::sleep(SETTLED).await;
    let before = resident.now();
    resident.forget_peak();
    let answered = request.within(FOR_EVER).send().await;
    let took = resident.peak().saturating_sub(before);
    assert_eq!(answered.status, case.status, "{work:?}, {}", case.name);
    let line = format!(
        "{work:?} | {} | {} of {}",
        case.name,
        mib(took),
        mib(work.reserve())
    );
    println!("{line}");
    (route.id, (took > work.reserve()).then_some(line))
}

fn alone<T>(case: impl Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("a runtime")
        .block_on(case)
}

fn stays_within_its_reserve(work: Work) {
    let measured: Vec<(Id, Option<String>)> = std::thread::scope(|scope| {
        let cases: Vec<_> = worst(work)
            .into_iter()
            .map(|case| scope.spawn(move || alone(measured(work, case))))
            .collect();
        cases
            .into_iter()
            .map(|case| case.join().unwrap_or_else(|panic| resume_unwind(panic)))
            .collect()
    });
    let over: Vec<&String> = measured
        .iter()
        .filter_map(|(_, over)| over.as_ref())
        .collect();
    assert!(over.is_empty(), "over the reserve, in MiB: {over:#?}");
    for route in ROUTES.iter().filter(|route| route.work == work) {
        assert!(
            work == Work::Small || measured.iter().any(|(asked, _)| *asked == route.id),
            "no worst request for {route:?}"
        );
    }
}

macro_rules! worst_requests {
    ($($test:ident: $work:ident,)*) => {
        const MEASURED: &[Work] = &[$(Work::$work),*];

        $(
            #[test]
            fn $test() {
                stays_within_its_reserve(Work::$work);
            }
        )*
    };
}

worst_requests! {
    the_worst_small_body_stays_within_its_reserve: Small,
    the_worst_list_stays_within_its_reserve: List,
    the_worst_password_stays_within_its_reserve: Password,
    the_worst_commands_stay_within_their_reserve: Commands,
    the_worst_page_stays_within_its_reserve: Page,
    the_worst_note_stays_within_its_reserve: Note,
    the_worst_text_of_a_file_stays_within_its_reserve: Text,
    the_worst_search_stays_within_its_reserve: Search,
    the_worst_export_stays_within_its_reserve: Export,
    the_worst_lookup_stays_within_its_reserve: Lookup,
    the_worst_conversion_stays_within_its_reserve: Convert,
}

#[test]
fn every_kind_of_work_in_the_table_has_a_worst_request() {
    for route in ROUTES {
        assert!(
            route.work == Work::Nothing || MEASURED.contains(&route.work),
            "{route:?}"
        );
    }
    assert!(MEASURED.iter().all(|work| !worst(*work).is_empty()));
}

struct Watch {
    stop: Arc<AtomicBool>,
    thread: std::thread::JoinHandle<Vec<usize>>,
}

impl Watch {
    fn on(resident: Resident, part: Duration) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = Arc::clone(&stop);
        let thread = std::thread::spawn(move || {
            let mut peaks = Vec::new();
            while !stopped.load(Ordering::Relaxed) {
                resident.forget_peak();
                let (began, mut most) = (Instant::now(), 0);
                while began.elapsed() < part && !stopped.load(Ordering::Relaxed) {
                    most = most.max(resident.now());
                    std::thread::sleep(Duration::from_millis(2));
                }
                peaks.push(most.max(resident.peak()));
            }
            peaks
        });
        Self { stop, thread }
    }

    fn end(self) -> Vec<usize> {
        self.stop.store(true, Ordering::Relaxed);
        self.thread.join().expect("the watch ends")
    }
}

fn seconds() -> Duration {
    let seconds = std::env::var("XOTERO_MEMORY_SECONDS").map_or(5, |seconds| {
        seconds.parse().expect("XOTERO_MEMORY_SECONDS is a number")
    });
    Duration::from_secs(seconds)
}

struct Seen {
    busy: usize,
    wanted: usize,
}

async fn crowd(accounts: usize, total: usize, asks: &'static [Ask]) -> Seen {
    let config = ServerConfig {
        memory_bytes: Some(total),
        database_pool_limits: Some(DatabasePoolLimits {
            max_connections: CONNECTIONS as u32,
            acquire_timeout_seconds: 30,
        }),
        ..ServerConfig::new()
    };
    let first = Rig::translating(config, worst::translated()).await;
    let wanted = Arc::new(Wanted::default());
    let mut members = Vec::new();
    for number in 1..=accounts {
        members.push(Member::new(
            first.beside(number).await,
            number,
            asks,
            &wanted,
        ));
    }
    tokio::time::sleep(SETTLED).await;
    let idle = first.server.resident().now();
    let watch = Watch::on(first.server.resident(), seconds() / 10);
    let started = Instant::now();
    let until = started + seconds();
    let mut running = tokio::task::JoinSet::new();
    for member in members {
        running.spawn(member.ask_until(until, FOR_EVER));
    }
    let mut answered = BTreeMap::new();
    let (mut busy, mut gone, mut longest) = (0, 0, Duration::ZERO);
    while let Some(tally) = running.join_next().await {
        let tally = tally.expect("an account asks to the end");
        for ask in asks {
            let count = tally.answered.get(ask).copied().unwrap_or(0);
            assert!(count > 0, "an account never got an answer to {ask:?}");
            *answered.entry(*ask).or_insert(0) += count;
        }
        busy += tally.busy;
        gone += tally.gone;
        longest = longest.max(tally.longest);
    }
    let took = started.elapsed();
    let peaks = watch.end();
    let peak = peaks.iter().copied().max().expect("a peak");
    tokio::time::sleep(SETTLED * 4).await;
    let kept = first.server.resident().now();
    println!(
        "{accounts} accounts, total {} MiB, asked for {} MiB at once, {:.0} s: idle {}, peak {}, after {} MiB, longest {:.1} s, \
         {busy} busy, {gone} gave up, answered {answered:?}, peak of each tenth {:?}",
        mib(total),
        mib(wanted.most()),
        took.as_secs_f64(),
        mib(idle),
        mib(peak),
        mib(kept),
        longest.as_secs_f64(),
        peaks.iter().map(|peak| peak / MIB).collect::<Vec<_>>(),
    );
    assert!(
        peak <= total,
        "{} MiB resident of a total of {} MiB",
        mib(peak),
        mib(total)
    );
    assert!(kept < IDLE, "{} MiB kept after the load", mib(kept));
    Seen {
        busy,
        wanted: wanted.most(),
    }
}

const EVERY: &[Ask] = &[
    Ask::Commands,
    Ask::Page,
    Ask::Note,
    Ask::Export,
    Ask::Convert,
    Ask::Lookup,
    Ask::Login,
    Ask::Libraries,
    Ask::GiveUp,
];

#[tokio::test]
async fn more_accounts_than_fit_stay_below_the_total_and_all_get_answers() {
    let seen = crowd(24, TIGHT_TOTAL, EVERY).await;
    assert!(seen.wanted > TIGHT_TOTAL, "{} MiB", mib(seen.wanted));
}

#[tokio::test]
async fn the_smallest_total_holds_and_work_goes_on() {
    let seen = crowd(8, least_total(CONNECTIONS), EVERY).await;
    assert!(
        seen.wanted > least_total(CONNECTIONS),
        "{} MiB",
        mib(seen.wanted)
    );
}

#[tokio::test]
async fn small_blocks_of_many_threads_stay_below_the_total() {
    let asks = &[Ask::Convert, Ask::Lookup, Ask::Libraries];
    crowd(16, least_total(CONNECTIONS), asks).await;
}

#[tokio::test]
async fn eight_accounts_finish_the_work_of_the_gate_within_the_total() {
    let seen = crowd(8, DEFAULT_TOTAL, &[Ask::Commands, Ask::Page]).await;
    assert_eq!(seen.busy, 0);
}

fn least_total(connections: usize) -> usize {
    let largest = ROUTES.iter().map(|route| route.work.reserve()).max();
    IDLE + connections * CONNECTION + largest.expect("a route")
}

async fn with_the_least_total(connections: usize, wait_seconds: u32) -> Rig {
    with_total(least_total(connections), connections, wait_seconds, true).await
}

async fn with_total(total: usize, connections: usize, wait_seconds: u32, one_cpu: bool) -> Rig {
    let config = ServerConfig {
        memory_bytes: Some(total),
        database_pool_limits: Some(DatabasePoolLimits {
            max_connections: connections as u32,
            acquire_timeout_seconds: wait_seconds,
        }),
        one_cpu,
        ..ServerConfig::new()
    };
    Rig::new(config, nothing).await
}

type Sent = tokio::task::JoinHandle<Response>;

fn send(request: Request) -> Sent {
    tokio::spawn(request.within(FOR_EVER).send())
}

async fn holding_commands(rig: &Rig) -> (Holder, Sent) {
    let lock = format!(
        "select 1 from library where id = '{}' for update",
        rig.desk.library
    );
    let holder = Holder::begin(&rig.server, &lock);
    let held = send(small(rig, Work::Commands));
    blocked_by(&rig.server, holder.pid, &[&held]).await;
    (holder, held)
}

async fn still_waits(sent: &Sent) {
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert!(!sent.is_finished(), "a request did not wait for memory");
}

async fn finishes(sent: Sent) {
    let answered = sent.await.expect("a request ends");
    assert_eq!(answered.status, StatusCode::OK, "{answered:?}");
}

#[tokio::test]
async fn a_request_that_waits_for_memory_has_its_right_checked_and_its_body_unread() {
    let rig = with_the_least_total(CONNECTIONS, 30).await;
    let mut others = Vec::new();
    for number in 1..=4 {
        others.push(rig.beside(number).await);
    }
    let resident = rig.server.resident();
    let (holder, held) = holding_commands(&rig).await;
    let before = resident.now();
    let waiting: Vec<Sent> = others
        .iter()
        .map(|other| send(worst::full_body(other)))
        .collect();
    still_waits(&waiting[0]).await;
    let more = resident.now().saturating_sub(before);
    assert!(more < 2 * MIB, "{} MiB for bodies that wait", mib(more));

    let foreign = format!("/v1/libraries/{}/changes", rig.desk.library);
    let api = rig.server.api();
    for (request, status) in [
        (api.get("/health/live"), StatusCode::NO_CONTENT),
        (api.get("/v1/libraries"), StatusCode::UNAUTHORIZED),
        (
            api.get(&foreign).bearer(&others[0].session),
            StatusCode::NOT_FOUND,
        ),
        (
            worst::by_key(&others[0], Method::POST, "/v1/lookup"),
            StatusCode::FORBIDDEN,
        ),
    ] {
        let answered = request.within(Duration::from_secs(5)).send().await;
        assert_eq!(answered.status, status, "{answered:?}");
    }

    holder.rollback();
    finishes(held).await;
    for sent in waiting {
        finishes(sent).await;
    }
}

#[tokio::test]
async fn a_right_of_an_account_is_checked_before_a_wait_for_memory() {
    let rig = with_the_least_total(CONNECTIONS, 60).await;
    let other = rig.beside(1).await;
    let member = rig.beside(2).await;
    worst::fill(&rig);
    let unread = worst::unread_note(&rig).await;
    let ahead = send(small(&other, Work::Commands));
    still_waits(&ahead).await;

    let group = format!("/v1/groups/{GROUP}");
    let members = format!("{group}/members");
    let account = rig.server.sql(&format!(
        "insert into group_memberships (group_id, user_id, role) \
         select '{GROUP}', id, 'member' from users where username = 'member2' returning user_id"
    ));
    let account = account.lines().next().expect("the account of the member");
    let own_place = |who: &Rig| {
        worst::api(who, Method::DELETE, &format!("{members}/{account}")).header("If-Match", "\"1\"")
    };
    let dead = ApiToken::new(&format!("xoa{}", "0".repeat(64)));
    let sessions = "/v1/me/sessions";
    for (request, status) in [
        (
            worst::by_key(&other, Method::GET, sessions),
            StatusCode::FORBIDDEN,
        ),
        (
            rig.server.api().get(sessions).bearer(&dead),
            StatusCode::UNAUTHORIZED,
        ),
        (
            worst::api(&other, Method::GET, "/v1/admin/users"),
            StatusCode::FORBIDDEN,
        ),
        (
            worst::api(&other, Method::GET, &group),
            StatusCode::FORBIDDEN,
        ),
        (
            worst::api(&other, Method::GET, &members),
            StatusCode::NOT_FOUND,
        ),
        (own_place(&other), StatusCode::FORBIDDEN),
    ] {
        let answered = request.within(Duration::from_secs(5)).send().await;
        assert_eq!(answered.status, status, "{answered:?}");
    }

    let allowed = [
        send(worst::api(&other, Method::GET, sessions)),
        send(worst::api(&rig, Method::GET, "/v1/admin/users")),
        send(worst::api(&rig, Method::GET, &group)),
        send(worst::api(&rig, Method::GET, &members)),
    ];
    let leaves = send(own_place(&member));
    for sent in allowed.iter().chain([&leaves]) {
        still_waits(sent).await;
    }
    drop(unread);
    finishes(ahead).await;
    let left = leaves.await.expect("a request ends");
    assert_eq!(left.status, StatusCode::NO_CONTENT, "{left:?}");
    for sent in allowed {
        finishes(sent).await;
    }
}

#[tokio::test]
async fn a_thousand_requests_that_wait_fit_the_share_of_the_idle_server() {
    let rig = with_the_least_total(CONNECTIONS, 30).await;
    let resident = rig.server.resident();
    let mut open = Vec::new();
    for _ in 0..1_000 {
        open.push(worst::after_a_large_body(&rig).await);
    }
    tokio::time::sleep(SETTLED).await;
    let rested = resident.now();
    let (holder, held) = holding_commands(&rig).await;
    for stream in &mut open {
        worst::ask_for_a_page(&rig, stream).await;
    }
    tokio::time::sleep(Duration::from_secs(3)).await;
    let now = resident.now();
    println!(
        "a thousand connections after a large body: {} MiB resident, with a request that waits: {}",
        mib(rested),
        mib(now)
    );
    assert!(rested.max(now) < IDLE, "{} MiB", mib(rested.max(now)));
    holder.rollback();
    finishes(held).await;
    for mut stream in open {
        let mut answer = [0; 64];
        let read = stream.read(&mut answer).await.expect("an answer");
        assert!(answer[..read].starts_with(b"HTTP/1.1 200"));
    }
}

#[tokio::test]
async fn logins_that_the_client_gave_up_stay_below_the_total() {
    given_up(|rig| worst::login(rig, "nobody")).await;
}

#[tokio::test]
async fn invitations_that_the_client_gave_up_stay_below_the_total() {
    given_up(worst::invitation).await;
}

async fn given_up(request: fn(&Rig) -> Request) {
    let rig = Arc::new(with_total(least_total(CONNECTIONS), CONNECTIONS, 30, false).await);
    worst::invite(&rig, OWNER_USERNAME);
    let watch = Watch::on(rig.server.resident(), seconds());
    let until = Instant::now() + seconds();
    let mut running = tokio::task::JoinSet::new();
    for number in 0..64 {
        let rig = Arc::clone(&rig);
        running.spawn(async move {
            while Instant::now() < until {
                let patience = Duration::from_millis(10 + 10 * (number % 16));
                let _ = request(&rig).within(patience).try_send().await;
            }
        });
    }
    while let Some(ended) = running.join_next().await {
        ended.expect("a client asks to the end");
    }
    let peak = watch.end().into_iter().max().expect("a peak");
    println!("requests that the client gave up: peak {} MiB", mib(peak));
    assert!(peak > Work::Password.reserve(), "{} MiB", mib(peak));
    assert!(peak <= least_total(CONNECTIONS), "{} MiB", mib(peak));
}

#[tokio::test]
async fn memory_goes_round_by_account() {
    let rig = with_the_least_total(CONNECTIONS, 30).await;
    let other = rig.beside(1).await;
    let (holder, held) = holding_commands(&rig).await;
    let order = Arc::new(Mutex::new(Vec::new()));
    let queue = |name: &'static str, request: Request| {
        let order = Arc::clone(&order);
        tokio::spawn(async move {
            let answered = request.within(FOR_EVER).send().await;
            order.lock().expect("the order").push(name);
            answered
        })
    };
    let mut waiting = Vec::new();
    for (name, request) in [
        ("first account", worst::group_commands(&rig)),
        ("first account", worst::group_commands(&rig)),
        ("second account", small(&other, Work::Commands)),
    ] {
        waiting.push(queue(name, request));
        tokio::time::sleep(SETTLED).await;
    }
    assert!(order.lock().expect("the order").is_empty());
    holder.rollback();
    finishes(held).await;
    for sent in waiting {
        finishes(sent).await;
    }
    assert_eq!(
        *order.lock().expect("the order"),
        ["second account", "first account", "first account"]
    );
}

#[tokio::test]
async fn a_request_that_finds_no_memory_in_time_is_told_to_come_back() {
    let rig = with_the_least_total(CONNECTIONS, 2).await;
    let other = rig.beside(1).await;
    let (holder, held) = holding_commands(&rig).await;
    let answered = small(&other, Work::Page).send().await;
    assert_eq!(answered.status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(answered.header("retry-after"), Some("1"));
    holder.rollback();
    finishes(held).await;
    let again = small(&other, Work::Page).send().await;
    assert_eq!(again.status, StatusCode::OK, "{again:?}");
}

#[tokio::test]
async fn a_slot_and_memory_are_waited_for_until_one_deadline() {
    let rig = with_the_least_total(CONNECTIONS, 2).await;
    let other = rig.beside(1).await;
    let (holder, held) = holding_commands(&rig).await;
    let with_a_slot = [
        send(small(&rig, Work::Convert)),
        send(small(&rig, Work::Convert)),
    ];
    tokio::time::sleep(SETTLED).await;
    let started = Instant::now();
    let answered = small(&other, Work::Convert).send().await;
    let took = started.elapsed();
    assert_eq!(answered.status, StatusCode::SERVICE_UNAVAILABLE);
    assert!(took < Duration::from_secs(3), "{took:?}");
    holder.rollback();
    finishes(held).await;
    for sent in with_a_slot {
        let answered = sent.await.expect("a request ends");
        assert_eq!(answered.status, StatusCode::SERVICE_UNAVAILABLE);
    }
}

#[tokio::test]
async fn an_answer_keeps_its_memory_until_the_client_took_it() {
    let rig = with_the_least_total(CONNECTIONS, 30).await;
    let other = rig.beside(1).await;
    worst::fill(&rig);
    let mut slow = worst::unread_note(&rig).await;
    let waiting = send(small(&other, Work::Commands));
    still_waits(&waiting).await;
    let mut answer = Vec::new();
    slow.read_to_end(&mut answer).await.expect("read the note");
    assert!(answer.starts_with(b"HTTP/1.1 200 OK"));
    finishes(waiting).await;
}

#[tokio::test]
async fn an_answer_that_is_taken_slowly_gives_way_to_a_request_that_waits() {
    let rig = with_the_least_total(CONNECTIONS, 6).await;
    let other = rig.beside(1).await;
    worst::fill(&rig);
    let mut slow = worst::unread_note(&rig).await;
    let taken = tokio::spawn(async move {
        let mut part = vec![0; 64 * KIB];
        while slow.read_exact(&mut part).await.is_ok() {
            tokio::time::sleep(SETTLED / 6).await;
        }
    });
    let started = Instant::now();
    let answered = small(&other, Work::Commands).send().await;
    let waited = started.elapsed();
    assert_eq!(answered.status, StatusCode::OK, "after {waited:?}");
    assert!(waited > Duration::from_secs(1), "{waited:?}");
    taken.await.expect("the server closed the connection");
}

#[tokio::test]
async fn an_answer_that_is_taken_slowly_is_kept_while_nobody_waits() {
    let rig = with_the_least_total(CONNECTIONS, 1).await;
    worst::fill(&rig);
    let mut slow = worst::unread_note(&rig).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let mut answer = Vec::new();
    slow.read_to_end(&mut answer).await.expect("read the note");
    assert!(answer.ends_with(b"\"}"), "{} bytes", answer.len());
    let whole = send(worst::filled_note(&rig)).await.expect("a note");
    assert!(answer.len() > whole.body.len());
}

#[tokio::test]
async fn a_cancelled_request_keeps_its_memory_until_the_database_let_go() {
    let rig = with_the_least_total(CONNECTIONS, 30).await;
    let other = rig.beside(1).await;
    let (holder, held) = holding_commands(&rig).await;
    held.abort();
    let waiting = send(small(&other, Work::Commands));
    still_waits(&waiting).await;
    holder.rollback();
    finishes(waiting).await;
}

#[tokio::test]
async fn a_request_cancelled_while_its_transaction_opens_leaves_no_transaction_behind() {
    let wait = Duration::from_millis(500);
    let relay = SlowBegin::start(Services::shared().await, "slow-begin", wait);
    let config = ServerConfig {
        database_socket_dir: Some(relay.dir.clone()),
        database_pool_limits: Some(DatabasePoolLimits {
            max_connections: 1,
            acquire_timeout_seconds: 30,
        }),
        ..ServerConfig::new()
    };
    let rig = Rig::new(config, nothing).await;
    small(&rig, Work::Page).send().await;
    relay.arm();
    let left = small(&rig, Work::Page).within(wait / 2).try_send().await;
    assert!(left.is_err() && relay.held_one());
    let next = small(&rig, Work::Page).send().await;
    assert_eq!(next.status, StatusCode::OK, "{next:?}");
}

#[tokio::test]
async fn a_large_request_leaves_no_memory_behind() {
    let rig = with_the_least_total(1, 30).await;
    worst::fill(&rig);
    let resident = rig.server.resident();
    small(&rig, Work::Commands).send().await;
    small(&rig, Work::Convert).send().await;
    tokio::time::sleep(SETTLED).await;
    let before = resident.now();
    let mut kept = Vec::new();
    for (name, request) in [
        ("commands", worst::full_body(&rig)),
        ("note", worst::filled_note(&rig)),
        ("export", worst::filled_export(&rig)),
    ] {
        finishes(send(request)).await;
        tokio::time::sleep(SETTLED).await;
        kept.push((name, resident.now().saturating_sub(before)));
    }
    for (name, bytes) in &kept {
        println!("kept after {name}: {} MiB", mib(*bytes));
    }
    assert!(kept.iter().all(|(_, bytes)| *bytes < CONNECTION));
}
