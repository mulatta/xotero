SET LOCAL check_function_bodies = false;

CREATE COLLATION public.xotero_item_sort (provider = icu, deterministic = false, locale = 'und-u-ks-level1');

CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

CREATE TYPE public.audit_action AS ENUM (
    'bootstrap.identity',
    'bootstrap.instance-admin',
    'authority.revoke-admin',
    'authority.disable-user',
    'authority.unlink-identity',
    'authority.set-password',
    'authority.invite-user',
    'authority.accept-invitation',
    'web.login',
    'web.logout',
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

CREATE FUNCTION public.notify_personal_item_version() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
    if new.kind = 'item' and new.version > 0
        and (tg_op = 'INSERT' or new.version > old.version) then
        perform pg_notify(
            'xotero_personal_item_version',
            json_build_array(user_id, new.version)::text
        )
        from personal_libraries
        where library_id = new.library_id;
    end if;
    return null;
end;
$$;

CREATE FUNCTION public.xotero_append_audit(actor_id bigint, target_id bigint, event_action public.audit_action, event_outcome public.audit_outcome, correlation uuid) RETURNS void
    LANGUAGE sql
    AS $$
    insert into audit_events(actor_user_id,subject_user_id,action,outcome,request_id)
    values(actor_id,target_id,event_action,event_outcome,correlation)
$$;

CREATE FUNCTION public.xotero_change_authority(target_id bigint, change public.authority_change, identity_issuer text, identity_subject text, actor_id bigint, correlation uuid) RETURNS public.authority_change_result
    LANGUAGE plpgsql
    AS $$
declare
    candidates bigint[];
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
    elsif (change='unlink-identity' and exists(
           select 1 from users where id=target_id and disabled_at is null
           and password_hash is null) and
           (select count(*) from external_identities where user_id=target_id)<=1)
       or (target_reachable and (select count(*) from xotero_reachable_admins())<=1
           and (change<>'unlink-identity' or (
                (select count(*) from external_identities where user_id=target_id)<=1
                and exists(select 1 from users where id=target_id
                           and password_hash is null)))) then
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

CREATE FUNCTION public.xotero_collection_keys(data jsonb) RETURNS text[]
    LANGUAGE sql IMMUTABLE
    AS $$
    select coalesce(array(
        select c
        from jsonb_array_elements_text(
            case when jsonb_typeof(data->'collections') = 'array'
                 then data->'collections' else '[]'::jsonb end) c
    ), '{}')
$$;

CREATE FUNCTION public.xotero_forget_authorization_codes() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
begin
    delete from authorization_codes where user_id=new.id;
    return null;
end
$$;

CREATE FUNCTION public.xotero_item_text(data jsonb) RETURNS text
    LANGUAGE sql IMMUTABLE
    AS $$
    select concat_ws(' ',
        data->>'title',
        data->>'date',
        (select string_agg(
                    concat_ws(' ', c.value->>'lastName', c.value->>'firstName', c.value->>'name'),
                    ' ' order by c.ordinality)
         from jsonb_array_elements(
                  case when jsonb_typeof(data->'creators') = 'array'
                       then data->'creators' else '[]'::jsonb end)
              with ordinality as c(value, ordinality)))
$$;

CREATE FUNCTION public.xotero_lock_admin_users(actor_id bigint, target_id bigint) RETURNS void
    LANGUAGE plpgsql
    AS $$
declare candidates bigint[];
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

CREATE FUNCTION public.xotero_reachable_admins() RETURNS TABLE(user_id bigint)
    LANGUAGE sql STABLE
    AS $$
    select a.user_id from instance_admins a
    join users u on u.id=a.user_id and u.disabled_at is null
    join personal_libraries p on p.user_id=u.id
    join library l on l.id=p.library_id and l.kind=p.library_kind
    where l.kind='personal'
      and (u.password_hash is not null
           or exists(select 1 from external_identities e where e.user_id=u.id))
$$;

CREATE FUNCTION public.xotero_sort_creator(data jsonb) RETURNS text
    LANGUAGE plpgsql IMMUTABLE STRICT
    AS $$
declare
    item_type text := data->>'itemType';
    primary_role text;
    names text[];
    role text;
begin
    if item_type in ('note', 'attachment', 'annotation') or jsonb_typeof(data->'creators') is distinct from 'array' then
        return null;
    end if;
    primary_role := case item_type
        when 'artwork' then 'artist'
        when 'audioRecording' then 'performer'
        when 'bill' then 'sponsor'
        when 'computerProgram' then 'programmer'
        when 'film' then 'director'
        when 'hearing' then 'contributor'
        when 'interview' then 'interviewee'
        when 'map' then 'cartographer'
        when 'patent' then 'inventor'
        when 'podcast' then 'podcaster'
        when 'presentation' then 'presenter'
        when 'radioBroadcast' then 'creator'
        when 'tvBroadcast' then 'director'
        when 'videoRecording' then 'creator'
        else 'author'
    end;
    foreach role in array array[primary_role, 'editor', 'contributor'] loop
        names := public.xotero_sort_creators(data->'creators', role);
        case cardinality(names)
            when 0 then continue;
            when 1 then return nullif(public.xotero_utf8_prefix(names[1], 50), '');
            when 2 then return public.xotero_utf8_prefix(names[1] || ' and ' || names[2], 50);
            else return public.xotero_utf8_prefix(names[1] || ' et al.', 50);
        end case;
    end loop;
    return null;
end
$$;

CREATE FUNCTION public.xotero_sort_creators(creators jsonb, role text) RETURNS text[]
    LANGUAGE sql IMMUTABLE PARALLEL SAFE
    AS $$
    select array(
        select coalesce(c->>'lastName', c->>'name', '')
        from jsonb_array_elements(
            case when jsonb_typeof(creators) = 'array' then creators else '[]'::jsonb end
        ) with ordinality as names(c, ord)
        where c->>'creatorType' = role
        order by ord
    )
$$;

CREATE FUNCTION public.xotero_sort_title(title text) RETURNS text
    LANGUAGE sql IMMUTABLE STRICT
    AS $_$
    select case
        when title = '0' then ''
        when left(normalized, 5) = left(title, 5) then title
        else public.xotero_utf8_prefix(normalized, 79)
    end
    from (select regexp_replace(
        title, $pattern$^[[({"'“‘ -]([^\n]*?)[])}"'”’ -]*(\n?)$$pattern$, '\1\2'
    ) as normalized) as sort_key;
$_$;

CREATE FUNCTION public.xotero_tag_names(data jsonb) RETURNS text[]
    LANGUAGE sql IMMUTABLE
    AS $$
    select coalesce(array(
        select t->>'tag'
        from jsonb_array_elements(
            case when jsonb_typeof(data->'tags') = 'array'
                 then data->'tags' else '[]'::jsonb end) t
        where jsonb_typeof(t) = 'object' and t->>'tag' is not null
    ), '{}')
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

CREATE FUNCTION public.xotero_utf8_prefix(value text, max_bytes integer) RETURNS text
    LANGUAGE plpgsql IMMUTABLE STRICT
    AS $$
begin
    value := left(value, max_bytes);
    while octet_length(value) > max_bytes loop
        value := left(value, -1);
    end loop;
    return value;
end
$$;

CREATE TABLE public.api_key_all_groups_permissions (
    api_key_id bigint NOT NULL,
    library boolean DEFAULT false NOT NULL,
    write boolean DEFAULT false NOT NULL,
    CONSTRAINT api_key_all_groups_permissions_write_requires_library CHECK ((library OR (NOT write)))
);

CREATE TABLE public.api_key_group_permissions (
    api_key_id bigint NOT NULL,
    user_id bigint NOT NULL,
    group_id bigint NOT NULL,
    library boolean DEFAULT false NOT NULL,
    write boolean DEFAULT false NOT NULL,
    policy_limited boolean DEFAULT false NOT NULL,
    CONSTRAINT api_key_group_permissions_write_requires_library CHECK ((library OR (NOT write)))
);

CREATE TABLE public.api_key_user_permissions (
    api_key_id bigint NOT NULL,
    library boolean DEFAULT false NOT NULL,
    notes boolean DEFAULT false NOT NULL,
    write boolean DEFAULT false NOT NULL,
    files boolean DEFAULT false NOT NULL,
    CONSTRAINT api_key_user_permissions_require_library CHECK ((library OR (NOT (notes OR write OR files))))
);

CREATE TABLE public.api_keys (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    name text NOT NULL,
    token_hash bytea NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    expires_at timestamp with time zone,
    CONSTRAINT api_keys_id_positive CHECK ((id > 0)),
    CONSTRAINT api_keys_name_nonempty CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT api_keys_sha256_length CHECK ((octet_length(token_hash) = 32))
);

ALTER TABLE public.api_keys ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.api_keys_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.audit_events (
    id bigint NOT NULL,
    actor_user_id bigint,
    subject_user_id bigint,
    action public.audit_action NOT NULL,
    outcome public.audit_outcome NOT NULL,
    request_id uuid NOT NULL,
    occurred_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    subject_key_id bigint,
    subject_group_id bigint,
    CONSTRAINT audit_events_actor_user_id_check CHECK ((actor_user_id > 0)),
    CONSTRAINT audit_events_subject_group_id_check CHECK ((subject_group_id > 0)),
    CONSTRAINT audit_events_subject_key_id_check CHECK ((subject_key_id > 0)),
    CONSTRAINT audit_events_subject_user_id_check CHECK ((subject_user_id > 0))
);

ALTER TABLE public.audit_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.authorization_codes (
    code_hash bytea NOT NULL,
    user_id bigint NOT NULL,
    remember boolean NOT NULL,
    redirect_uri text NOT NULL,
    code_challenge text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    session_id bigint,
    CONSTRAINT authorization_codes_code_challenge_check CHECK ((code_challenge ~ '^[A-Za-z0-9_-]{43}$'::text)),
    CONSTRAINT authorization_codes_code_hash_check CHECK ((octet_length(code_hash) = 32)),
    CONSTRAINT authorization_codes_redirect_uri_check CHECK ((redirect_uri ~* '^https://[^#]+$'::text))
);

CREATE TABLE public.blob_retirements (
    blob_key text NOT NULL,
    not_before timestamp with time zone NOT NULL,
    state text DEFAULT 'queued'::text NOT NULL,
    retry_after timestamp with time zone DEFAULT '-infinity'::timestamp with time zone NOT NULL,
    attempts bigint DEFAULT 0 NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT blob_retirements_attempts_check CHECK ((attempts >= 0)),
    CONSTRAINT blob_retirements_blob_key_check CHECK ((btrim(blob_key) <> ''::text)),
    CONSTRAINT blob_retirements_check CHECK (((state = 'deleted'::text) = (deleted_at IS NOT NULL))),
    CONSTRAINT blob_retirements_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'claimed'::text, 'deleted'::text])))
);

CREATE TABLE public.bootstrap_state (
    name text NOT NULL,
    completed_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT bootstrap_state_name_check CHECK ((name = ANY (ARRAY['identity'::text, 'instance-admin'::text])))
);

CREATE TABLE public.deletion (
    library_id bigint NOT NULL,
    kind text NOT NULL,
    key text NOT NULL,
    version bigint NOT NULL,
    created_by_user_id bigint
);

CREATE TABLE public.external_identities (
    issuer text NOT NULL,
    subject text NOT NULL,
    user_id bigint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT external_identities_issuer_nonempty CHECK ((btrim(issuer) <> ''::text)),
    CONSTRAINT external_identities_subject_nonempty CHECK ((btrim(subject) <> ''::text))
);

CREATE TABLE public.file (
    library_id bigint NOT NULL,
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

CREATE TABLE public.fulltext (
    library_id bigint NOT NULL,
    item_key text NOT NULL,
    content text NOT NULL,
    indexed_chars bigint DEFAULT 0 NOT NULL,
    total_chars bigint DEFAULT 0 NOT NULL,
    indexed_pages bigint DEFAULT 0 NOT NULL,
    total_pages bigint DEFAULT 0 NOT NULL,
    version bigint NOT NULL
);

CREATE TABLE public.group_memberships (
    group_id bigint NOT NULL,
    user_id bigint NOT NULL,
    role text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT group_memberships_role_valid CHECK ((role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text])))
);

