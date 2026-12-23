use std::fs;

pub struct Resident(u32);

impl Resident {
    pub fn of(pid: u32) -> Self {
        Self(pid)
    }

    fn read(&self, name: &str) -> usize {
        let path = format!("/proc/{}/status", self.0);
        let status = fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
        status
            .lines()
            .find_map(|line| line.strip_prefix(name)?.strip_suffix(" kB"))
            .and_then(|kib| kib.trim().parse::<usize>().ok())
            .unwrap_or_else(|| panic!("no {name} in {path}"))
            * 1024
    }

    pub fn now(&self) -> usize {
        self.read("VmRSS:")
    }

    pub fn peak(&self) -> usize {
        self.read("VmHWM:")
    }

    pub fn forget_peak(&self) {
        let path = format!("/proc/{}/clear_refs", self.0);
        fs::write(&path, "5").unwrap_or_else(|error| panic!("{path}: {error}"));
    }
}
