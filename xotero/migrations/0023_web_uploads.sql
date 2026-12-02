alter table pending_uploads
    add column web_session_hash bytea
        check (web_session_hash is null or (
            octet_length(web_session_hash) = 32
            and group_id is null and bootstrap_user_id is null
        ));
