SET LOCAL check_function_bodies = false;

CREATE TYPE public.audit_action AS ENUM (
    'bootstrap.identity',
    'bootstrap.instance-admin',
    'authority.revoke-admin',
    'authority.disable-user',
    'authority.unlink-identity',
    'authority.set-password',
    'authority.invite-user',
    'authority.accept-invitation',
    'session.login',
    'session.logout',
    'session.reuse',
    'admin.users',
    'admin.create-user',
    'admin.update-user',
    'admin.set-role',
    'admin.link-identity',
    'keys.list',
    'keys.create',
    'keys.revoke',
    'groups.list',
    'groups.read',
    'groups.create',
    'groups.update',
    'groups.delete',
    'groups.set-member',
    'groups.remove-member',
    'groups.transfer-owner'
);

CREATE TYPE public.audit_outcome AS ENUM (
    'success',
    'noop',
    'denied'
);

CREATE TYPE public.authority_change AS ENUM (
    'revoke-admin',
    'disable-user',
    'unlink-identity'
);

CREATE TYPE public.authority_change_result AS ENUM (
    'success',
    'noop',
    'conflict',
    'missing'
);

CREATE FUNCTION public.xotero_append_audit(actor_id uuid, target_id uuid, event_action public.audit_action, event_outcome public.audit_outcome, correlation uuid) RETURNS void
    LANGUAGE sql
    AS $$
    insert into audit_events(actor_user_id,subject_user_id,action,outcome,request_id)
    values(actor_id,target_id,event_action,event_outcome,correlation)
$$;

CREATE FUNCTION public.xotero_change_authority(target_id uuid, change public.authority_change, identity_issuer text, identity_subject text, actor_id uuid, correlation uuid) RETURNS public.authority_change_result
    LANGUAGE plpgsql
    AS $$
declare
    candidates uuid[];
    result authority_change_result;
    event_action audit_action;
    target_reachable boolean;
begin
    perform xotero_lock_instance_authority();
    select array_agg(id order by id) into candidates from (
        select user_id as id from instance_admins union select target_id
    ) ids;
    -- Discovery is not authorization. Positive evidence is locked in shared
    -- application order: library -> user/role -> ownership -> exact identities.
    -- Libraries are not mutated, so SHARE also permits enrollment SHARE locks.
    perform l.id from library l
        where l.id in (select p.library_id from personal_libraries p
                       where p.user_id=any(candidates))
        order by l.id for share;
    perform u.id from users u where u.id=any(candidates) order by u.id for update;
    perform a.user_id from instance_admins a where a.user_id=any(candidates)
        order by a.user_id for update;
    perform p.user_id from personal_libraries p where p.user_id=any(candidates)
        order by p.user_id for share;
    perform e.user_id from external_identities e where e.user_id=any(candidates)
        order by e.issuer,e.subject for update;
    select exists(select 1 from xotero_reachable_admins() a where a.user_id=target_id)
        into target_reachable;
    event_action := case change
        when 'revoke-admin' then 'authority.revoke-admin'::audit_action
        when 'disable-user' then 'authority.disable-user'::audit_action
        when 'unlink-identity' then 'authority.unlink-identity'::audit_action end;
    if not exists(select 1 from users where id=target_id) then
        result := 'missing';
    elsif (change='revoke-admin' and not exists(
               select 1 from instance_admins where user_id=target_id))
       or (change='disable-user' and exists(
               select 1 from users where id=target_id and disabled_at is not null))
       or (change='unlink-identity' and not exists(
               select 1 from external_identities where user_id=target_id
               and issuer=identity_issuer and subject=identity_subject)) then
        result := 'noop';
    elsif change<>'unlink-identity' and target_reachable
       and (select count(*) from xotero_reachable_admins())<=1 then
        result := 'conflict';
    else
        case change
        when 'revoke-admin' then delete from instance_admins where user_id=target_id;
        when 'disable-user' then
            update users set disabled_at=now() where id=target_id;
            update sessions set revoked_at=clock_timestamp()
                where user_id=target_id and revoked_at is null;
        when 'unlink-identity' then delete from external_identities where user_id=target_id
            and issuer=identity_issuer and subject=identity_subject;
        end case;
        result := 'success';
    end if;
    perform xotero_append_audit(actor_id,target_id,event_action,
        case result when 'success' then 'success'::audit_outcome
                    when 'noop' then 'noop'::audit_outcome
                    else 'denied'::audit_outcome end,correlation);
    return result;
