use crate::limits::MAX_LIST;

pub struct Listing {
    text: String,
    entries: usize,
}

impl Listing {
    pub fn new() -> Self {
        Self {
            text: "[".to_owned(),
            entries: 0,
        }
    }

    pub fn add(&mut self, entry: &impl serde::Serialize) {
        self.entries += 1;
        if self.text.len() > MAX_LIST {
            return;
        }
        if self.entries > 1 {
            self.text.push(',');
        }
        self.text
            .push_str(&serde_json::to_string(entry).unwrap_or_default());
    }

    pub fn entries(&self) -> usize {
        self.entries
    }

    pub fn into_text(mut self) -> Option<String> {
        (self.text.len() <= MAX_LIST).then(|| {
            self.text.push(']');
            self.text
        })
    }
}
