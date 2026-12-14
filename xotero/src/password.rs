use argon2::password_hash::{phc, PasswordHasher, PasswordVerifier};
use argon2::Argon2;

const LENGTH: std::ops::RangeInclusive<usize> = 12..=128;

pub struct Password(String);

#[derive(Debug, PartialEq)]
pub enum PasswordError {
    TooShort,
    TooLong,
}

impl std::fmt::Display for PasswordError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (start, end) = (LENGTH.start(), LENGTH.end());
        match self {
            Self::TooShort => write!(f, "the password has fewer than {start} characters"),
            Self::TooLong => write!(f, "the password has more than {end} characters"),
        }
    }
}

impl Password {
    pub fn parse(password: String) -> Result<Self, PasswordError> {
        let length = password.chars().count();
        if length < *LENGTH.start() {
            Err(PasswordError::TooShort)
        } else if length > *LENGTH.end() {
            Err(PasswordError::TooLong)
        } else {
            Ok(Self(password))
        }
    }
}

pub struct PasswordHash(String);

impl PasswordHash {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

pub fn hash(password: &Password) -> argon2::password_hash::Result<PasswordHash> {
    let hash = Argon2::default().hash_password(password.0.as_bytes())?;
    Ok(PasswordHash(hash.to_string()))
}

#[cfg_attr(
    not(test),
    expect(dead_code, reason = "the login route verifies passwords")
)]
#[derive(Debug, PartialEq)]
pub struct MalformedHash;

#[cfg_attr(
    not(test),
    expect(dead_code, reason = "the login route verifies passwords")
)]
pub fn verify(candidate: &str, stored: &str) -> Result<bool, MalformedHash> {
    let stored = phc::PasswordHash::new(stored).map_err(|_| MalformedHash)?;
    match Argon2::default().verify_password(candidate.as_bytes(), &stored) {
        Ok(()) => Ok(true),
        Err(argon2::password_hash::Error::PasswordInvalid) => Ok(false),
        Err(_) => Err(MalformedHash),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stored(password: &str) -> String {
        let password = Password::parse(password.to_owned()).unwrap();
        hash(&password).unwrap().as_str().to_owned()
    }

    #[test]
    fn length_counts_characters_from_12_to_128() {
        assert_eq!(
            Password::parse("a".repeat(11)).err(),
            Some(PasswordError::TooShort)
        );
        assert!(Password::parse("é".repeat(12)).is_ok());
        assert!(Password::parse("é".repeat(128)).is_ok());
        assert_eq!(
            Password::parse("a".repeat(129)).err(),
            Some(PasswordError::TooLong)
        );
    }

    #[test]
    fn hash_is_an_argon2id_phc_string_with_a_fresh_salt() {
        let first = stored("correct horse battery");
        assert!(first.starts_with("$argon2id$"), "{first}");
        assert_ne!(first, stored("correct horse battery"));
    }

    #[test]
    fn verify_accepts_the_right_password() {
        let stored = stored("correct horse battery");
        assert_eq!(verify("correct horse battery", &stored), Ok(true));
    }

    #[test]
    fn verify_rejects_a_wrong_password() {
        let stored = stored("correct horse battery");
        assert_eq!(verify("correct horse batterz", &stored), Ok(false));
        assert_eq!(verify("", &stored), Ok(false));
    }

    #[test]
    fn verify_reports_a_malformed_stored_hash() {
        for malformed in ["", "plaintext", "$argon2id$", "$unknown$v=1$c2FsdA$aGFzaA"] {
            assert_eq!(
                verify("correct horse battery", malformed),
                Err(MalformedHash)
            );
        }
    }
}
