do $migration$
begin
    if exists (
        select 1
        from pg_catalog.pg_class named_index
        where named_index.oid = pg_catalog.to_regclass('public.object_version_idx')
          and not exists (
              select 1
              from pg_catalog.pg_index definition
              join pg_catalog.pg_am method on method.oid = named_index.relam
              where definition.indexrelid = named_index.oid
                and definition.indrelid = pg_catalog.to_regclass('public.object')
                and method.amname = 'btree'
                and definition.indisvalid
                and definition.indpred is null
                and definition.indnkeyatts >= 3
                and array(
                    select attribute.attname::text
                    from unnest(definition.indkey::smallint[]) with ordinality as index_key(attnum, key_offset)
                    join pg_catalog.pg_attribute attribute
                      on attribute.attrelid = definition.indrelid
                     and attribute.attnum = index_key.attnum
                    where index_key.key_offset <= 3
                    order by index_key.key_offset
                ) = array['library_id', 'kind', 'version']
          )
    ) then
        raise exception 'public.object_version_idx must be a valid non-partial B-tree on public.object starting with (library_id, kind, version); review and correct the index before retrying migration';
    end if;
end;
$migration$;