CREATE TABLE public.groups (
    id bigint NOT NULL,
    library_id bigint NOT NULL,
    library_kind text DEFAULT 'group'::text NOT NULL,
    owner_user_id bigint NOT NULL,
    owner_role text GENERATED ALWAYS AS ('owner'::text) STORED,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    url text DEFAULT ''::text NOT NULL,
    type text DEFAULT 'Private'::text NOT NULL,
    library_reading text DEFAULT 'members'::text NOT NULL,
    library_editing text DEFAULT 'members'::text NOT NULL,
    file_editing text DEFAULT 'members'::text NOT NULL,
    version bigint DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT groups_file_editing_valid CHECK ((file_editing = ANY (ARRAY['none'::text, 'admins'::text, 'members'::text]))),
    CONSTRAINT groups_id_positive CHECK ((id > 0)),
    CONSTRAINT groups_library_editing_valid CHECK ((library_editing = ANY (ARRAY['admins'::text, 'members'::text]))),
    CONSTRAINT groups_library_kind CHECK ((library_kind = 'group'::text)),
    CONSTRAINT groups_library_reading_valid CHECK ((library_reading = ANY (ARRAY['members'::text, 'all'::text]))),
    CONSTRAINT groups_name_nonempty CHECK ((btrim(name) <> ''::text)),
    CONSTRAINT groups_owner_role CHECK ((owner_role = 'owner'::text)),
    CONSTRAINT groups_private_type CHECK ((type = 'Private'::text)),
    CONSTRAINT groups_version_positive CHECK ((version > 0))
);