end
$$;

CREATE FUNCTION public.xotero_forget_authorization_codes() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
    delete from authorization_codes where user_id=new.id;
    return null;
end
$$;

CREATE FUNCTION public.xotero_has_sign_in_method(target_id uuid) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
    select exists(select 1 from users u
        join personal_libraries p on p.user_id=u.id
        join library l on l.id=p.library_id and l.kind=p.library_kind
        where u.id=target_id and l.kind='personal' and u.password_hash is not null)
$$;

CREATE FUNCTION public.xotero_lock_admin_users(actor_id uuid, target_id uuid) RETURNS void
    LANGUAGE plpgsql
    AS $$
declare candidates uuid[];
begin
    perform xotero_lock_instance_authority();
    select array_agg(id order by id) into candidates from (
        select user_id as id from instance_admins
        union select actor_id union select target_id
    ) ids where id is not null;
    perform l.id from library l where l.id in (
        select p.library_id from personal_libraries p where p.user_id=any(candidates)
        union select g.library_id from groups g where g.owner_user_id=target_id
    ) order by l.id for share;
    perform g.id from groups g where g.owner_user_id=target_id order by g.id for share;
    perform u.id from users u where u.id=any(candidates) order by u.id for update;
    perform a.user_id from instance_admins a where a.user_id=any(candidates)
        order by a.user_id for update;
    perform p.user_id from personal_libraries p where p.user_id=any(candidates)
        order by p.user_id for share;
    perform e.user_id from external_identities e where e.user_id=any(candidates)
        order by e.issuer,e.subject for update;
end
$$;

CREATE FUNCTION public.xotero_lock_instance_authority() RETURNS void
    LANGUAGE sql
    AS $$ select pg_advisory_xact_lock(525207744336::bigint) $$;

CREATE FUNCTION public.xotero_pending_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
declare scope_kind text;
begin
    select kind into scope_kind from library where id=new.library_id for share;
    if not found or (scope_kind='personal') <> (new.group_id is null) then
        raise exception 'invalid pending upload scope' using errcode='23503';
    end if;
    if new.group_id is not null then
        perform id from groups where id=new.group_id
            and library_id=new.library_id and library_kind=scope_kind for share;
        if not found then
            raise exception 'invalid pending upload scope' using errcode='23503';
        end if;
    end if;
    return new;
end
$$;

CREATE FUNCTION public.xotero_reachable_admins() RETURNS TABLE(user_id uuid)
    LANGUAGE sql STABLE
    AS $$
    select a.user_id from instance_admins a
    join users u on u.id=a.user_id and u.disabled_at is null
    where xotero_has_sign_in_method(u.id)
$$;

CREATE FUNCTION public.xotero_username_not_invited() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
    if exists(select 1 from invitations where lower(username)=lower(new.username)
              and accepted_at is null and expires_at>clock_timestamp()) then
        raise exception 'an open invitation holds the username' using errcode='23505';
    end if;
    return new;
end
$$;

CREATE TABLE public.api_key_libraries (
    api_key_id uuid NOT NULL,
    library_id uuid NOT NULL,
    write boolean NOT NULL,
    files boolean NOT NULL
);

CREATE TABLE public.api_keys (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    name text NOT NULL,
    token_hash bytea NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    expires_at timestamp with time zone,
    CONSTRAINT api_keys_name_nonempty CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT api_keys_sha256_length CHECK ((octet_length(token_hash) = 32))
);

CREATE TABLE public.audit_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    actor_user_id uuid,
    subject_user_id uuid,
    action public.audit_action NOT NULL,
    outcome public.audit_outcome NOT NULL,
    request_id uuid NOT NULL,
    occurred_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    subject_key_id uuid,
    subject_group_id uuid
);

