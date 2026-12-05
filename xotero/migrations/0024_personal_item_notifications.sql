create function notify_personal_item_version() returns trigger
language plpgsql as $$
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

create trigger object_personal_item_version
after insert or update of version on object
for each row execute function notify_personal_item_version();

create trigger deletion_personal_item_version
after insert or update of version on deletion
for each row execute function notify_personal_item_version();