ALTER TABLE public.groups ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.groups_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.instance_admins (
    user_id bigint NOT NULL,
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
    id bigint NOT NULL,
    version bigint DEFAULT 0 NOT NULL,
    kind text NOT NULL,
    CONSTRAINT library_id_positive CHECK ((id > 0)),
    CONSTRAINT library_kind_valid CHECK ((kind = ANY (ARRAY['personal'::text, 'group'::text])))
);

ALTER TABLE public.library ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.library_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.login_sessions (
    token_hash bytea NOT NULL,
    user_id bigint,
    api_key_id bigint,
    client_type text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone DEFAULT (now() + '00:15:00'::interval) NOT NULL,
    completed_at timestamp with time zone,
    CONSTRAINT login_sessions_client_type_valid CHECK ((client_type = ANY (ARRAY['mac'::text, 'windows'::text, 'linux'::text, 'ios'::text, 'android'::text, 'unknown'::text]))),
    CONSTRAINT login_sessions_completion_valid CHECK ((((status = 'completed'::text) AND (user_id IS NOT NULL) AND (api_key_id IS NOT NULL) AND (completed_at IS NOT NULL)) OR ((status <> 'completed'::text) AND (api_key_id IS NULL) AND (completed_at IS NULL)))),
    CONSTRAINT login_sessions_expiry_valid CHECK ((expires_at > created_at)),
    CONSTRAINT login_sessions_sha256_length CHECK ((octet_length(token_hash) = 32)),
    CONSTRAINT login_sessions_status_valid CHECK ((status = ANY (ARRAY['pending'::text, 'completed'::text, 'cancelled'::text])))
);

