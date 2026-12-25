#[derive(Clone, Copy, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct Uuid([u8; 16]);

impl Uuid {
    const GROUPS: [usize; 5] = [8, 4, 4, 4, 12];

    pub fn parse(text: &str) -> Option<Self> {
        let mut bytes = [0u8; 16];
        let mut filled = 0;
        let mut parts = text.split('-');
        for length in Self::GROUPS {
            let part = parts.next().filter(|part| part.len() == length)?;
            for pair in part.as_bytes().chunks(2) {
                let [high, low] = [pair[0], pair[1]].map(|digit| match digit {
                    b'0'..=b'9' => Some(digit - b'0'),
                    b'a'..=b'f' => Some(digit - b'a' + 10),
                    _ => None,
                });
                bytes[filled] = high? << 4 | low?;
                filled += 1;
            }
        }
        parts.next().is_none().then_some(Self(bytes))
    }

    pub fn bytes(self) -> [u8; 16] {
        self.0
    }
}

impl std::fmt::Display for Uuid {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let mut bytes = self.0.iter();
        for (index, length) in Self::GROUPS.into_iter().enumerate() {
            if index > 0 {
                formatter.write_str("-")?;
            }
            for byte in bytes.by_ref().take(length / 2) {
                write!(formatter, "{byte:02x}")?;
            }
        }
        Ok(())
    }
}

impl serde::Serialize for Uuid {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_str(self)
    }
}

impl<'de> serde::Deserialize<'de> for Uuid {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = <String as serde::Deserialize>::deserialize(deserializer)?;
        Self::parse(&text).ok_or_else(|| serde::de::Error::custom("lowercase UUID required"))
    }
}

impl sqlx::Type<sqlx::Postgres> for Uuid {
    fn type_info() -> sqlx::postgres::PgTypeInfo {
        sqlx::postgres::PgTypeInfo::with_oid(sqlx::postgres::types::Oid(2950))
    }
}

impl sqlx::postgres::PgHasArrayType for Uuid {
    fn array_type_info() -> sqlx::postgres::PgTypeInfo {
        sqlx::postgres::PgTypeInfo::with_oid(sqlx::postgres::types::Oid(2951))
    }
}

impl sqlx::Encode<'_, sqlx::Postgres> for Uuid {
    fn encode_by_ref(
        &self,
        buffer: &mut sqlx::postgres::PgArgumentBuffer,
    ) -> Result<sqlx::encode::IsNull, sqlx::error::BoxDynError> {
        buffer.extend_from_slice(&self.0);
        Ok(sqlx::encode::IsNull::No)
    }
}

impl<'r> sqlx::Decode<'r, sqlx::Postgres> for Uuid {
    fn decode(value: sqlx::postgres::PgValueRef<'r>) -> Result<Self, sqlx::error::BoxDynError> {
        match value.format() {
            sqlx::postgres::PgValueFormat::Binary => Ok(Self(value.as_bytes()?.try_into()?)),
            sqlx::postgres::PgValueFormat::Text => {
                Self::parse(value.as_str()?).ok_or_else(|| "malformed uuid".into())
            }
        }
    }
}

macro_rules! id {
    ($name:ident) => {
        #[derive(
            Clone,
            Copy,
            Debug,
            Eq,
            Hash,
            Ord,
            PartialEq,
            PartialOrd,
            serde::Serialize,
            serde::Deserialize,
            sqlx::Type,
        )]
        #[cfg_attr(test, derive(ts_rs::TS), ts(type = "string"))]
        #[serde(transparent)]
        #[sqlx(transparent)]
        pub struct $name(Uuid);

        impl $name {
            pub fn parse(text: &str) -> Option<Self> {
                Uuid::parse(text).map(Self)
            }
        }

        impl std::fmt::Display for $name {
            fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                self.0.fmt(formatter)
            }
        }
    };
}

id!(LibraryId);
id!(UserId);
id!(ApiKeyId);
id!(GroupId);
id!(SessionId);
id!(RecordId);
id!(CommandId);
id!(Epoch);
id!(UploadId);

impl UploadId {
    pub fn uuid(self) -> Uuid {
        self.0
    }
}

#[derive(Clone, Debug, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct Digest(String);

impl Digest {
    pub fn parse(text: &str) -> Option<Self> {
        (text.len() == 64 && text.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
            .then(|| Self(text.to_owned()))
    }

    pub fn key(&self) -> &str {
        &self.0
    }

    pub fn base64(&self) -> String {
        let nibble = |digit: u8| match digit {
            b'0'..=b'9' => digit - b'0',
            _ => digit - b'a' + 10,
        };
        let bytes: Vec<u8> = self
            .0
            .as_bytes()
            .chunks(2)
            .map(|pair| nibble(pair[0]) << 4 | nibble(pair[1]))
            .collect();
        base64(&bytes)
    }
}

pub fn base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let bits = chunk.iter().enumerate().fold(0u32, |bits, (index, byte)| {
            bits | u32::from(*byte) << (16 - 8 * index)
        });
        for index in 0..4 {
            encoded.push(if index <= chunk.len() {
                char::from(ALPHABET[(bits >> (18 - 6 * index) & 63) as usize])
            } else {
                '='
            });
        }
    }
    encoded
}

