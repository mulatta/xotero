create function xotero_sort_title(title text) returns text
language sql immutable strict as $function$
    select case
        when title = '0' then ''
        when left(normalized, 5) = left(title, 5) then title
        else public.xotero_utf8_prefix(normalized, 79)
    end
    from (select regexp_replace(
        title, $pattern$^[[({"'“‘ -]([^\n]*?)[])}"'”’ -]*(\n?)$$pattern$, '\1\2'
    ) as normalized) as sort_key;
$function$;

alter table object
    add column sort_title text collate xotero_item_sort
        generated always as (case when kind = 'item' then xotero_sort_title(data->>'title') end) stored;