CREATE TABLE public.object (
    library_id bigint NOT NULL,
    kind text NOT NULL,
    key text NOT NULL,
    version bigint NOT NULL,
    data jsonb NOT NULL,
    created_by_user_id bigint,
    last_modified_by_user_id bigint,
    item_type text GENERATED ALWAYS AS ((data ->> 'itemType'::text)) STORED,
    is_top boolean GENERATED ALWAYS AS ((COALESCE((data ->> 'parentItem'::text), ''::text) = ANY (ARRAY[''::text, 'false'::text]))) STORED,
    deleted boolean GENERATED ALWAYS AS ((COALESCE((data ->> 'deleted'::text), '0'::text) = ANY (ARRAY['1'::text, 'true'::text]))) STORED,
    search_text text GENERATED ALWAYS AS (public.xotero_item_text(data)) STORED,
    collection_keys text[] GENERATED ALWAYS AS (public.xotero_collection_keys(data)) STORED,
    date_year text GENERATED ALWAYS AS ("substring"((data ->> 'date'::text), '\m\d{4}\M'::text)) STORED,
    tag_names text[] GENERATED ALWAYS AS (public.xotero_tag_names(data)) STORED,
    sort_creator text GENERATED ALWAYS AS (
CASE
    WHEN (kind = 'item'::text) THEN public.xotero_sort_creator(data)
    ELSE NULL::text
END) STORED COLLATE public.xotero_item_sort,
    sort_title text GENERATED ALWAYS AS (
CASE
    WHEN (kind = 'item'::text) THEN public.xotero_sort_title((data ->> 'title'::text))
    ELSE NULL::text
END) STORED COLLATE public.xotero_item_sort
);