impl RecordId {
    pub fn of_library(library: LibraryId) -> Self {
        Self(library.0)
    }

    pub fn uuid(self) -> Uuid {
        self.0
    }
}

impl CommandId {
    pub fn uuid(self) -> Uuid {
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
        let mut bytes = [0u8; 32];
        getrandom::fill(&mut bytes).map_err(std::io::Error::other)?;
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

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize, sqlx::Type)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "text", rename_all = "lowercase")]
pub enum Role {
    Owner,
    Admin,
    Member,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LibraryAccess {
    pub library_id: LibraryId,
    pub head: i64,
    pub group_id: Option<GroupId>,
    pub role: Option<Role>,
    pub write: bool,
    pub files: bool,
    pub file_write: bool,
}

impl LibraryAccess {
    pub fn allows(&self, needs: crate::http::routes::Needs) -> bool {
        use crate::http::routes::Needs;
        match needs {
            Needs::Reach | Needs::Commands => true,
            Needs::Files => self.files,
            Needs::WriteFiles => self.file_write,
            Needs::Nothing
            | Needs::SignedIn
            | Needs::Member
            | Needs::Manager
            | Needs::Owner
            | Needs::OwnerOrSelf => false,
        }
    }
}

#[derive(Clone)]
pub struct RequestContext {
    pub principal: Principal,
    pub api_key_id: Option<ApiKeyId>,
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

#[derive(Clone, Copy, Debug, Eq, PartialEq, serde::Serialize, serde::Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct KeyLibrary {
    pub library: LibraryId,
    pub write: bool,
    pub files: bool,
}

#[derive(serde::Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct CreateKey {
    #[serde(deserialize_with = "admin_text")]
    pub name: String,
    pub libraries: Vec<KeyLibrary>,
    #[serde(default, rename = "expiresAt")]
    #[cfg_attr(test, ts(as = "Option<String>", optional = nullable))]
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
        let mut libraries = std::collections::BTreeSet::new();
        !matches!(self.expiry, KeyExpiry::At(at) if at <= now)
            && self.name.len() <= 255
            && self
                .libraries
                .iter()
                .all(|scope| libraries.insert(scope.library))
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
    ListMembers,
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
            Self::ListMembers => "groups.list-members",
            Self::Create => "groups.create",
            Self::Update => "groups.update",
            Self::Delete => "groups.delete",
            Self::SetMember => "groups.set-member",
            Self::RemoveMember => "groups.remove-member",
            Self::TransferOwner => "groups.transfer-owner",
        }
    }

    pub fn mutation(self) -> bool {
        !matches!(self, Self::List | Self::Read | Self::ListMembers)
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
    pub needs: crate::http::routes::Needs,
    pub id: Option<GroupId>,
    pub created: Option<GroupId>,
    pub owner: Option<UserId>,
    pub member: Option<UserId>,
    pub role: Option<GroupRole>,
    pub expected: Option<i64>,
}

#[cfg(test)]
mod tests {
    use super::{
        AccessToken, AuthorizationCode, CodeChallenge, CodeVerifier, InvitationToken, RefreshToken,
        UserId, Uuid,
    };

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
    fn an_id_is_the_canonical_lowercase_text_of_a_uuid() {
        let text = "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
        assert_eq!(Uuid::parse(text).unwrap().to_string(), text);
        assert_eq!(UserId::parse(text).unwrap().to_string(), text);
        assert_eq!(
            serde_json::to_string(&UserId::parse(text).unwrap()).unwrap(),
            format!("\"{text}\"")
        );
        assert_eq!(
            serde_json::from_str::<UserId>(&format!("\"{text}\"")).unwrap(),
            UserId::parse(text).unwrap()
        );
        for refused in [
            "",
            "1",
            "0193A1B2-C3D4-7E5F-8A9B-0C1D2E3F4A5B",
            "0193a1b2c3d47e5f8a9b0c1d2e3f4a5b",
            "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5",
            "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b0",
            "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b-",
            "0193a1b2-c3d4-7e5f-8a9b0-c1d2e3f4a5b",
            "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5g",
            "{0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b}",
        ] {
            assert!(Uuid::parse(refused).is_none(), "{refused}");
        }
        assert!(
            Uuid::parse("0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b").unwrap()
                < Uuid::parse("0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c").unwrap()
        );
    }
}
