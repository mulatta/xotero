use std::time::{Duration, Instant};

use tokio::task::JoinHandle;

use super::api::Response;
use super::server::Server;
use super::services::Session;

const LOCK_WAIT_TIMEOUT: Duration = Duration::from_secs(10);

pub struct Holder {
    session: Session,
    pub pid: i32,
}

impl Holder {
    pub fn begin(server: &Server, statement: &str) -> Self {
        Self::over(server.session(), statement)
    }

    pub fn over(mut session: Session, statement: &str) -> Self {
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

    pub fn rollback(mut self) {
        self.run("rollback");
    }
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