CREATE TABLE public.pending_uploads (
    token_hash bytea NOT NULL,
    library_id bigint NOT NULL,
    group_id bigint,
    authorizer_key_hash bytea,
    bootstrap_user_id bigint,
    item_key text NOT NULL,
    expected_md5 text,
    blob_key text NOT NULL,
    md5 text NOT NULL,
    filename text NOT NULL,
    filesize bigint NOT NULL,
    mtime bigint NOT NULL,
    state text DEFAULT 'authorized'::text NOT NULL,
    gc_attempted_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone DEFAULT (now() + '01:00:00'::interval) NOT NULL,
    upload_md5 text NOT NULL,
    compressed boolean DEFAULT false NOT NULL,
    web_session_hash bytea,
    session_id bigint,
    CONSTRAINT pending_uploads_authorizer_key_hash_length CHECK ((octet_length(authorizer_key_hash) = 32)),
    CONSTRAINT pending_uploads_blob_key_nonempty CHECK ((btrim(blob_key) <> ''::text)),
    CONSTRAINT pending_uploads_check CHECK (((web_session_hash IS NULL) OR ((octet_length(web_session_hash) = 32) AND (bootstrap_user_id IS NULL)))),
    CONSTRAINT pending_uploads_expiry_valid CHECK ((expires_at > created_at)),
    CONSTRAINT pending_uploads_filesize_nonnegative CHECK ((filesize >= 0)),
    CONSTRAINT pending_uploads_item_key_nonempty CHECK ((btrim(item_key) <> ''::text)),
    CONSTRAINT pending_uploads_one_authorizer CHECK ((((authorizer_key_hash IS NULL) <> (session_id IS NULL)) AND ((session_id IS NULL) OR ((bootstrap_user_id IS NULL) AND (web_session_hash IS NULL))))),
    CONSTRAINT pending_uploads_state_valid CHECK ((state = ANY (ARRAY['authorized'::text, 'uploading'::text, 'uploaded'::text, 'discarded'::text, 'deleting'::text]))),
    CONSTRAINT pending_uploads_token_hash_length CHECK ((octet_length(token_hash) = 32))
);

CREATE TABLE public.personal_libraries (
    user_id bigint NOT NULL,
    library_id bigint NOT NULL,
    library_kind text DEFAULT 'personal'::text NOT NULL,
    CONSTRAINT personal_libraries_kind CHECK ((library_kind = 'personal'::text))
);

CREATE TABLE public.refresh_tokens (
    token_hash bytea NOT NULL,
    session_id bigint NOT NULL,
    spent_at timestamp with time zone,
    CONSTRAINT refresh_tokens_token_hash_check CHECK ((octet_length(token_hash) = 32))
);

CREATE TABLE public.sessions (
    id bigint NOT NULL,
    user_id bigint NOT NULL,
    method text NOT NULL,
    remember boolean NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    verified_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    revoked_at timestamp with time zone,
    access_hash bytea NOT NULL,
    access_expires_at timestamp with time zone NOT NULL,
    CONSTRAINT sessions_access_hash_check CHECK ((octet_length(access_hash) = 32)),
    CONSTRAINT sessions_id_positive CHECK ((id > 0)),
    CONSTRAINT sessions_method_valid CHECK ((method = 'password'::text))
);

