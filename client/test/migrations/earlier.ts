export const earlier = `
drop table search;
create table search(
  copy int not null,
  record int not null,
  text text not null,
  primary key(copy, record)
) strict, without rowid;
insert into search select copy, record, coalesce(title_key, '') from entry;
drop index entry_parent;
create index entry_parent on entry(copy, parent) where parent is not null;
`;

export const beforeCut = `
alter table copy drop column cut;
`;
