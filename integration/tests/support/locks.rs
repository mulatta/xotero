use std::time::{Duration, Instant};

use tokio::task::JoinHandle;

use super::api::Response;
use super::server::Server;
use super::services::Session;

const LOCK_WAIT_TIMEOUT: Duration = Duration::from_secs(10);
const TURN_SETTLE: Duration = Duration::from_millis(300);

pub struct Holder {
    session: Session,
    pub pid: i32,
}

impl Holder {
    pub fn begin(server: &Server, statement: &str) -> Self {
        let mut session = server.session();
        let pid = session
            .query("select pg_backend_pid();")
            .parse()
            .expect("backend PID is an integer");
        let mut holder = Self { session, pid };
        holder.run(&format!("begin; {statement}"));
        holder
    }

    pub fn run(&mut self, statement: &str) {
        self.session.send(&format!("{statement}; select 'ran';"));
        while self.session.receive() != "ran" {}
    }

    pub fn commit(mut self) {
        self.run("commit");
    }

    pub fn rollback(mut self) {
        self.run("rollback");
    }
}

pub async fn lock_waiters(
    server: &Server<'_>,
    holder: i32,
    fragment: &str,
    count: usize,
    requests: &[&JoinHandle<Response>],
) -> Vec<i32> {
    let edges = format!(
        "with recursive edges(pid, path) as (
           select pid, array[pid] from pg_stat_activity
           where datname = current_database() and wait_event_type = 'Lock'
             and query like '%{fragment}%'
           union all
           select blocker, path || blocker
           from edges cross join lateral unnest(pg_blocking_pids(pid)) blocker
           where not blocker = any(path))
         select coalesce(string_agg(distinct path[1]::text, ','), '')
         from edges where pid = {holder}"
    );
    let deadline = Instant::now() + LOCK_WAIT_TIMEOUT;
    loop {
        let unanswered = |requests: &[&JoinHandle<Response>]| {
            assert!(
                requests.iter().all(|request| !request.is_finished()),
                "a request answered without waiting behind backend {holder}"
            );
        };
        unanswered(requests);
        let rows = server.sql(&edges);
        let waiters: Vec<i32> = rows
            .split(',')
            .filter(|pid| !pid.is_empty())
            .map(|pid| pid.parse().expect("waiter PID is an integer"))
            .collect();
        if waiters.len() == count {
            unanswered(requests);
            return waiters;
        }
        assert!(
            Instant::now() < deadline,
            "{count} backends running {fragment:?} never waited behind {holder}: {rows:?}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

pub async fn queued_behind(server: &Server<'_>, blocker: i32, requests: &[&JoinHandle<Response>]) {
    tokio::time::sleep(TURN_SETTLE).await;
    assert!(
        requests.iter().all(|request| !request.is_finished()),
        "a request answered while backend {blocker} held its library turn"
    );
    let rows = server.sql(&format!(
        "select pid from pg_stat_activity where {blocker} = any(pg_blocking_pids(pid))"
    ));
    assert!(
        rows.is_empty(),
        "a request waited in PostgreSQL behind {blocker} instead of for its library turn: {rows:?}"
    );
}

pub async fn blocked_by(
    server: &Server<'_>,
    blocker: i32,
    requests: &[&JoinHandle<Response>],
) -> i32 {
    let deadline = Instant::now() + LOCK_WAIT_TIMEOUT;
    loop {
        assert!(
            requests.iter().all(|request| !request.is_finished()),
            "a request answered without waiting behind backend {blocker}"
        );
        let rows = server.sql(&format!(
            "select pid from pg_stat_activity where {blocker} = any(pg_blocking_pids(pid))"
        ));
        if !rows.is_empty() {
            let [waiter] = rows.lines().collect::<Vec<_>>()[..] else {
                panic!("several backends wait behind {blocker}: {rows:?}");
            };
            return waiter.parse().expect("waiter PID is an integer");
        }
        assert!(
            Instant::now() < deadline,
            "no backend waited behind {blocker}"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}
