use std::fmt;

const ALPHABET: &[u8] = b"23456789ABCDEFGHIJKLMNPQRSTUVWXYZ";

/// The form `Zotero_ID::isValidKey` and the client require of an object key.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ObjectKey([u8; 8]);

impl ObjectKey {
    pub fn parse(key: &str) -> Option<Self> {
        let bytes: [u8; 8] = key.as_bytes().try_into().ok()?;
        bytes
            .iter()
            .all(|byte| ALPHABET.contains(byte))
            .then_some(Self(bytes))
    }

    pub fn as_str(&self) -> &str {
        std::str::from_utf8(&self.0).expect("an object key is ASCII")
    }
}

impl fmt::Display for ObjectKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_eight_characters_of_the_key_alphabet() {
        for key in ["ABCD2345", "23456789", "ZZZZZZZZ", "NPQRSTUV"] {
            assert_eq!(
                ObjectKey::parse(key).map(|k| k.to_string()),
                Some(key.into())
            );
        }
    }

    #[test]
    fn refuses_any_other_string() {
        for key in [
            "",
            "ABCD234",
            "ABCD23456",
            "abcd2345",
            "ABCD0345",
            "ABCD1345",
            "ABCDO345",
            "ABCD 345",
            "ABCD-345",
            "ABCDÉ34",
            " ABCD2345",
        ] {
            assert_eq!(ObjectKey::parse(key), None, "{key:?}");
        }
    }
}
