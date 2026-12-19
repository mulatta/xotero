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