CREATE TABLE public.authorization_codes (
    code_hash bytea NOT NULL,
    user_id uuid NOT NULL,
    remember boolean NOT NULL,
    redirect_uri text NOT NULL,
    code_challenge text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    session_id uuid,
    CONSTRAINT authorization_codes_code_challenge_check CHECK ((code_challenge ~ '^[A-Za-z0-9_-]{43}$'::text)),
    CONSTRAINT authorization_codes_code_hash_check CHECK ((octet_length(code_hash) = 32)),
    CONSTRAINT authorization_codes_redirect_uri_check CHECK ((redirect_uri ~* '^https://[^#]+$'::text))
);

CREATE TABLE public.blob_retirements (
    blob_key text NOT NULL,
    not_before timestamp with time zone,
    mark bigint,
    quiet_until timestamp with time zone,
    CONSTRAINT blob_retirements_blob_key_check CHECK ((btrim(blob_key) <> ''::text)),
    CONSTRAINT blob_retirements_state_check CHECK ((((not_before IS NOT NULL) AND (mark IS NULL) AND (quiet_until IS NULL)) OR ((not_before IS NULL) AND (mark IS NOT NULL) AND (quiet_until IS NOT NULL))))
);

CREATE SEQUENCE public.blob_retirement_marks
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

CREATE TABLE public.bootstrap_state (
    name text NOT NULL,
    completed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT bootstrap_state_name_check CHECK ((name = ANY (ARRAY['identity'::text, 'instance-admin'::text])))
);

CREATE TABLE public.external_identities (
    issuer text NOT NULL,
    subject text NOT NULL,
    user_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT external_identities_issuer_nonempty CHECK ((btrim(issuer) <> ''::text)),
    CONSTRAINT external_identities_subject_nonempty CHECK ((btrim(subject) <> ''::text))
);

CREATE TABLE public.file (
    library_id uuid NOT NULL,
    item_key text NOT NULL,
    md5 text NOT NULL,
    filename text NOT NULL,
    filesize bigint NOT NULL,
    mtime bigint NOT NULL,
    version bigint NOT NULL,
    blob_key text NOT NULL,
    blob_md5 text NOT NULL,
    compressed boolean DEFAULT false NOT NULL,
    CONSTRAINT file_blob_key_nonempty CHECK ((btrim(blob_key) <> ''::text))
);

CREATE TABLE public.group_memberships (
    group_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT group_memberships_role_valid CHECK ((role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text])))
);

CREATE TABLE public.groups (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    library_id uuid NOT NULL,
    library_kind text DEFAULT 'group'::text NOT NULL,
    owner_user_id uuid NOT NULL,
    owner_role text GENERATED ALWAYS AS ('owner'::text) STORED,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    url text DEFAULT ''::text NOT NULL,
    library_editing text DEFAULT 'members'::text NOT NULL,
    file_editing text DEFAULT 'members'::text NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT groups_file_editing_valid CHECK ((file_editing = ANY (ARRAY['none'::text, 'admins'::text, 'members'::text]))),
    CONSTRAINT groups_library_editing_valid CHECK ((library_editing = ANY (ARRAY['admins'::text, 'members'::text]))),
    CONSTRAINT groups_library_kind CHECK ((library_kind = 'group'::text)),
    CONSTRAINT groups_name_nonempty CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT groups_owner_role CHECK ((owner_role = 'owner'::text)),
    CONSTRAINT groups_version_positive CHECK ((version > 0))
);

CREATE TABLE public.instance_admins (
    user_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

CREATE TABLE public.invitations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    token_hash bytea NOT NULL,
    username text NOT NULL,
    display_name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone DEFAULT (now() + '7 days'::interval) NOT NULL,
    accepted_at timestamp with time zone,
    CONSTRAINT invitations_accepted_before_expiry CHECK (((accepted_at IS NULL) OR (accepted_at < expires_at))),
    CONSTRAINT invitations_check CHECK ((expires_at > created_at)),
    CONSTRAINT invitations_display_name_nonempty CHECK ((btrim(display_name) <> ''::text)),
    CONSTRAINT invitations_token_hash_check CHECK ((octet_length(token_hash) = 32)),
    CONSTRAINT invitations_username_nonempty CHECK ((btrim(username) <> ''::text))
);

