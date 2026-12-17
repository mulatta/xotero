#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct LibraryId(i64);

impl LibraryId {
    pub fn new(value: i64) -> Option<Self> {
        (value > 0).then_some(Self(value))
    }

    pub fn get(self) -> i64 {
        self.0
    }
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct UserId(i64);

impl UserId {
    pub fn new(value: i64) -> Option<Self> {
        (value > 0).then_some(Self(value))
    }

    pub fn get(self) -> i64 {
        self.0
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ApiKeyId(i64);

impl ApiKeyId {
    pub fn new(value: i64) -> Option<Self> {
        (value > 0).then_some(Self(value))
    }

    pub fn get(self) -> i64 {
        self.0
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct GroupId(i64);

impl GroupId {
    pub fn new(value: i64) -> Option<Self> {
        (value > 0).then_some(Self(value))
    }

    pub fn get(self) -> i64 {
        self.0
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SessionId(i64);

impl SessionId {
    pub fn new(value: i64) -> Option<Self> {
        (value > 0).then_some(Self(value))
    }

    pub fn get(self) -> i64 {
        self.0
    }
}

pub trait TokenKind {
    const PREFIX: &'static str;
}

pub enum Access {}

impl TokenKind for Access {
    const PREFIX: &'static str = "xoa";
}

pub enum Refresh {}

impl TokenKind for Refresh {
    const PREFIX: &'static str = "xor";
}

pub enum Invitation {}

impl TokenKind for Invitation {
    const PREFIX: &'static str = "xoi";
}

pub enum Code {}

impl TokenKind for Code {
    const PREFIX: &'static str = "xoc";
}

pub enum Device {}

impl TokenKind for Device {
    const PREFIX: &'static str = "xod";
}

pub struct Token<K>(String, std::marker::PhantomData<K>);

pub type AccessToken = Token<Access>;
pub type RefreshToken = Token<Refresh>;
pub type InvitationToken = Token<Invitation>;
pub type AuthorizationCode = Token<Code>;
pub type DeviceToken = Token<Device>;

impl<K: TokenKind> Token<K> {
    pub fn issue() -> std::io::Result<Self> {
        use std::io::Read;
        let mut bytes = [0u8; 32];
        std::fs::File::open("/dev/urandom")?.read_exact(&mut bytes)?;
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        Ok(Self(
            format!("{}{hex}", K::PREFIX),
            std::marker::PhantomData,
        ))
    }

    pub fn parse(value: &str) -> Option<Self> {
        let hex = value.strip_prefix(K::PREFIX)?;
        (hex.len() == 64 && hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
            .then(|| Self(value.to_owned(), std::marker::PhantomData))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn digest(&self) -> [u8; 32] {
        use sha2::Digest;
        sha2::Sha256::digest(self.0.as_bytes()).into()
    }
}

const BASE64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CodeChallenge(String);

impl CodeChallenge {
    pub fn parse(value: &str) -> Option<Self> {
        let canonical_last = b"AEIMQUYcgkosw048";
        (value.len() == 43
            && value.bytes().all(|b| BASE64URL.contains(&b))
            && value
                .bytes()
                .last()
                .is_some_and(|b| canonical_last.contains(&b)))
        .then(|| Self(value.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

pub struct CodeVerifier(String);

impl CodeVerifier {
    pub fn parse(value: &str) -> Option<Self> {
        ((43..=128).contains(&value.len())
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._~".contains(&b)))
        .then(|| Self(value.to_owned()))
    }

    pub fn challenge(&self) -> CodeChallenge {
        use sha2::Digest;
        let digest = sha2::Sha256::digest(self.0.as_bytes());
        let mut encoded = String::with_capacity(43);
        for chunk in digest.chunks(3) {
            let bits = chunk
                .iter()
                .enumerate()
                .fold(0u32, |bits, (i, b)| bits | u32::from(*b) << (16 - 8 * i));
            for i in 0..=chunk.len() {
                encoded.push(char::from(BASE64URL[(bits >> (18 - 6 * i)) as usize & 63]));
            }
        }
        CodeChallenge(encoded)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Principal {
    pub user_id: UserId,
    pub username: String,
    pub display_name: String,
    pub library_id: LibraryId,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Permissions {
    pub library: bool,
    pub notes: bool,
    pub write: bool,
    pub files: bool,
}

impl Permissions {
    pub const FULL: Self = Self {
        library: true,
        notes: true,
        write: true,
        files: true,
    };

    pub fn recovery(write: bool) -> Self {
        Self {
            library: true,
            notes: true,
            write,
            files: true,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LibraryAccess {
    pub library_id: LibraryId,
    pub group_id: Option<GroupId>,
    pub permissions: Permissions,
    pub is_admin: bool,
    pub file_write: bool,
}

#[derive(Clone)]
pub struct RequestContext {
    pub credential: RequestCredential,
    pub principal: Principal,
    pub permissions: Permissions,
    pub api_key_id: Option<ApiKeyId>,
}

#[derive(Clone)]
pub enum RequestCredential {
    ApiKey(String),
    Session(SessionId),
}

#[derive(Clone, Copy)]
pub enum KeyAction {
    List,
    Create,
    Revoke,
}

impl KeyAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::List => "keys.list",
            Self::Create => "keys.create",
            Self::Revoke => "keys.revoke",
        }
    }
}

#[derive(Clone, Copy, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GroupPermissions {
    pub library: bool,
    pub write: bool,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct IndividualGroupScope {
    #[serde(rename = "groupID")]
    pub group_id: i64,
    pub library: bool,
    pub write: bool,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GroupScopes {
    pub all: GroupPermissions,
    pub individual: Vec<IndividualGroupScope>,
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KeyScopes {
    pub user: Permissions,
    pub groups: GroupScopes,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateKey {
    #[serde(deserialize_with = "admin_text")]
    pub name: String,
    pub access: KeyScopes,
    #[serde(default, rename = "expiresAt")]
    pub expiry: KeyExpiry,
}

pub const KEY_LIFETIME: time::Duration = time::Duration::days(7);

#[derive(Clone, Copy, Default)]
pub enum KeyExpiry {
    #[default]
    Standard,
    Never,
    At(time::OffsetDateTime),
}

impl KeyExpiry {
    pub fn resolve(self, now: time::OffsetDateTime) -> Option<time::OffsetDateTime> {
        match self {
            Self::Standard => Some(now + KEY_LIFETIME),
            Self::Never => None,
            Self::At(at) => Some(at),
        }
    }
}

impl<'de> serde::Deserialize<'de> for KeyExpiry {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        match <Option<String> as serde::Deserialize>::deserialize(deserializer)? {
            None => Ok(Self::Never),
            Some(text) => {
                time::OffsetDateTime::parse(&text, &time::format_description::well_known::Rfc3339)
                    .map(Self::At)
                    .map_err(serde::de::Error::custom)
            }
        }
    }
}

impl CreateKey {
    pub fn valid(&self, now: time::OffsetDateTime) -> bool {
        let user = self.access.user;
        let groups = &self.access.groups;
        let mut ids = std::collections::BTreeSet::new();
        !matches!(self.expiry, KeyExpiry::At(at) if at <= now)
            && self.name.len() <= 255
            && (user.library || !(user.notes || user.write || user.files))
            && (groups.all.library || !groups.all.write)
            && groups.individual.iter().all(|group| {
                group.group_id > 0 && (group.library || !group.write) && ids.insert(group.group_id)
            })
    }
}

#[derive(Clone, Copy)]
pub enum AdminAction {
    List,
    Update,
    Role,
    Link,
    Unlink,
}

impl AdminAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::List => "admin.users",
            Self::Update => "admin.update-user",
            Self::Role => "admin.set-role",
            Self::Link => "admin.link-identity",
            Self::Unlink => "authority.unlink-identity",
        }
    }
}

pub struct NewAccount {
    pub username: String,
    pub display_name: String,
    pub password: crate::password::PasswordHash,
    pub identity: Option<ExternalIdentity>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct UpdateUser {
    #[serde(default, deserialize_with = "optional_admin_text")]
    pub display_name: Option<String>,
    #[serde(default, deserialize_with = "optional_bool")]
    pub disabled: Option<bool>,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SetInstanceAdmin {
    pub enabled: bool,
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ExternalIdentity {
    #[serde(deserialize_with = "admin_text")]
    pub issuer: String,
    #[serde(deserialize_with = "admin_text")]
    pub subject: String,
}

fn admin_text<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = <String as serde::Deserialize>::deserialize(deserializer)?;
    if value.trim().is_empty() || value.contains('\0') {
        return Err(serde::de::Error::custom("nonempty text required"));
    }
    Ok(value)
}

fn optional_admin_text<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    admin_text(deserializer).map(Some)
}

fn optional_bool<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<bool>, D::Error> {
    <bool as serde::Deserialize>::deserialize(deserializer).map(Some)
}

#[derive(Clone)]
pub struct AdminAudit {
    pub request_id: String,
    pub actor: Option<UserId>,
    pub subject: Option<UserId>,
}

#[derive(Clone, Copy)]
pub enum GroupAction {
    List,
    Read,
    Create,
    Update,
    Delete,
    SetMember,
    RemoveMember,
    TransferOwner,
}

impl GroupAction {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::List => "groups.list",
            Self::Read => "groups.read",
            Self::Create => "groups.create",
            Self::Update => "groups.update",
            Self::Delete => "groups.delete",
            Self::SetMember => "groups.set-member",
            Self::RemoveMember => "groups.remove-member",
            Self::TransferOwner => "groups.transfer-owner",
        }
    }

    pub fn mutation(self) -> bool {
        !matches!(self, Self::List | Self::Read)
    }
}

#[derive(Clone, Copy, serde::Deserialize)]
#[serde(try_from = "String")]
pub enum GroupRole {
    Member,
    Admin,
}

impl TryFrom<String> for GroupRole {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        match value.as_str() {
            "member" => Ok(Self::Member),
            "admin" => Ok(Self::Admin),
            _ => Err("member or admin string required"),
        }
    }
}

impl GroupRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Member => "member",
            Self::Admin => "admin",
        }
    }
}

#[derive(Default, serde::Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct GroupChanges {
    #[serde(default, deserialize_with = "optional_admin_text")]
    pub name: Option<String>,
    #[serde(default, deserialize_with = "group_text")]
    pub description: Option<String>,
    #[serde(default, deserialize_with = "group_text")]
    pub url: Option<String>,
    #[serde(default, deserialize_with = "optional_admin_text")]
    pub library_editing: Option<String>,
    #[serde(default, deserialize_with = "optional_admin_text")]
    pub file_editing: Option<String>,
}

fn group_text<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    let value = <String as serde::Deserialize>::deserialize(deserializer)?;
    if value.contains('\0') {
        return Err(serde::de::Error::custom("invalid text"));
    }
    Ok(Some(value))
}

impl GroupChanges {
    pub fn valid(&self) -> bool {
        self.name.as_ref().is_none_or(|name| name.len() <= 255)
            && self
                .description
                .as_ref()
                .is_none_or(|text| text.chars().count() <= 1024)
            && self.url.as_ref().is_none_or(|text| text.len() <= 2048)
            && self
                .library_editing
                .as_deref()
                .is_none_or(|value| matches!(value, "members" | "admins"))
            && self
                .file_editing
                .as_deref()
                .is_none_or(|value| matches!(value, "members" | "admins" | "none"))
            && (self.name.is_some()
                || self.description.is_some()
                || self.url.is_some()
                || self.library_editing.is_some()
                || self.file_editing.is_some())
    }
}

#[derive(Clone, Copy)]
pub struct GroupTarget {
    pub admin: bool,
    pub action: GroupAction,
    pub id: Option<GroupId>,
    pub owner: Option<UserId>,
    pub member: Option<UserId>,
    pub role: Option<GroupRole>,
    pub expected: Option<i64>,
}

#[derive(Debug, PartialEq)]
pub enum Capped<T, const CAP: usize> {
    Within(T),
    Over,
}

impl<T, const CAP: usize> Capped<T, CAP> {
    pub fn map<U>(self, f: impl FnOnce(T) -> U) -> Capped<U, CAP> {
        match self {
            Self::Within(batch) => Capped::Within(f(batch)),
            Self::Over => Capped::Over,
        }
    }
}

impl<'de, T: serde::Deserialize<'de>, const CAP: usize> serde::Deserialize<'de>
    for Capped<Vec<T>, CAP>
{
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Elements<T, const CAP: usize>(std::marker::PhantomData<T>);

        impl<'de, T: serde::Deserialize<'de>, const CAP: usize> serde::de::Visitor<'de>
            for Elements<T, CAP>
        {
            type Value = Capped<Vec<T>, CAP>;

            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("an array")
            }

            fn visit_seq<A: serde::de::SeqAccess<'de>>(
                self,
                mut seq: A,
            ) -> Result<Self::Value, A::Error> {
                let mut elements = Vec::with_capacity(seq.size_hint().unwrap_or(0).min(CAP));
                while elements.len() < CAP {
                    match seq.next_element()? {
                        Some(element) => elements.push(element),
                        None => return Ok(Capped::Within(elements)),
                    }
                }
                if seq.next_element::<serde::de::IgnoredAny>()?.is_none() {
                    return Ok(Capped::Within(elements));
                }
                drop(elements);
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(Capped::Over)
            }
        }

        deserializer.deserialize_seq(Elements(std::marker::PhantomData))
    }
}

impl<'de, const CAP: usize> serde::Deserialize<'de>
    for Capped<serde_json::Map<String, serde_json::Value>, CAP>
{
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Entries<const CAP: usize>;

        impl<'de, const CAP: usize> serde::de::Visitor<'de> for Entries<CAP> {
            type Value = Capped<serde_json::Map<String, serde_json::Value>, CAP>;

            fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                formatter.write_str("an object")
            }

            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut map: A,
            ) -> Result<Self::Value, A::Error> {
                let mut entries = serde_json::Map::new();
                while let Some(key) = map.next_key::<String>()? {
                    if entries.len() == CAP && !entries.contains_key(&key) {
                        drop(entries);
                        map.next_value::<serde::de::IgnoredAny>()?;
                        while map
                            .next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?
                            .is_some()
                        {}
                        return Ok(Capped::Over);
                    }
                    entries.insert(key, map.next_value()?);
                }
                Ok(Capped::Within(entries))
            }
        }

        deserializer.deserialize_map(Entries)
    }
}

#[cfg(test)]
mod tests {
    use super::{
        AccessToken, ApiKeyId, AuthorizationCode, Capped, CodeChallenge, CodeVerifier, GroupId,
        InvitationToken, LibraryId, Permissions, RefreshToken, UserId,
    };
    use serde_json::{json, Map, Value};

    #[test]
    fn a_capped_array_keeps_up_to_its_cap_and_refuses_past_it() {
        let within: Capped<Vec<Value>, 2> = serde_json::from_str("[1, {\"a\": 2}]").unwrap();
        assert_eq!(within, Capped::Within(vec![json!(1), json!({"a": 2})]));
        let empty: Capped<Vec<Value>, 2> = serde_json::from_str("[]").unwrap();
        assert_eq!(empty, Capped::Within(vec![]));
        let over: Capped<Vec<Value>, 2> =
            serde_json::from_str("[1, 2, [3, {\"b\": [4]}], 5]").unwrap();
        assert_eq!(over, Capped::Over);
        assert!(serde_json::from_str::<Capped<Vec<Value>, 2>>("[1, 2, 3, x]").is_err());
        assert!(serde_json::from_str::<Capped<Vec<Value>, 2>>("[1, 2, 3").is_err());
        assert!(serde_json::from_str::<Capped<Vec<Value>, 2>>("[1, 2, 3] x").is_err());
        assert!(serde_json::from_str::<Capped<Vec<Value>, 2>>("{}").is_err());
    }

    #[test]
    fn a_capped_object_counts_distinct_keys() {
        let within: Capped<Map<String, Value>, 2> =
            serde_json::from_str("{\"a\": 1, \"b\": 2, \"a\": 3}").unwrap();
        let mut expected = Map::new();
        expected.insert("a".into(), json!(3));
        expected.insert("b".into(), json!(2));
        assert_eq!(within, Capped::Within(expected));
        let over: Capped<Map<String, Value>, 2> =
            serde_json::from_str("{\"a\": 1, \"b\": 2, \"c\": {\"d\": [3]}, \"e\": 4}").unwrap();
        assert_eq!(over, Capped::Over);
        assert!(serde_json::from_str::<Capped<Map<String, Value>, 2>>(
            "{\"a\": 1, \"b\": 2, \"c\": 3, \"e\": x}"
        )
        .is_err());
        assert!(serde_json::from_str::<Capped<Map<String, Value>, 2>>("[]").is_err());
    }

    #[test]
    fn session_tokens_carry_their_kind_and_256_random_bits() {
        let access = AccessToken::issue().unwrap();
        let refresh = RefreshToken::issue().unwrap();
        assert!(access.as_str().starts_with("xoa"));
        assert!(refresh.as_str().starts_with("xor"));
        assert_eq!(access.as_str().len(), 67);
        assert!(access.as_str().bytes().all(|b| b.is_ascii_alphanumeric()));
        assert_ne!(access.as_str(), AccessToken::issue().unwrap().as_str());
        assert!(AccessToken::parse(access.as_str()).is_some());
        assert!(RefreshToken::parse(access.as_str()).is_none());
        assert!(AccessToken::parse(refresh.as_str()).is_none());
        let invitation = InvitationToken::issue().unwrap();
        assert!(invitation.as_str().starts_with("xoi"));
        assert!(InvitationToken::parse(invitation.as_str()).is_some());
        assert!(InvitationToken::parse(refresh.as_str()).is_none());
        assert!(RefreshToken::parse(invitation.as_str()).is_none());
        let code = AuthorizationCode::issue().unwrap();
        assert!(code.as_str().starts_with("xoc"));
        assert!(AuthorizationCode::parse(code.as_str()).is_some());
        assert!(AuthorizationCode::parse(access.as_str()).is_none());
    }

    #[test]
    fn a_verifier_derives_the_s256_challenge_of_rfc_7636() {
        let verifier = CodeVerifier::parse("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk").unwrap();
        assert_eq!(
            verifier.challenge(),
            CodeChallenge::parse("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM").unwrap()
        );
        for refused in [
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cN",
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-c",
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-c=",
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw+cM",
        ] {
            assert!(CodeChallenge::parse(refused).is_none(), "{refused}");
        }
        for refused in [
            "a".repeat(42),
            "a".repeat(129),
            format!("{}!", "a".repeat(42)),
        ] {
            assert!(CodeVerifier::parse(&refused).is_none(), "{refused}");
        }
        assert!(CodeVerifier::parse(&"~".repeat(128)).is_some());
    }

    #[test]
    fn session_tokens_parse_only_lowercase_hex_of_the_issued_length() {
        let hex = "0123456789abcdef".repeat(4);
        assert!(RefreshToken::parse(&format!("xor{hex}")).is_some());
        for refused in [
            String::new(),
            hex.clone(),
            format!("xor{}", &hex[1..]),
            format!("xor{hex}0"),
            format!("xor{}", hex.to_uppercase()),
            format!("XOR{hex}"),
            format!("xor{}g", &hex[1..]),
        ] {
            assert!(RefreshToken::parse(&refused).is_none(), "{refused}");
        }
    }

    #[test]
    fn database_ids_are_positive() {
        assert_eq!(LibraryId::new(1).map(LibraryId::get), Some(1));
        assert_eq!(LibraryId::new(0), None);
        assert_eq!(LibraryId::new(-1), None);
        assert_eq!(UserId::new(1).map(UserId::get), Some(1));
        assert_eq!(UserId::new(0), None);
        assert_eq!(UserId::new(-1), None);
        assert_eq!(ApiKeyId::new(1).map(ApiKeyId::get), Some(1));
        assert_eq!(ApiKeyId::new(0), None);
        assert_eq!(GroupId::new(1).map(GroupId::get), Some(1));
        assert_eq!(GroupId::new(0), None);
    }

    #[test]
    fn recovery_keys_preserve_legacy_read_scope() {
        assert_eq!(
            Permissions::recovery(false),
            Permissions {
                library: true,
                notes: true,
                write: false,
                files: true,
            }
        );
    }
}