ALTER TABLE public.sessions ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.sessions_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.setting (
    library_id bigint NOT NULL,
    key text NOT NULL,
    version bigint NOT NULL,
    value jsonb NOT NULL
);

CREATE TABLE public.storage_policy (
    singleton boolean DEFAULT true NOT NULL,
    max_issued_presign_ttl bigint NOT NULL,
    CONSTRAINT storage_policy_max_issued_presign_ttl_check CHECK (((max_issued_presign_ttl >= 0) AND (max_issued_presign_ttl <= '4294967295'::bigint))),
    CONSTRAINT storage_policy_singleton_check CHECK (singleton)
);

CREATE TABLE public.users (
    id bigint NOT NULL,
    username text NOT NULL,
    display_name text NOT NULL,
    disabled_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    password_hash text,
    failed_logins integer DEFAULT 0 NOT NULL,
    locked_until timestamp with time zone,
    CONSTRAINT users_display_name_nonempty CHECK ((btrim(display_name) <> ''::text)),
    CONSTRAINT users_failed_logins_nonnegative CHECK ((failed_logins >= 0)),
    CONSTRAINT users_id_positive CHECK ((id > 0)),
    CONSTRAINT users_username_nonempty CHECK ((btrim(username) <> ''::text))
);

ALTER TABLE public.users ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.users_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);

CREATE TABLE public.web_challenges (
    token_hash bytea NOT NULL,
    browser_hash bytea NOT NULL,
    origin text NOT NULL,
    expires_at timestamp with time zone DEFAULT (clock_timestamp() + '00:10:00'::interval) NOT NULL,
    CONSTRAINT web_challenges_browser_hash_check CHECK ((octet_length(browser_hash) = 32)),
    CONSTRAINT web_challenges_token_hash_check CHECK ((octet_length(token_hash) = 32))
);

CREATE TABLE public.web_sessions (
    token_hash bytea NOT NULL,
    browser_hash bytea NOT NULL,
    csrf_hash bytea NOT NULL,
    origin text NOT NULL,
    user_id bigint NOT NULL,
    library_id bigint NOT NULL,
    issuer text NOT NULL,
    subject text NOT NULL,
    api_key_id bigint NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    expires_at timestamp with time zone DEFAULT (clock_timestamp() + '08:00:00'::interval) NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT web_sessions_browser_hash_check CHECK ((octet_length(browser_hash) = 32)),
    CONSTRAINT web_sessions_check CHECK ((expires_at > created_at)),
    CONSTRAINT web_sessions_csrf_hash_check CHECK ((octet_length(csrf_hash) = 32)),
    CONSTRAINT web_sessions_token_hash_check CHECK ((octet_length(token_hash) = 32))
);

ALTER TABLE ONLY public.api_key_all_groups_permissions
    ADD CONSTRAINT api_key_all_groups_permissions_pkey PRIMARY KEY (api_key_id);

ALTER TABLE ONLY public.api_key_group_permissions
    ADD CONSTRAINT api_key_group_permissions_pkey PRIMARY KEY (api_key_id, group_id);

ALTER TABLE ONLY public.api_key_user_permissions
    ADD CONSTRAINT api_key_user_permissions_pkey PRIMARY KEY (api_key_id);

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_id_user_id_key UNIQUE (id, user_id);

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_id_user_key UNIQUE (id, user_id);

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

ALTER TABLE ONLY public.deletion
    ADD CONSTRAINT deletion_pkey PRIMARY KEY (library_id, kind, key);

ALTER TABLE ONLY public.external_identities
    ADD CONSTRAINT external_identities_pkey PRIMARY KEY (issuer, subject);

ALTER TABLE ONLY public.file
    ADD CONSTRAINT file_pkey PRIMARY KEY (library_id, item_key);

ALTER TABLE ONLY public.fulltext
    ADD CONSTRAINT fulltext_pkey PRIMARY KEY (library_id, item_key);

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

ALTER TABLE ONLY public.library
    ADD CONSTRAINT library_id_kind_key UNIQUE (id, kind);

ALTER TABLE ONLY public.library
    ADD CONSTRAINT library_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.login_sessions
    ADD CONSTRAINT login_sessions_pkey PRIMARY KEY (token_hash);