CREATE TABLE public.library (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    kind text NOT NULL,
    head bigint DEFAULT 0 NOT NULL,
    time_ms bigint DEFAULT 0 NOT NULL,
    CONSTRAINT library_head_nonnegative CHECK ((head >= 0)),
    CONSTRAINT library_kind_valid CHECK ((kind = ANY (ARRAY['personal'::text, 'group'::text]))),
    CONSTRAINT library_time_ms_nonnegative CHECK ((time_ms >= 0))
);

CREATE TABLE public.instance (
    singleton boolean DEFAULT true NOT NULL,
    epoch uuid DEFAULT gen_random_uuid() NOT NULL,
    CONSTRAINT instance_singleton_check CHECK (singleton)
);

CREATE TABLE public.cells (
    number bigint NOT NULL,
    changed_ms bigint NOT NULL,
    library_id uuid NOT NULL,
    record_id uuid NOT NULL,
    command_id uuid NOT NULL,
    account_id uuid NOT NULL,
    kind smallint NOT NULL,
    field text NOT NULL,
    value text NOT NULL,
    CONSTRAINT cells_field_nonempty CHECK ((field <> ''::text)),
    CONSTRAINT cells_kind_valid CHECK (((kind >= 0) AND (kind <= 5))),
    CONSTRAINT cells_number_positive CHECK ((number > 0))
)
WITH (autovacuum_vacuum_scale_factor='0.02');

CREATE TABLE public.outcomes (
    decided_ms bigint NOT NULL,
    number bigint,
    library_id uuid NOT NULL,
    command_id uuid NOT NULL,
    account_id uuid NOT NULL,
    version uuid,
    result smallint NOT NULL,
    rule smallint,
    fingerprint bytea NOT NULL,
    CONSTRAINT outcomes_applied_has_number CHECK (((result = 0) = (number IS NOT NULL))),
    CONSTRAINT outcomes_applied_has_version CHECK (((result = 0) = (version IS NOT NULL))),
    CONSTRAINT outcomes_fingerprint_length CHECK ((octet_length(fingerprint) = 16)),
    CONSTRAINT outcomes_invalid_has_rule CHECK (((result = 4) = (rule IS NOT NULL))),
    CONSTRAINT outcomes_result_valid CHECK (((result >= 0) AND (result <= 5)))
)
WITH (autovacuum_vacuum_scale_factor='0.02');

CREATE TABLE public.pending_uploads (
    token_hash bytea NOT NULL,
    library_id uuid NOT NULL,
    group_id uuid,
    authorizer_key_hash bytea,
    bootstrap_user_id uuid,
    item_key text NOT NULL,
    expected_md5 text,
    blob_key text NOT NULL,
    md5 text NOT NULL,
    filename text NOT NULL,
    filesize bigint NOT NULL,
    mtime bigint NOT NULL,
    state text DEFAULT 'authorized'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone DEFAULT (now() + '01:00:00'::interval) NOT NULL,
    upload_md5 text NOT NULL,
    compressed boolean DEFAULT false NOT NULL,
    session_id uuid,
    CONSTRAINT pending_uploads_authorizer_key_hash_length CHECK ((octet_length(authorizer_key_hash) = 32)),
    CONSTRAINT pending_uploads_blob_key_nonempty CHECK ((btrim(blob_key) <> ''::text)),
    CONSTRAINT pending_uploads_expiry_valid CHECK ((expires_at > created_at)),
    CONSTRAINT pending_uploads_filesize_nonnegative CHECK ((filesize >= 0)),
    CONSTRAINT pending_uploads_item_key_nonempty CHECK ((btrim(item_key) <> ''::text)),
    CONSTRAINT pending_uploads_one_authorizer CHECK ((((authorizer_key_hash IS NULL) <> (session_id IS NULL)) AND ((session_id IS NULL) OR (bootstrap_user_id IS NULL)))),
    CONSTRAINT pending_uploads_state_valid CHECK ((state = ANY (ARRAY['authorized'::text, 'uploading'::text, 'uploaded'::text, 'discarded'::text]))),
    CONSTRAINT pending_uploads_token_hash_length CHECK ((octet_length(token_hash) = 32))
);

