pub const KIB: usize = 1024;
pub const MIB: usize = 1024 * KIB;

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
    Keys,
    CreateKey,
    RevokeOwnKey,
    RevokeKey,
    Groups,
    CreateGroup,
    Group,
    ChangeGroup,
    DeleteGroup,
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
    pub unsigned: u16,
    pub other: u16,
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

const fn open(id: Id, method: Method, path: &'static str, body: usize) -> Route {
    Route {
        id,
        method,
        path,
        caller: Caller::Open,
        needs: Needs::Nothing,
        body,
        unsigned: 0,
        other: 0,
        client: false,
        origins: Origins::Own,
    }
}

const fn data(id: Id, method: Method, path: &'static str, needs: Needs, body: usize) -> Route {
    Route {
        id,
        method,
        path,
        caller: Caller::Either,
        needs,
        body,
        unsigned: 403,
        other: 0,
        client: true,
        origins: Origins::Any,
    }
}

const fn account(id: Id, method: Method, path: &'static str, body: usize) -> Route {
    Route {
        caller: Caller::Session,
        unsigned: 401,
        other: 403,
        ..data(id, method, path, Needs::Nothing, body)
    }
}

const fn own_key(id: Id, method: Method, path: &'static str) -> Route {
    Route {
        caller: Caller::OwnKey,
        unsigned: 401,
        other: 401,
        ..data(id, method, path, Needs::Nothing, 0)
    }
}

const fn group(id: Id, method: Method, path: &'static str, needs: Needs, body: usize) -> Route {
    Route {
        caller: Caller::Session,
        unsigned: 401,
        other: 401,
        ..data(id, method, path, needs, body)
    }
}

