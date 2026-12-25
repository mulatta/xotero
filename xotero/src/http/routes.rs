use crate::limits::{
    KIB, MAX_BATCH, MAX_EXPORT, MAX_FILE_TEXT, MAX_FORM, MAX_IDENTIFIER, MAX_IMPORT,
    MAX_PASSWORD_CHANGE, MIB,
};

pub const CLIENT_HEADER: &str = "xotero-client";
pub const OLDEST_CLIENT: u32 = 1;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Method {
    Get,
    Post,
    Put,
    Patch,
    Delete,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Caller {
    Open,
    Either,
    Session,
    Admin,
    OwnKey,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Needs {
    Nothing,
    SignedIn,
    Reach,
    Files,
    Commands,
    WriteFiles,
    Member,
    Manager,
    Owner,
    OwnerOrSelf,
}

impl Needs {
    pub const fn in_library(self) -> bool {
        matches!(
            self,
            Self::Reach | Self::Files | Self::Commands | Self::WriteFiles
        )
    }

    pub const fn writes(self) -> bool {
        matches!(self, Self::Commands | Self::WriteFiles)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Work {
    Nothing,
    Small,
    List,
    Password,
    Commands,
    Page,
    Note,
    Text,
    Search,
    Export,
    Lookup,
    Convert,
}

impl Work {
    pub const fn reserve(self) -> usize {
        match self {
            Self::Nothing => 0,
            Self::Small => 2 * MIB,
            Self::List => 6 * MIB,
            Self::Password => 20 * MIB,
            Self::Commands => 64 * MIB,
            Self::Page => 24 * MIB,
            Self::Note => 38 * MIB,
            Self::Text => 4 * MIB,
            Self::Search => MIB,
            Self::Export => 28 * MIB,
            Self::Lookup => 20 * MIB,
            Self::Convert => 72 * MIB,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Origins {
    Own,
    Any,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Id {
    Live,
    Ready,
    Login,
    Refresh,
    Logout,
    Token,
    AcceptPage,
    Accept,
    AuthorizePage,
    Authorize,
    Style,
    AcceptScript,
    AccountScript,
    AccountPage,
    Libraries,
    Commands,
    Changes,
    NoteText,
    AskUpload,
    FinishUpload,
    Download,
    FileText,
    Search,
    Export,
    Lookup,
    Convert,
    Sessions,
    EndSession,
    WithdrawCopyOrder,
    Password,
    ChangePassword,
    Keys,
    CreateKey,
    RevokeOwnKey,
    RevokeKey,
    Groups,
    CreateGroup,
    Group,
    ChangeGroup,
    DeleteGroup,
    Members,
    SetMember,
    RemoveMember,
    HandOver,
    AdminGroups,
    AdminCreateGroup,
    AdminGroup,
    AdminChangeGroup,
    AdminDeleteGroup,
    AdminSetMember,
    AdminRemoveMember,
    AdminHandOver,
    AdminUsers,
    AdminChangeUser,
    AdminSetAdministrator,
    AdminLinkIdentity,
    AdminUnlinkIdentity,
    AdminKeys,
    AdminRevokeKey,
}

#[derive(Clone, Copy, Debug)]
pub struct Route {
    pub id: Id,
    pub method: Method,
    pub path: &'static str,
    pub caller: Caller,
    pub needs: Needs,
    pub body: usize,
    pub work: Work,
    pub client: bool,
    pub origins: Origins,
}

impl Route {
    const fn called(mut self) -> Self {
        self.client = true;
        self
    }

    const fn any_origin(mut self) -> Self {
        self.origins = Origins::Any;
        self
    }
}

const fn open(id: Id, method: Method, path: &'static str, body: usize, work: Work) -> Route {
    Route {
        id,
        method,
        path,
        caller: Caller::Open,
        needs: Needs::Nothing,
        body,
        work,
        client: false,
        origins: Origins::Own,
    }
}

const fn data(
    id: Id,
    method: Method,
    path: &'static str,
    needs: Needs,
    body: usize,
    work: Work,
) -> Route {
    Route {
        id,
        method,
        path,
        caller: Caller::Either,
        needs,
        body,
        work,
        client: true,
        origins: Origins::Any,
    }
}

const fn account(id: Id, method: Method, path: &'static str, body: usize, work: Work) -> Route {
    Route {
        caller: Caller::Session,
        ..data(id, method, path, Needs::Nothing, body, work)
    }
}

const fn own_key(id: Id, method: Method, path: &'static str, work: Work) -> Route {
    Route {
        caller: Caller::OwnKey,
        ..data(id, method, path, Needs::Nothing, 0, work)
    }
}

const fn group(
    id: Id,
    method: Method,
    path: &'static str,
    needs: Needs,
    body: usize,
    work: Work,
) -> Route {
    Route {
        caller: Caller::Session,
        ..data(id, method, path, needs, body, work)
    }
}

const fn admin(id: Id, method: Method, path: &'static str, body: usize, work: Work) -> Route {
    Route {
        caller: Caller::Admin,
        ..data(id, method, path, Needs::Nothing, body, work)
    }
}

pub const fn path(id: Id) -> &'static str {
    let mut row = 0;
    while row < ROUTES.len() {
        if ROUTES[row].id as usize == id as usize {
            return ROUTES[row].path;
        }
        row += 1;
    }
    panic!("a route without a row")
}

use Method::{Delete, Get, Patch, Post, Put};

pub const ROUTES: &[Route] = &[
    open(Id::Live, Get, "/health/live", 0, Work::Nothing),
    open(Id::Ready, Get, "/health/ready", 0, Work::Nothing),
    open(Id::Login, Post, "/v1/auth/login", MAX_FORM, Work::Password).called(),
    open(Id::Refresh, Post, "/v1/auth/refresh", MAX_FORM, Work::Small)
        .called()
        .any_origin(),
    open(Id::Logout, Post, "/v1/auth/logout", MAX_FORM, Work::Small)
        .called()
        .any_origin(),
    open(Id::Token, Post, "/v1/auth/token", MAX_FORM, Work::Small)
        .called()
        .any_origin(),
    open(Id::AcceptPage, Get, "/v1/auth/accept", 0, Work::Nothing),
    open(
        Id::Accept,
        Post,
        "/v1/auth/accept",
        MAX_FORM,
        Work::Password,
    )
    .called(),
    open(Id::AuthorizePage, Get, "/v1/auth/authorize", 0, Work::Small),
    open(
        Id::Authorize,
        Post,
        "/v1/auth/authorize",
        MAX_FORM,
        Work::Password,
    ),
    open(Id::Style, Get, "/v1/auth/style.css", 0, Work::Nothing),
    open(
        Id::AcceptScript,
        Get,
        "/v1/auth/accept.js",
        0,
        Work::Nothing,
    ),
    open(
        Id::AccountScript,
        Get,
        "/v1/auth/account.js",
        0,
        Work::Nothing,
    ),
    open(Id::AccountPage, Get, "/v1/account", 0, Work::Nothing),
    data(
        Id::Libraries,
        Get,
        "/v1/libraries",
        Needs::Nothing,
        0,
        Work::List,
    ),
    data(
        Id::Commands,
        Post,
        "/v1/libraries/{library}/commands",
        Needs::Commands,
        MAX_BATCH,
        Work::Commands,
    ),
    data(
        Id::Changes,
        Get,
        "/v1/libraries/{library}/changes",
        Needs::Reach,
        0,
        Work::Page,
    ),
    data(
        Id::NoteText,
        Get,
        "/v1/libraries/{library}/notes/{note}/text",
        Needs::Reach,
        0,
        Work::Note,
    ),
    data(
        Id::AskUpload,
        Post,
        "/v1/libraries/{library}/uploads",
        Needs::WriteFiles,
        KIB,
        Work::Small,
    ),
    data(
        Id::FinishUpload,
        Post,
        "/v1/libraries/{library}/uploads/{upload}/finish",
        Needs::WriteFiles,
        KIB,
        Work::Small,
    ),
    data(
        Id::Download,
        Get,
        "/v1/libraries/{library}/files/{attachment}",
        Needs::Files,
        0,
        Work::Small,
    ),
    data(
        Id::FileText,
        Put,
        "/v1/libraries/{library}/files/{attachment}/text",
        Needs::WriteFiles,
        MAX_FILE_TEXT,
        Work::Text,
    ),
    data(
        Id::Search,
        Get,
        "/v1/libraries/{library}/search",
        Needs::Files,
        0,
        Work::Search,
    ),
    data(
        Id::Export,
        Post,
        "/v1/libraries/{library}/export",
        Needs::Reach,
        MAX_EXPORT,
        Work::Export,
    ),
    data(
        Id::Lookup,
        Post,
        "/v1/lookup",
        Needs::SignedIn,
        MAX_IDENTIFIER,
        Work::Lookup,
    ),
    data(
        Id::Convert,
        Post,
        "/v1/convert",
        Needs::SignedIn,
        MAX_IMPORT,
        Work::Convert,
    ),
    account(Id::Sessions, Get, "/v1/me/sessions", 0, Work::List),
    account(
        Id::EndSession,
        Delete,
        "/v1/me/sessions/{id}",
        0,
        Work::Small,
    ),
    account(
        Id::WithdrawCopyOrder,
        Delete,
        "/v1/me/sessions/{id}/copy-order",
        0,
        Work::Small,
    ),
    account(Id::Password, Get, "/v1/me/password", 0, Work::Small),
    account(
        Id::ChangePassword,
        Post,
        "/v1/me/password",
        MAX_PASSWORD_CHANGE,
        Work::Password,
    ),
    account(Id::Keys, Get, "/v1/me/keys", 0, Work::List),
    account(Id::CreateKey, Post, "/v1/me/keys", MAX_FORM, Work::Small),
    own_key(Id::RevokeOwnKey, Delete, "/v1/me/keys/current", Work::Small),
    account(Id::RevokeKey, Delete, "/v1/me/keys/{id}", 0, Work::Small),
    group(Id::Groups, Get, "/v1/groups", Needs::Nothing, 0, Work::List),
    group(
        Id::CreateGroup,
        Post,
        "/v1/groups",
        Needs::Nothing,
        MAX_FORM,
        Work::Small,
    ),
    group(
        Id::Group,
        Get,
        "/v1/groups/{id}",
        Needs::Member,
        0,
        Work::Small,
    ),
    group(
        Id::ChangeGroup,
        Patch,
        "/v1/groups/{id}",
        Needs::Manager,
        MAX_FORM,
        Work::Small,
    ),
    group(
        Id::DeleteGroup,
        Delete,
        "/v1/groups/{id}",
        Needs::Owner,
        0,
        Work::List,
    ),
    group(
        Id::Members,
        Get,
        "/v1/groups/{id}/members",
        Needs::Member,
        0,
        Work::List,
    ),
    group(
        Id::SetMember,
        Put,
        "/v1/groups/{id}/members/{userId}",
        Needs::Owner,
        MAX_FORM,
        Work::Small,
    ),
    group(
        Id::RemoveMember,
        Delete,
        "/v1/groups/{id}/members/{userId}",
        Needs::OwnerOrSelf,
        0,
        Work::Small,
    ),
    group(
        Id::HandOver,
        Post,
        "/v1/groups/{id}/owner",
        Needs::Owner,
        MAX_FORM,
        Work::Small,
    ),
    admin(Id::AdminGroups, Get, "/v1/admin/groups", 0, Work::List),
    admin(
        Id::AdminCreateGroup,
        Post,
        "/v1/admin/groups",
        MAX_FORM,
        Work::Small,
    ),
    admin(Id::AdminGroup, Get, "/v1/admin/groups/{id}", 0, Work::Small),
    admin(
        Id::AdminChangeGroup,
        Patch,
        "/v1/admin/groups/{id}",
        MAX_FORM,
        Work::Small,
    ),
    admin(
        Id::AdminDeleteGroup,
        Delete,
        "/v1/admin/groups/{id}",
        0,
        Work::List,
    ),
    admin(
        Id::AdminSetMember,
        Put,
        "/v1/admin/groups/{id}/members/{userId}",
        MAX_FORM,
        Work::Small,
    ),
    admin(
        Id::AdminRemoveMember,
        Delete,
        "/v1/admin/groups/{id}/members/{userId}",
        0,
        Work::Small,
    ),
    admin(
        Id::AdminHandOver,
        Post,
        "/v1/admin/groups/{id}/owner",
        MAX_FORM,
        Work::Small,
    ),
    admin(Id::AdminUsers, Get, "/v1/admin/users", 0, Work::List),
    admin(
        Id::AdminChangeUser,
        Patch,
        "/v1/admin/users/{id}",
        MAX_FORM,
        Work::Small,
    ),
    admin(
        Id::AdminSetAdministrator,
        Put,
        "/v1/admin/users/{id}/instance-admin",
        MAX_FORM,
        Work::Small,
    ),
    admin(
        Id::AdminLinkIdentity,
        Post,
        "/v1/admin/users/{id}/identities",
        MAX_FORM,
        Work::Small,
    ),
    admin(
        Id::AdminUnlinkIdentity,
        Delete,
        "/v1/admin/users/{id}/identities",
        MAX_FORM,
        Work::Small,
    ),
    admin(
        Id::AdminKeys,
        Get,
        "/v1/admin/users/{id}/keys",
        0,
        Work::List,
    ),
    admin(
        Id::AdminRevokeKey,
        Delete,
        "/v1/admin/users/{id}/keys/{keyId}",
        0,
        Work::Small,
    ),
];
