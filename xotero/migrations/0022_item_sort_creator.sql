create collation xotero_item_sort (provider = icu, locale = 'und-u-ks-level1', deterministic = false);

create function xotero_utf8_prefix(value text, max_bytes int) returns text
language plpgsql immutable strict as $$
begin
    value := left(value, max_bytes);
    while octet_length(value) > max_bytes loop
        value := left(value, -1);
    end loop;
    return value;
end
$$;

create function xotero_sort_creators(creators jsonb, role text) returns text[]
language sql immutable parallel safe as $$
    select array(
        select coalesce(c->>'lastName', c->>'name', '')
        from jsonb_array_elements(
            case when jsonb_typeof(creators) = 'array' then creators else '[]'::jsonb end
        ) with ordinality as names(c, ord)
        where c->>'creatorType' = role
        order by ord
    )
$$;

create function xotero_sort_creator(data jsonb) returns text
language plpgsql immutable strict as $$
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

alter table object
    add column sort_creator text collate xotero_item_sort
        generated always as (case when kind = 'item' then xotero_sort_creator(data) end) stored;

create index object_sort_creator_idx on object (library_id, sort_creator asc nulls last, version, key)
    where kind = 'item' and not deleted;
