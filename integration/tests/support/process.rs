use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus, Stdio};
use std::time::{Duration, Instant};

pub struct Process {
    child: Child,
    log: PathBuf,
    offset: u64,
}

#[derive(Debug)]
pub enum NotReady {
    Exited(ExitStatus),
    TimedOut,
}

pub struct Exit {
    pub status: ExitStatus,
    pub log: String,
}

pub enum Probe<'a> {
    Log(&'a str),
    HttpAfterLog {
        url: &'a str,
        marker: &'a str,
        endpoint: &'a str,
    },
}

impl Process {
    pub fn spawn(command: &mut Command, log: &Path) -> Process {
        let file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(log)
            .unwrap_or_else(|error| panic!("open {}: {error}", log.display()));
        let offset = file.metadata().expect("log metadata").len();
        let child = command
            .stdin(Stdio::null())
            .stdout(file.try_clone().expect("duplicate log handle"))
            .stderr(file)
            .process_group(0)
            .spawn()
            .unwrap_or_else(|error| panic!("spawn {command:?}: {error}"));
        Process {
            child,
            log: log.to_owned(),
            offset,
        }
    }

    pub fn log(&self) -> String {
        String::from_utf8_lossy(&self.log_bytes()).into_owned()
    }

    pub fn log_bytes(&self) -> Vec<u8> {
        let mut bytes = Vec::new();
        if let Ok(mut file) = File::open(&self.log) {
            let _ = file.seek(SeekFrom::Start(self.offset));
            let _ = file.read_to_end(&mut bytes);
        }
        bytes
    }

    pub fn exited(&mut self) -> Option<ExitStatus> {
        self.child.try_wait().expect("poll child")
    }

    pub async fn ready(&mut self, probe: Probe<'_>, timeout: Duration) -> Result<(), NotReady> {
        let http = reqwest::Client::new();
        let deadline = Instant::now() + timeout;
        loop {
            let passed = match probe {
                Probe::Log(needle) => self.log().contains(needle),
                Probe::HttpAfterLog {
                    url,
                    marker,
                    endpoint,
                } => {
                    self.log()
                        .lines()
                        .any(|line| line.contains(marker) && line.contains(endpoint))
                        && http
                            .get(url)
                            .send()
                            .await
                            .is_ok_and(|response| response.status().is_success())
                }
            };
            if let Some(status) = self.exited() {
                return Err(NotReady::Exited(status));
            }
            if passed {
                return Ok(());
            }
            if Instant::now() > deadline {
                return Err(NotReady::TimedOut);
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    pub async fn wait(&mut self, timeout: Duration) -> Option<ExitStatus> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(status) = self.exited() {
                return Some(status);
            }
            if Instant::now() > deadline {
                return None;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    pub async fn terminate(mut self) -> Exit {
        self.signal(libc::SIGTERM);
        let status = self
            .wait(Duration::from_secs(30))
            .await
            .unwrap_or_else(|| panic!("{} ignored SIGTERM for 30 s", self.log.display()));
        Exit {
            status,
            log: self.log(),
        }
    }

    pub async fn kill_and_wait(mut self) -> ExitStatus {
        self.signal(libc::SIGKILL);
        self.wait(Duration::from_secs(30))
            .await
            .unwrap_or_else(|| panic!("{} survived SIGKILL for 30 s", self.log.display()))
    }

    pub fn kill(&self) {
        self.signal(libc::SIGKILL);
        let pid = libc::pid_t::try_from(self.child.id()).expect("pid fits pid_t");
        unsafe { libc::waitpid(pid, std::ptr::null_mut(), 0) };
    }

    fn signal(&self, signal: libc::c_int) {
        let group = libc::pid_t::try_from(self.child.id()).expect("pid fits pid_t");
        unsafe { libc::kill(-group, signal) };
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        if std::thread::panicking() {
            eprintln!("--- {} ---\n{}", self.log.display(), self.log());
        }
        self.signal(libc::SIGKILL);
        let _ = self.child.wait();
    }
}