ALTER TABLE ONLY public.object
    ADD CONSTRAINT object_pkey PRIMARY KEY (library_id, kind, key);

ALTER TABLE ONLY public.pending_uploads
    ADD CONSTRAINT pending_uploads_blob_key_key UNIQUE (blob_key);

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

ALTER TABLE ONLY public.setting
    ADD CONSTRAINT setting_pkey PRIMARY KEY (library_id, key);

ALTER TABLE ONLY public.storage_policy
    ADD CONSTRAINT storage_policy_pkey PRIMARY KEY (singleton);

ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);

ALTER TABLE ONLY public.web_challenges
    ADD CONSTRAINT web_challenges_pkey PRIMARY KEY (token_hash);

ALTER TABLE ONLY public.web_sessions
    ADD CONSTRAINT web_sessions_api_key_id_key UNIQUE (api_key_id);

ALTER TABLE ONLY public.web_sessions
    ADD CONSTRAINT web_sessions_pkey PRIMARY KEY (token_hash);

CREATE INDEX api_keys_user_id_idx ON public.api_keys USING btree (user_id);

CREATE INDEX audit_events_request_id_idx ON public.audit_events USING btree (request_id);

CREATE INDEX blob_retirements_due_idx ON public.blob_retirements USING btree (not_before, retry_after) WHERE (state <> 'deleted'::text);

CREATE INDEX deletion_version_idx ON public.deletion USING btree (library_id, version);

CREATE INDEX external_identities_user_id_idx ON public.external_identities USING btree (user_id);

CREATE INDEX file_blob_key_idx ON public.file USING btree (blob_key);

CREATE INDEX fulltext_content_trgm_idx ON public.fulltext USING gin (content public.gin_trgm_ops);

CREATE INDEX fulltext_version_idx ON public.fulltext USING btree (library_id, version);

CREATE UNIQUE INDEX group_memberships_one_owner_idx ON public.group_memberships USING btree (group_id) WHERE (role = 'owner'::text);

CREATE INDEX group_memberships_user_id_idx ON public.group_memberships USING btree (user_id, group_id);

CREATE UNIQUE INDEX invitations_open_username_idx ON public.invitations USING btree (lower(username)) WHERE (accepted_at IS NULL);

CREATE INDEX login_sessions_expires_at_idx ON public.login_sessions USING btree (expires_at);

CREATE INDEX login_sessions_user_id_idx ON public.login_sessions USING btree (user_id);

CREATE INDEX object_collection_keys_idx ON public.object USING gin (collection_keys) WHERE (kind = 'item'::text);

CREATE INDEX object_item_type_idx ON public.object USING btree (item_type) WHERE (kind = 'item'::text);

CREATE INDEX object_search_text_trgm_idx ON public.object USING gin (search_text public.gin_trgm_ops) WHERE (kind = 'item'::text);

CREATE INDEX object_sort_creator_idx ON public.object USING btree (library_id, sort_creator, version, key) WHERE ((kind = 'item'::text) AND (NOT deleted));

CREATE INDEX object_tag_names_idx ON public.object USING gin (tag_names) WHERE (kind = 'item'::text);

CREATE INDEX object_version_idx ON public.object USING btree (library_id, kind, version);

CREATE INDEX pending_uploads_expires_at_idx ON public.pending_uploads USING btree (expires_at);

CREATE UNIQUE INDEX refresh_tokens_current_idx ON public.refresh_tokens USING btree (session_id) WHERE (spent_at IS NULL);

CREATE INDEX refresh_tokens_session_id_idx ON public.refresh_tokens USING btree (session_id);

CREATE INDEX sessions_user_id_idx ON public.sessions USING btree (user_id);

CREATE INDEX web_challenges_browser_idx ON public.web_challenges USING btree (browser_hash);

CREATE UNIQUE INDEX users_username_lower_idx ON public.users USING btree (lower(username));

CREATE UNIQUE INDEX web_sessions_live_browser_idx ON public.web_sessions USING btree (browser_hash) WHERE (revoked_at IS NULL);

