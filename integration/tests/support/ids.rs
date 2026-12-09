use std::fmt;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UserId(i64);

impl UserId {
    pub const fn new(value: i64) -> Self {
        assert!(value > 0, "user IDs are positive");
        Self(value)
    }

    pub const fn get(self) -> i64 {
        self.0
    }
}

impl fmt::Display for UserId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GroupId(i64);

impl GroupId {
    pub const fn new(value: i64) -> Self {
        assert!(value > 0, "group IDs are positive");
        Self(value)
    }
}

impl fmt::Display for GroupId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LibraryId(i64);

impl LibraryId {
    pub const fn new(value: i64) -> Self {
        assert!(value > 0, "library IDs are positive");
        Self(value)
    }
}

impl fmt::Display for LibraryId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct LibraryVersion(i64);

impl LibraryVersion {
    pub const fn new(value: i64) -> Self {
        assert!(value >= 0, "library versions are not negative");
        Self(value)
    }

    pub const fn get(self) -> i64 {
        self.0
    }
}

impl fmt::Display for LibraryVersion {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0.fmt(f)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Library {
    User(UserId),
    Group(GroupId),
}

impl Library {
    pub fn path(self, rest: &str) -> String {
        match self {
            Library::User(user) => format!("/users/{user}{rest}"),
            Library::Group(group) => format!("/groups/{group}{rest}"),
        }
    }
}

const OBJECT_KEY_ALPHABET: &str = "23456789ABCDEFGHIJKLMNPQRSTUVWXYZ";

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct ObjectKey([u8; 8]);

impl ObjectKey {
    pub fn new(key: &str) -> Self {
        let bytes: [u8; 8] = key
            .as_bytes()
            .try_into()
            .unwrap_or_else(|_| panic!("object key {key:?} is not 8 characters"));
        assert!(
            bytes
                .iter()
                .all(|b| OBJECT_KEY_ALPHABET.as_bytes().contains(b)),
            "object key {key:?} uses a character outside {OBJECT_KEY_ALPHABET}"
        );
        Self(bytes)
    }
}

impl fmt::Display for ObjectKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        self.0
            .iter()
            .try_for_each(|&b| fmt::Write::write_char(f, char::from(b)))
    }
}

impl fmt::Debug for ObjectKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Display::fmt(self, f)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ApiToken(String);

impl ApiToken {
    pub fn new(token: &str) -> Self {
        assert!(
            !token.is_empty() && !token.contains(char::is_whitespace),
            "API token {token:?} must be one nonempty word"
        );
        Self(token.to_owned())
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}