CREATE TABLE public.personal_libraries (
    user_id uuid NOT NULL,
    library_id uuid NOT NULL,
    library_kind text DEFAULT 'personal'::text NOT NULL,
    CONSTRAINT personal_libraries_kind CHECK ((library_kind = 'personal'::text))
);

CREATE TABLE public.refresh_tokens (
    token_hash bytea NOT NULL,
    session_id uuid NOT NULL,
    spent_at timestamp with time zone,
    CONSTRAINT refresh_tokens_token_hash_check CHECK ((octet_length(token_hash) = 32))
);

CREATE TABLE public.sessions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    method text NOT NULL,
    remember boolean NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    verified_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    access_hash bytea NOT NULL,
    access_expires_at timestamp with time zone NOT NULL,
    delete_copy boolean DEFAULT false NOT NULL,
    delete_copy_delivered_at timestamp with time zone,
    CONSTRAINT sessions_delete_copy_delivered_ordered CHECK (((delete_copy_delivered_at IS NULL) OR delete_copy)),
    CONSTRAINT sessions_delete_copy_ends CHECK (((NOT delete_copy) OR (revoked_at IS NOT NULL))),
    CONSTRAINT sessions_access_hash_check CHECK ((octet_length(access_hash) = 32)),
    CONSTRAINT sessions_method_valid CHECK ((method = 'password'::text))
);

CREATE TABLE public.storage_policy (
    singleton boolean DEFAULT true NOT NULL,
    max_issued_presign_ttl bigint NOT NULL,
    CONSTRAINT storage_policy_max_issued_presign_ttl_check CHECK (((max_issued_presign_ttl >= 0) AND (max_issued_presign_ttl <= '4294967295'::bigint))),
    CONSTRAINT storage_policy_singleton_check CHECK (singleton)
);

CREATE TABLE public.trusted_devices (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    token_hash bytea NOT NULL,
    failures integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    last_used_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT trusted_devices_failures_check CHECK ((failures >= 0)),
    CONSTRAINT trusted_devices_token_hash_check CHECK ((octet_length(token_hash) = 32))
);

CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    username text NOT NULL,
    display_name text NOT NULL,
    disabled_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    password_hash text,
    failed_logins integer DEFAULT 0 NOT NULL,
    locked_until timestamp with time zone,
    CONSTRAINT users_display_name_nonempty CHECK ((btrim(display_name) <> ''::text)),
    CONSTRAINT users_failed_logins_nonnegative CHECK ((failed_logins >= 0)),
    CONSTRAINT users_username_nonempty CHECK ((btrim(username) <> ''::text))
);

ALTER TABLE ONLY public.api_key_libraries
    ADD CONSTRAINT api_key_libraries_pkey PRIMARY KEY (api_key_id, library_id);

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_token_hash_key UNIQUE (token_hash);

ALTER TABLE ONLY public.audit_events
    ADD CONSTRAINT audit_events_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.authorization_codes
    ADD CONSTRAINT authorization_codes_pkey PRIMARY KEY (code_hash);

ALTER TABLE ONLY public.authorization_codes
    ADD CONSTRAINT authorization_codes_session_id_key UNIQUE (session_id);

ALTER TABLE ONLY public.blob_retirements
    ADD CONSTRAINT blob_retirements_pkey PRIMARY KEY (blob_key);

ALTER TABLE ONLY public.bootstrap_state
    ADD CONSTRAINT bootstrap_state_pkey PRIMARY KEY (name);