CREATE TRIGGER deletion_personal_item_version AFTER INSERT OR UPDATE OF version ON public.deletion FOR EACH ROW EXECUTE FUNCTION public.notify_personal_item_version();

CREATE TRIGGER object_personal_item_version AFTER INSERT OR UPDATE OF version ON public.object FOR EACH ROW EXECUTE FUNCTION public.notify_personal_item_version();

CREATE TRIGGER pending_uploads_scope BEFORE INSERT ON public.pending_uploads FOR EACH ROW EXECUTE FUNCTION public.xotero_pending_scope();

CREATE TRIGGER users_password_forgets_authorization_codes AFTER UPDATE OF password_hash ON public.users FOR EACH ROW EXECUTE FUNCTION public.xotero_forget_authorization_codes();

CREATE TRIGGER users_username_not_invited BEFORE INSERT OR UPDATE OF username ON public.users FOR EACH ROW EXECUTE FUNCTION public.xotero_username_not_invited();

ALTER TABLE ONLY public.api_key_all_groups_permissions
    ADD CONSTRAINT api_key_all_groups_permissions_api_key_id_fkey FOREIGN KEY (api_key_id) REFERENCES public.api_keys(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.api_key_group_permissions
    ADD CONSTRAINT api_key_group_permissions_key_owner_fk FOREIGN KEY (api_key_id, user_id) REFERENCES public.api_keys(id, user_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.api_key_group_permissions
    ADD CONSTRAINT api_key_group_permissions_membership_fk FOREIGN KEY (group_id, user_id) REFERENCES public.group_memberships(group_id, user_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.api_key_user_permissions
    ADD CONSTRAINT api_key_user_permissions_api_key_id_fkey FOREIGN KEY (api_key_id) REFERENCES public.api_keys(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.api_keys
    ADD CONSTRAINT api_keys_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.authorization_codes
    ADD CONSTRAINT authorization_codes_session_id_fkey FOREIGN KEY (session_id) REFERENCES public.sessions(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.authorization_codes
    ADD CONSTRAINT authorization_codes_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.deletion
    ADD CONSTRAINT deletion_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.deletion
    ADD CONSTRAINT deletion_library_id_fkey FOREIGN KEY (library_id) REFERENCES public.library(id);

ALTER TABLE ONLY public.external_identities
    ADD CONSTRAINT external_identities_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.file
    ADD CONSTRAINT file_library_id_fkey FOREIGN KEY (library_id) REFERENCES public.library(id);

ALTER TABLE ONLY public.fulltext
    ADD CONSTRAINT fulltext_library_id_fkey FOREIGN KEY (library_id) REFERENCES public.library(id);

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

ALTER TABLE ONLY public.login_sessions
    ADD CONSTRAINT login_sessions_api_key_owner_fk FOREIGN KEY (api_key_id, user_id) REFERENCES public.api_keys(id, user_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.login_sessions
    ADD CONSTRAINT login_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id) ON DELETE CASCADE;

ALTER TABLE ONLY public.object
    ADD CONSTRAINT object_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.object
    ADD CONSTRAINT object_last_modified_by_user_id_fkey FOREIGN KEY (last_modified_by_user_id) REFERENCES public.users(id) ON DELETE SET NULL;

ALTER TABLE ONLY public.object
    ADD CONSTRAINT object_library_id_fkey FOREIGN KEY (library_id) REFERENCES public.library(id);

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

ALTER TABLE ONLY public.setting
    ADD CONSTRAINT setting_library_id_fkey FOREIGN KEY (library_id) REFERENCES public.library(id);

ALTER TABLE ONLY public.web_sessions
    ADD CONSTRAINT web_sessions_api_key_id_user_id_fkey FOREIGN KEY (api_key_id, user_id) REFERENCES public.api_keys(id, user_id) ON DELETE CASCADE;

ALTER TABLE ONLY public.web_sessions
    ADD CONSTRAINT web_sessions_library_id_fkey FOREIGN KEY (library_id) REFERENCES public.library(id);

ALTER TABLE ONLY public.web_sessions
    ADD CONSTRAINT web_sessions_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);

INSERT INTO public.storage_policy (singleton, max_issued_presign_ttl) VALUES (TRUE, 0);