const fn admin(id: Id, method: Method, path: &'static str, body: usize) -> Route {
    Route {
        caller: Caller::Admin,
        unsigned: 401,
        other: 401,
        ..data(id, method, path, Needs::Nothing, body)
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
    open(Id::Live, Get, "/health/live", 0),
    open(Id::Ready, Get, "/health/ready", 0),
    open(Id::Login, Post, "/v1/auth/login", MIB).called(),
    open(Id::Refresh, Post, "/v1/auth/refresh", MIB)
        .called()
        .any_origin(),
    open(Id::Logout, Post, "/v1/auth/logout", MIB)
        .called()
        .any_origin(),
    open(Id::Token, Post, "/v1/auth/token", MIB)
        .called()
        .any_origin(),
    open(Id::AcceptPage, Get, "/v1/auth/accept", 0),
    open(Id::Accept, Post, "/v1/auth/accept", MIB).called(),
    open(Id::AuthorizePage, Get, "/v1/auth/authorize", 0),
    open(Id::Authorize, Post, "/v1/auth/authorize", MIB),
    open(Id::Style, Get, "/v1/auth/style.css", 0),
    open(Id::AcceptScript, Get, "/v1/auth/accept.js", 0),
    open(Id::AccountScript, Get, "/v1/auth/account.js", 0),
    open(Id::AccountPage, Get, "/v1/account", 0),
    data(Id::Libraries, Get, "/v1/libraries", Needs::Nothing, 0),
    data(
        Id::Commands,
        Post,
        "/v1/libraries/{library}/commands",
        Needs::Commands,
        16 * MIB,
    ),
    data(
        Id::Changes,
        Get,
        "/v1/libraries/{library}/changes",
        Needs::Reach,
        0,
    ),
    data(
        Id::NoteText,
        Get,
        "/v1/libraries/{library}/notes/{note}/text",
        Needs::Reach,
        0,
    ),
    data(
        Id::AskUpload,
        Post,
        "/v1/libraries/{library}/uploads",
        Needs::WriteFiles,
        KIB,
    ),
    data(
        Id::FinishUpload,
        Post,
        "/v1/libraries/{library}/uploads/{upload}/finish",
        Needs::WriteFiles,
        KIB,
    ),
    data(
        Id::Download,
        Get,
        "/v1/libraries/{library}/files/{attachment}",
        Needs::Files,
        0,
    ),
    data(
        Id::FileText,
        Put,
        "/v1/libraries/{library}/files/{attachment}/text",
        Needs::WriteFiles,
        MIB,
    ),
    data(
        Id::Search,
        Get,
        "/v1/libraries/{library}/search",
        Needs::Files,
        0,
    ),
    data(
        Id::Export,
        Post,
        "/v1/libraries/{library}/export",
        Needs::Reach,
        64 * KIB,
    ),
    data(Id::Lookup, Post, "/v1/lookup", Needs::SignedIn, KIB),
    data(Id::Convert, Post, "/v1/convert", Needs::SignedIn, MIB),
    account(Id::Sessions, Get, "/v1/me/sessions", 0),
    account(Id::EndSession, Delete, "/v1/me/sessions/{id}", 0),
    account(
        Id::WithdrawCopyOrder,
        Delete,
        "/v1/me/sessions/{id}/copy-order",
        0,
    ),
    account(Id::Password, Post, "/v1/me/password", 16 * KIB),
    account(Id::Keys, Get, "/v1/me/keys", 0),
    account(Id::CreateKey, Post, "/v1/me/keys", MIB),
    own_key(Id::RevokeOwnKey, Delete, "/v1/me/keys/current"),
    account(Id::RevokeKey, Delete, "/v1/me/keys/{id}", 0),
    group(Id::Groups, Get, "/v1/groups", Needs::Nothing, 0),
    group(Id::CreateGroup, Post, "/v1/groups", Needs::Nothing, MIB),
    group(Id::Group, Get, "/v1/groups/{id}", Needs::Member, 0),
    group(
        Id::ChangeGroup,
        Patch,
        "/v1/groups/{id}",
        Needs::Manager,
        MIB,
    ),
    group(Id::DeleteGroup, Delete, "/v1/groups/{id}", Needs::Owner, 0),
    group(
        Id::SetMember,
        Put,
        "/v1/groups/{id}/members/{userId}",
        Needs::Owner,
        MIB,
    ),
    group(
        Id::RemoveMember,
        Delete,
        "/v1/groups/{id}/members/{userId}",
        Needs::Owner,
        0,
    ),
    group(
        Id::HandOver,
        Post,
        "/v1/groups/{id}/owner",
        Needs::Owner,
        MIB,
    ),
    admin(Id::AdminGroups, Get, "/v1/admin/groups", 0),
    admin(Id::AdminCreateGroup, Post, "/v1/admin/groups", MIB),
    admin(Id::AdminGroup, Get, "/v1/admin/groups/{id}", 0),
    admin(Id::AdminChangeGroup, Patch, "/v1/admin/groups/{id}", MIB),
    admin(Id::AdminDeleteGroup, Delete, "/v1/admin/groups/{id}", 0),
    admin(
        Id::AdminSetMember,
        Put,
        "/v1/admin/groups/{id}/members/{userId}",
        MIB,
    ),
    admin(
        Id::AdminRemoveMember,
        Delete,
        "/v1/admin/groups/{id}/members/{userId}",
        0,
    ),
    admin(Id::AdminHandOver, Post, "/v1/admin/groups/{id}/owner", MIB),
    admin(Id::AdminUsers, Get, "/v1/admin/users", 0),
    admin(Id::AdminChangeUser, Patch, "/v1/admin/users/{id}", MIB),
    admin(
        Id::AdminSetAdministrator,
        Put,
        "/v1/admin/users/{id}/instance-admin",
        MIB,
    ),
    admin(
        Id::AdminLinkIdentity,
        Post,
        "/v1/admin/users/{id}/identities",
        MIB,
    ),
    admin(
        Id::AdminUnlinkIdentity,
        Delete,
        "/v1/admin/users/{id}/identities",
        MIB,
    ),
    admin(Id::AdminKeys, Get, "/v1/admin/users/{id}/keys", 0),
    admin(
        Id::AdminRevokeKey,
        Delete,
        "/v1/admin/users/{id}/keys/{keyId}",
        0,
    ),
];