ALTER TABLE ONLY public.external_identities
    ADD CONSTRAINT external_identities_pkey PRIMARY KEY (issuer, subject);

ALTER TABLE ONLY public.file
    ADD CONSTRAINT file_pkey PRIMARY KEY (library_id, item_key);

ALTER TABLE ONLY public.group_memberships
    ADD CONSTRAINT group_memberships_group_user_role_key UNIQUE (group_id, user_id, role);

ALTER TABLE ONLY public.group_memberships
    ADD CONSTRAINT group_memberships_pkey PRIMARY KEY (group_id, user_id);

ALTER TABLE ONLY public.groups
    ADD CONSTRAINT groups_library_id_key UNIQUE (library_id);

ALTER TABLE ONLY public.groups
    ADD CONSTRAINT groups_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.instance_admins
    ADD CONSTRAINT instance_admins_pkey PRIMARY KEY (user_id);

ALTER TABLE ONLY public.invitations
    ADD CONSTRAINT invitations_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.invitations
    ADD CONSTRAINT invitations_token_hash_key UNIQUE (token_hash);

ALTER TABLE ONLY public.cells
    ADD CONSTRAINT cells_pkey PRIMARY KEY (library_id, record_id, field);

ALTER TABLE ONLY public.instance
    ADD CONSTRAINT instance_pkey PRIMARY KEY (singleton);

ALTER TABLE ONLY public.outcomes
    ADD CONSTRAINT outcomes_pkey PRIMARY KEY (library_id, command_id);

ALTER TABLE ONLY public.library
    ADD CONSTRAINT library_id_kind_key UNIQUE (id, kind);

ALTER TABLE ONLY public.library
    ADD CONSTRAINT library_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.pending_uploads
    ADD CONSTRAINT pending_uploads_pkey PRIMARY KEY (token_hash);

ALTER TABLE ONLY public.personal_libraries
    ADD CONSTRAINT personal_libraries_library_id_key UNIQUE (library_id);

ALTER TABLE ONLY public.personal_libraries
    ADD CONSTRAINT personal_libraries_pkey PRIMARY KEY (user_id);

ALTER TABLE ONLY public.refresh_tokens
    ADD CONSTRAINT refresh_tokens_pkey PRIMARY KEY (token_hash);

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_access_hash_key UNIQUE (access_hash);

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.storage_policy
    ADD CONSTRAINT storage_policy_pkey PRIMARY KEY (singleton);

ALTER TABLE ONLY public.trusted_devices
    ADD CONSTRAINT trusted_devices_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.trusted_devices
    ADD CONSTRAINT trusted_devices_token_hash_key UNIQUE (token_hash);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

CREATE INDEX api_key_libraries_library_id_idx ON public.api_key_libraries USING btree (library_id);

CREATE INDEX api_keys_user_id_idx ON public.api_keys USING btree (user_id);

CREATE INDEX audit_events_request_id_idx ON public.audit_events USING btree (request_id);

CREATE INDEX blob_retirements_due_idx ON public.blob_retirements USING btree (COALESCE(not_before, quiet_until), blob_key);

CREATE INDEX cells_children_idx ON public.cells USING btree (library_id, value) WHERE (field = 'parent'::text);

CREATE INDEX cells_feed_idx ON public.cells USING btree (library_id, number);

CREATE INDEX outcomes_decided_idx ON public.outcomes USING btree (library_id, decided_ms);

CREATE INDEX external_identities_user_id_idx ON public.external_identities USING btree (user_id);

CREATE INDEX file_blob_key_idx ON public.file USING btree (blob_key);

CREATE UNIQUE INDEX group_memberships_one_owner_idx ON public.group_memberships USING btree (group_id) WHERE (role = 'owner'::text);

CREATE INDEX group_memberships_user_id_idx ON public.group_memberships USING btree (user_id, group_id);

CREATE UNIQUE INDEX invitations_open_username_idx ON public.invitations USING btree (lower(username)) WHERE (accepted_at IS NULL);

CREATE INDEX pending_uploads_blob_key_idx ON public.pending_uploads USING btree (blob_key);

CREATE INDEX pending_uploads_expires_at_idx ON public.pending_uploads USING btree (expires_at);

CREATE UNIQUE INDEX refresh_tokens_current_idx ON public.refresh_tokens USING btree (session_id) WHERE (spent_at IS NULL);

CREATE INDEX refresh_tokens_session_id_idx ON public.refresh_tokens USING btree (session_id);

CREATE INDEX sessions_user_id_idx ON public.sessions USING btree (user_id);

CREATE INDEX trusted_devices_user_id_last_used_at_idx ON public.trusted_devices USING btree (user_id, last_used_at);

CREATE UNIQUE INDEX users_username_lower_idx ON public.users USING btree (lower(username));

CREATE TRIGGER pending_uploads_scope BEFORE INSERT ON public.pending_uploads FOR EACH ROW EXECUTE FUNCTION public.xotero_pending_scope();

CREATE TRIGGER users_password_forgets_authorization_codes AFTER UPDATE OF password_hash ON public.users FOR EACH ROW EXECUTE FUNCTION public.xotero_forget_authorization_codes();

CREATE TRIGGER users_username_not_invited BEFORE INSERT OR UPDATE OF username ON public.users FOR EACH ROW EXECUTE FUNCTION public.xotero_username_not_invited();

ALTER TABLE ONLY public.api_key_libraries
    ADD CONSTRAINT api_key_libraries_api_key_id_fkey FOREIGN KEY (api_key_id) REFERENCES public.api_keys(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.api_key_libraries
    ADD CONSTRAINT api_key_libraries_library_id_fkey FOREIGN KEY (library_id) REFERENCES public.library(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.cells
    ADD CONSTRAINT cells_library_id_fkey FOREIGN KEY (library_id) REFERENCES public.library(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.outcomes
    ADD CONSTRAINT outcomes_library_id_fkey FOREIGN KEY (library_id) REFERENCES public.library(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.authorization_codes
    ADD CONSTRAINT authorization_codes_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.authorization_codes
    ADD CONSTRAINT authorization_codes_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.external_identities
    ADD CONSTRAINT external_identities_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.file
    ADD CONSTRAINT file_library_id_fkey FOREIGN KEY (library_id) REFERENCES public.library(id);

ALTER TABLE ONLY public.group_memberships
    ADD CONSTRAINT group_memberships_group_id_fkey FOREIGN KEY (group_id) REFERENCES public.groups(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.group_memberships
    ADD CONSTRAINT group_memberships_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.groups
    ADD CONSTRAINT groups_library_fk FOREIGN KEY (library_id, library_kind) REFERENCES public.library(id, kind) ON DELETE RESTRICT;

ALTER TABLE ONLY public.groups
    ADD CONSTRAINT groups_owner_membership_fk FOREIGN KEY (id, owner_user_id, owner_role) REFERENCES public.group_memberships(group_id, user_id, role) DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE ONLY public.groups
    ADD CONSTRAINT groups_owner_user_id_fkey FOREIGN KEY (owner_user_id) REFERENCES public.users(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.instance_admins
    ADD CONSTRAINT instance_admins_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.pending_uploads
    ADD CONSTRAINT pending_uploads_bootstrap_user_id_fkey FOREIGN KEY (bootstrap_user_id) REFERENCES public.users(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.personal_libraries
    ADD CONSTRAINT personal_libraries_library_fk FOREIGN KEY (library_id, library_kind) REFERENCES public.library(id, kind) ON DELETE RESTRICT;

ALTER TABLE ONLY public.personal_libraries
    ADD CONSTRAINT personal_libraries_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE RESTRICT;

ALTER TABLE ONLY public.refresh_tokens
    ADD CONSTRAINT refresh_tokens_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.trusted_devices
    ADD CONSTRAINT trusted_devices_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

INSERT INTO public.storage_policy (singleton, max_issued_presign_ttl) VALUES (TRUE, 0);

INSERT INTO public.instance (singleton) VALUES (TRUE);
