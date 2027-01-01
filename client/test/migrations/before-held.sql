pragma foreign_keys = off;
pragma writable_schema = on;
insert into sqlite_schema values('table', 'search', 'search', 0, 'CREATE VIRTUAL TABLE search using fts5(
  text,
  content = '''',
  contentless_delete = 1,
  tokenize = "unicode61 remove_diacritics 0 categories ''L* M* N* P* S* C*''"
)');
CREATE TABLE meta(
  key text primary key,
  value any not null
) strict, without rowid;
CREATE TABLE epoch(
  rank integer primary key,
  uid blob not null unique check(length(uid) = 16)
) strict;
CREATE TABLE library(
  id integer primary key,
  uid blob not null unique check(length(uid) = 16),
  kind text not null check(kind in ('personal', 'group')),
  team blob check(length(team) = 16),
  state text not null default 'open' check(state in ('open', 'hidden', 'lost', 'halted')),
  role text check(role in ('owner', 'admin', 'member')),
  can_write int not null check(can_write in (0, 1)),
  can_read_files int not null check(can_read_files in (0, 1)),
  can_write_files int not null check(can_write_files in (0, 1)),
  head int not null default 0 check(head >= 0),
  skew int not null default 0,
  shown int references copy(id),
  check((kind = 'group') = (team is not null)),
  check(state <> 'lost' or shown is null)
) strict;
CREATE TABLE record(
  id integer primary key,
  library int not null references library(id),
  uid blob not null check(length(uid) = 16),
  kind text,
  unique(library, uid)
) strict;
CREATE TABLE edit(
  seq integer primary key,
  id blob not null unique check(length(id) = 16),
  library int not null references library(id),
  time int not null,
  command text,
  record int not null references record(id),
  cell text,
  base blob check(length(base) = 16),
  state text not null,
  sent int not null default 0 check(sent in (0, 1)),
  due int,
  tries int not null default 0,
  out int,
  cause text,
  aside_by text,
  resent int,
  successor blob references edit(id) deferrable initially deferred,
  epoch int references epoch(rank),
  number int check(number > 0),
  version blob check(length(version) = 16),
  check(case state
    when 'replaced' then command is null
    when 'dismissed' then command is null
    when 'applied' then 1
    else command is not null end),
  check(case state
    when 'aside' then cause is not null and cause in ('400', '413', '500', 'behind')
    when 'refused' then cause is not null and
      (cause in ('conflict', 'gone', 'denied', 'file_missing', 'device') or cause glob 'invalid:?*')
    when 'dismissed' then 1
    else cause is null end),
  check(case state
    when 'waiting' then due is null or sent = 1
    when 'aside' then (due is null) = (cause = 'behind')
    else due is null end),
  check((state = 'replaced') = (successor is not null)),
  check((state = 'applied') = (epoch is not null)),
  check((epoch is null) = (version is null)),
  check(number is null or epoch is not null),
  check(state <> 'applied' or number is not null or version = id)
) strict;
CREATE TABLE write(
  edit int not null references edit(seq),
  record int not null references record(id),
  cell text not null,
  value text not null,
  primary key(record, cell, edit)
) strict, without rowid;
CREATE TABLE need(
  edit int not null references edit(seq),
  on_edit int not null references edit(seq),
  primary key(edit, on_edit),
  check(on_edit < edit)
) strict, without rowid;
CREATE TABLE file(
  sha256 blob primary key check(length(sha256) = 32),
  size int not null check(size > 0)
) strict, without rowid;
CREATE TABLE file_use(
  library int not null references library(id),
  attachment int not null references record(id),
  sha256 blob not null references file(sha256),
  pinned int not null default 0 check(pinned in (0, 1)),
  opened int not null,
  primary key(library, attachment)
) strict, without rowid;
CREATE TABLE upload(
  id integer primary key,
  uid blob not null unique check(length(uid) = 16),
  library int not null references library(id),
  attachment int not null references record(id),
  base blob check(length(base) = 16),
  sha256 blob references file(sha256),
  filename text not null,
  content_type text not null,
  kept int,
  state text not null
    check(state in ('waiting', 'posting', 'commanded', 'text', 'stopped', 'over')),
  ticket blob check(length(ticket) = 16),
  edit blob unique references edit(id),
  first int,
  due int,
  tries int not null default 0,
  cause text,
  check((state = 'over') = (sha256 is null)),
  check((state = 'posting') = (ticket is not null)),
  check((state in ('commanded', 'text')) = (edit is not null)),
  check(edit is null or first is not null),
  check(state <> 'stopped' or cause is not null),
  check(cause is null or state in ('waiting', 'posting', 'stopped'))
) strict;
CREATE TABLE copy(
  id integer primary key autoincrement,
  library int not null references library(id),
  epoch int not null references epoch(rank),
  reads int not null,
  unread int not null default 0 check(unread in (0, 1)),
  cursor int not null default 0 check(cursor >= 0),
  goal int check(goal >= 0),
  bulk int not null check(bulk in (0, 1)),
  cut int not null default 0 check(cut in (0, 1)),
  check(cursor = 0 or goal is not null)
) strict;
CREATE TABLE account(
  id integer primary key,
  uid blob not null unique check(length(uid) = 16)
) strict;
CREATE TABLE cell(
  copy int not null,
  record int not null,
  name text not null,
  value text,
  version blob not null,
  number int not null,
  account int not null,
  time text,
  primary key(copy, record, name)
) strict, without rowid;
CREATE TABLE entry(
  copy int not null,
  record int not null,
  kind text not null,
  parent int,
  trashed int not null,
  type text,
  title text,
  creators text,
  year int,
  title_key text,
  creators_key text,
  added text,
  account int,
  listed int not null check(listed in (0, 1)),
  primary key(copy, record)
) strict, without rowid;
CREATE TABLE member(
  copy int not null,
  name text not null,
  record int not null,
  primary key(copy, name, record)
) strict, without rowid;
CREATE TABLE 'search_data'(id INTEGER PRIMARY KEY, block BLOB);
CREATE TABLE 'search_idx'(segid, term, pgno, PRIMARY KEY(segid, term)) WITHOUT ROWID;
CREATE TABLE 'search_docsize'(id INTEGER PRIMARY KEY, sz BLOB, origin INTEGER);
CREATE TABLE 'search_config'(k PRIMARY KEY, v) WITHOUT ROWID;
insert into meta values('account', X'E2F4A6B81C3D4E5F8A9B0C1D2E3F4A5B');
insert into meta values('build', 'the build that made this');
insert into meta values('groups due', 1);
insert into meta values('life', '0123456789abcdef0123456789abcdef');
insert into meta values('server', 'fedcba9876543210');
insert into meta values('session', '{"state":"live","access":"xoa0000000000000000000000000000000000000000000000000000000000000000","refresh":"xor0000000000000000000000000000000000000000000000000000000000000000","until":1797675060072}');
insert into meta values('term', 3);
insert into epoch values(1, X'3C9E1F527A484D069B215E8F0A6C4D17');
insert into epoch values(2, X'B7A2D9E41C634F858D0A6E3B5C7F9A21');
insert into library values(1, X'8D4B6F0A2C1E4A39B7F51E3C5A7D9B02', 'personal', NULL, 'open', 'owner', 1, 1, 1, 9, -5000, 6);
insert into library values(2, X'5A0C8E2F9D6B4B17A3C4E6F8A0B2D4C6', 'group', X'5A0C8E2F9D6B4B17A3C4E6F8A0B2D4C6', 'open', 'owner', 1, 1, 1, 9, -5000, 2);
insert into library values(3, X'7B1D5F3A0C2E4D6F9A8B000000000001', 'group', X'7B1D5F3A0C2E4D6F9A8B000000000001', 'hidden', 'owner', 1, 1, 1, 9, -5000, 3);
insert into library values(4, X'7B1D5F3A0C2E4D6F9A8B000000000002', 'group', X'7B1D5F3A0C2E4D6F9A8B000000000002', 'halted', 'owner', 1, 1, 1, 9, -5000, 4);
insert into library values(5, X'7B1D5F3A0C2E4D6F9A8B000000000003', 'group', X'7B1D5F3A0C2E4D6F9A8B000000000003', 'lost', 'owner', 1, 1, 1, 9, -5000, NULL);
insert into record values(1, 1, X'01A28DBE79007C1A9E44000000000001', 'item');
insert into record values(2, 1, X'01A28DBE79007C1A9E44000000000002', 'item');
insert into record values(3, 1, X'01A28DBE79007C1A9E44000000000004', 'note');
insert into record values(4, 1, X'01A28DBE79007C1A9E44000000000003', 'item');
insert into record values(5, 2, X'01A28DBE79007C1A9E44000000000001', 'item');
insert into record values(6, 2, X'01A28DBE79007C1A9E44000000000002', 'item');
insert into record values(7, 2, X'01A28DBE79007C1A9E44000000000004', 'note');
insert into record values(8, 2, X'01A28DBE79007C1A9E44000000000003', 'item');
insert into record values(9, 3, X'01A28DBE79007C1A9E44000000000001', 'item');
insert into record values(10, 3, X'01A28DBE79007C1A9E44000000000002', 'item');
insert into record values(11, 3, X'01A28DBE79007C1A9E44000000000004', 'note');
insert into record values(12, 3, X'01A28DBE79007C1A9E44000000000003', 'item');
insert into record values(13, 4, X'01A28DBE79007C1A9E44000000000001', 'item');
insert into record values(14, 4, X'01A28DBE79007C1A9E44000000000002', 'item');
insert into record values(15, 4, X'01A28DBE79007C1A9E44000000000004', 'note');
insert into record values(16, 4, X'01A28DBE79007C1A9E44000000000003', 'item');
insert into record values(17, 5, X'01A28DBE79007C1A9E44000000000001', 'item');
insert into record values(18, 5, X'01A28DBE79007C1A9E44000000000002', 'item');
insert into record values(19, 5, X'01A28DBE79007C1A9E44000000000004', 'note');
insert into record values(20, 5, X'01A28DBE79007C1A9E44000000000003', 'item');
insert into record values(21, 2, X'01A28DBE79007C1A9E44000000000006', 'item');
insert into record values(22, 1, X'01A28DBE79007C1A9E44000000000005', 'attachment');
insert into record values(23, 2, X'01A28DBE79007C1A9E44000000000005', 'attachment');
insert into edit values(1, X'01A28DBF63A874D98F1B000000000001', 1, 1797674460072, NULL, 1, 'title', X'01A28DBF63A874D98F1B000000000901', 'applied', 1, NULL, 0, NULL, NULL, NULL, NULL, NULL, 1, 10, X'01A28DBF63A874D98F1B000000000001');
insert into edit values(2, X'01A28DBF63A874D98F1B000000000002', 1, 1797674460072, NULL, 1, 'tag:equal', NULL, 'applied', 1, NULL, 0, NULL, NULL, NULL, NULL, NULL, 1, 3, X'01A28DBF63A874D98F1B000000000903');
insert into edit values(3, X'01A28DBF63A874D98F1B000000000003', 1, 1797674460072, NULL, 1, 'date', NULL, 'replaced', 0, NULL, 0, NULL, NULL, NULL, NULL, X'01A28DBF63A874D98F1B000000000004', NULL, NULL, NULL);
insert into edit values(4, X'01A28DBF63A874D98F1B000000000004', 1, 1797674460072, '{"type":"item.set","item":"01a28dbe-7900-7c1a-9e44-000000000001","field":"date","value":"2020","base":null,"id":"01a28dbf-63a8-74d9-8f1b-000000000004"}', 1, 'date', NULL, 'waiting', 1, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(5, X'01A28DBF63A874D98F1B000000000005', 1, 1797674460072, '{"type":"item.set","item":"01a28dbe-7900-7c1a-9e44-000000000001","field":"date","value":"1999","base":null,"id":"01a28dbf-63a8-74d9-8f1b-000000000005"}', 1, 'date', NULL, 'refused', 0, NULL, 0, NULL, 'device', NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(6, X'01A28DBF63A874D98F1B000000000006', 1, 1797674460072, '{"type":"item.set","item":"01a28dbe-7900-7c1a-9e44-000000000002","field":"title","value":"A conflict","base":"01a28dbf-63a8-74d9-8f1b-000000000902","id":"01a28dbf-63a8-74d9-8f1b-000000000006"}', 2, 'title', X'01A28DBF63A874D98F1B000000000902', 'refused', 1, NULL, 0, NULL, 'conflict', NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(7, X'01A28DBF63A874D98F1B000000000007', 1, 1797674460072, '{"type":"item.tag","item":"01a28dbe-7900-7c1a-9e44-000000000001","tag":"denied","present":true,"base":null,"id":"01a28dbf-63a8-74d9-8f1b-000000000007"}', 1, 'tag:denied', NULL, 'refused', 1, NULL, 0, NULL, 'denied', NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(8, X'01A28DBF63A874D98F1B000000000008', 1, 1797674460072, '{"type":"note.set_text","note":"01a28dbe-7900-7c1a-9e44-000000000004","text":"<p>Refused</p>","base":"01a28dbf-63a8-74d9-8f1b-000000000903","id":"01a28dbf-63a8-74d9-8f1b-000000000008"}', 3, 'text', X'01A28DBF63A874D98F1B000000000903', 'refused', 1, NULL, 0, NULL, 'invalid:value', NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(9, X'01A28DBF63A874D98F1B000000000009', 1, 1797674460072, '{"type":"item.set","item":"01a28dbe-7900-7c1a-9e44-000000000003","field":"title","value":"Expired","base":null,"id":"01a28dbf-63a8-74d9-8f1b-000000000009"}', 4, 'title', NULL, 'expired', 1, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(10, X'01A28DBF63A874D98F1B000000000010', 1, 1797674460072, '{"type":"item.tag","item":"01a28dbe-7900-7c1a-9e44-000000000001","tag":"early","present":true,"base":null,"id":"01a28dbf-63a8-74d9-8f1b-000000000010"}', 1, 'tag:early', NULL, 'waiting', 1, 1797588060072, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(11, X'01A28DBF63A874D98F1B000000000011', 1, 1797674460072, NULL, 1, 'tag:given up', NULL, 'dismissed', 1, NULL, 0, NULL, 'conflict', NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(12, X'01A28DBF63A874D98F1B000000000012', 1, 1797674460072, '{"type":"item.tag","item":"01a28dbe-7900-7c1a-9e44-000000000001","tag":"too large","present":true,"base":null,"id":"01a28dbf-63a8-74d9-8f1b-000000000012"}', 1, 'tag:too large', NULL, 'aside', 1, 1797760860072, 1, NULL, '413', 'fedcba9876543210', 1797674465072, NULL, NULL, NULL, NULL);
insert into edit values(13, X'01A28DBF63A874D98F1B000000000020', 2, 1797674460072, '{"type":"item.create","item":"01a28dbe-7900-7c1a-9e44-000000000006","values":{"title":"Put aside"},"id":"01a28dbf-63a8-74d9-8f1b-000000000020"}', 21, NULL, NULL, 'aside', 0, 1797674520072, 1, NULL, '500', '0123456789abcdef', NULL, NULL, NULL, NULL, NULL);
insert into edit values(14, X'01A28DBF63A874D98F1B000000000021', 2, 1797674460072, '{"type":"item.set","item":"01a28dbe-7900-7c1a-9e44-000000000006","field":"title","value":"Behind it","base":"01a28dbf-63a8-74d9-8f1b-000000000020","id":"01a28dbf-63a8-74d9-8f1b-000000000021"}', 21, 'title', X'01A28DBF63A874D98F1B000000000020', 'aside', 0, NULL, 0, NULL, 'behind', NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(15, X'01A28DBF63A874D98F1B000000000022', 2, 1797674460072, '{"type":"item.set","item":"01a28dbe-7900-7c1a-9e44-000000000001","field":"title","value":"Proves its base","base":"01a28dbf-63a8-74d9-8f1b-000000000901","id":"01a28dbf-63a8-74d9-8f1b-000000000022"}', 5, 'title', X'01A28DBF63A874D98F1B000000000901', 'applied', 1, NULL, 0, NULL, NULL, NULL, NULL, NULL, 1, NULL, X'01A28DBF63A874D98F1B000000000022');
insert into edit values(16, X'01A28DBF63A874D98F1B000000000023', 2, 1797674460072, '{"type":"item.set","item":"01a28dbe-7900-7c1a-9e44-000000000001","field":"title","value":"Again","base":"01a28dbf-63a8-74d9-8f1b-000000000022","id":"01a28dbf-63a8-74d9-8f1b-000000000023"}', 5, 'title', X'01A28DBF63A874D98F1B000000000022', 'applied', 1, NULL, 0, NULL, NULL, NULL, NULL, NULL, 1, 12, X'01A28DBF63A874D98F1B000000000023');
insert into edit values(17, X'01A28DBF63A874D98F1B000000000024', 2, 1797674460072, '{"type":"item.tag","item":"01a28dbe-7900-7c1a-9e44-000000000001","tag":"broken","present":true,"base":null,"id":"01a28dbf-63a8-74d9-8f1b-000000000024"}', 5, 'tag:broken', NULL, 'aside', 0, 1797760860072, 1, NULL, '400', '0123456789abcdef', NULL, NULL, NULL, NULL, NULL);
insert into edit values(18, X'01A28DBF63A874D98F1B000000000025', 2, 1797674460072, '{"type":"item.set","item":"01a28dbe-7900-7c1a-9e44-000000000001","field":"date","value":"2021","base":null,"id":"01a28dbf-63a8-74d9-8f1b-000000000025"}', 5, 'date', NULL, 'waiting', 1, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(19, X'01A28DBF63A874D98F1B000000000026', 2, 1797674460072, '{"type":"item.tag","item":"01a28dbe-7900-7c1a-9e44-000000000001","tag":"sent","present":true,"base":null,"id":"01a28dbf-63a8-74d9-8f1b-000000000026"}', 5, 'tag:sent', NULL, 'waiting', 1, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(20, X'01A28DBF63A874D98F1B000000000027', 2, 1797674460072, '{"id":"01a28dbf-63a8-74d9-8f1b-000000000027","type":"record.purge","record":"01a28dbe-7900-7c1a-9e44-000000000002","base":"65de807bd0f3575ed37fbf03db185b39af906dc39805200e8128f3c72e9dbad3"}', 6, NULL, NULL, 'waiting', 0, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(21, X'01A28DBF63A874D98F1B000000000030', 3, 1797674460072, '{"type":"item.set","item":"01a28dbe-7900-7c1a-9e44-000000000001","field":"title","value":"In a hidden library","base":"01a28dbf-63a8-74d9-8f1b-000000000901","id":"01a28dbf-63a8-74d9-8f1b-000000000030"}', 9, 'title', X'01A28DBF63A874D98F1B000000000901', 'waiting', 0, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(22, X'01A28DBF63A874D98F1B000000000031', 4, 1797674460072, '{"type":"item.set","item":"01a28dbe-7900-7c1a-9e44-000000000001","field":"title","value":"In a halted library","base":"01a28dbf-63a8-74d9-8f1b-000000000901","id":"01a28dbf-63a8-74d9-8f1b-000000000031"}', 13, 'title', X'01A28DBF63A874D98F1B000000000901', 'waiting', 0, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
insert into edit values(23, X'01A28DBF63A874D98F1B000000000032', 5, 1797674460072, '{"type":"item.set","item":"01a28dbe-7900-7c1a-9e44-000000000001","field":"title","value":"In a lost library","base":"01a28dbf-63a8-74d9-8f1b-000000000901","id":"01a28dbf-63a8-74d9-8f1b-000000000032"}', 17, 'title', X'01A28DBF63A874D98F1B000000000901', 'waiting', 0, NULL, 0, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
insert into write values(4, 1, 'date', '"2020"');
insert into write values(5, 1, 'date', '"1999"');
insert into write values(7, 1, 'tag:denied', 'true');
insert into write values(10, 1, 'tag:early', 'true');
insert into write values(12, 1, 'tag:too large', 'true');
insert into write values(6, 2, 'title', '"A conflict"');
insert into write values(8, 3, 'text', '"<p>Refused</p>"');
insert into write values(9, 4, 'title', '"Expired"');
insert into write values(18, 5, 'date', '"2021"');
insert into write values(17, 5, 'tag:broken', 'true');
insert into write values(19, 5, 'tag:sent', 'true');
insert into write values(15, 5, 'title', '"Proves its base"');
insert into write values(16, 5, 'title', '"Again"');
insert into write values(20, 6, 'purged', 'true');
insert into write values(21, 9, 'title', '"In a hidden library"');
insert into write values(22, 13, 'title', '"In a halted library"');
insert into write values(23, 17, 'title', '"In a lost library"');
insert into write values(13, 21, 'purged', 'false');
insert into write values(13, 21, 'title', '"Put aside"');
insert into write values(14, 21, 'title', '"Behind it"');
insert into need values(14, 13);
insert into need values(16, 15);
insert into file values(X'0101010101010101010101010101010101010101010101010101010101010101', 1000);
insert into file values(X'0202020202020202020202020202020202020202020202020202020202020202', 2000);
insert into file values(X'0303030303030303030303030303030303030303030303030303030303030303', 3000);
insert into file values(X'0404040404040404040404040404040404040404040404040404040404040404', 4000);
insert into file values(X'0505050505050505050505050505050505050505050505050505050505050505', 5000);
insert into file_use values(1, 22, X'0505050505050505050505050505050505050505050505050505050505050505', 1, 1797588060072);
insert into upload values(1, X'01A28DBF63A874D98F1B000000000040', 1, 22, NULL, X'0101010101010101010101010101010101010101010101010101010101010101', 'waiting.pdf', 'application/pdf', NULL, 'waiting', NULL, NULL, NULL, NULL, 0, NULL);
insert into upload values(2, X'01A28DBF63A874D98F1B000000000041', 1, 22, NULL, X'0202020202020202020202020202020202020202020202020202020202020202', 'commanded.pdf', 'application/pdf', 1797674465072, 'commanded', NULL, X'01A28DBF63A874D98F1B000000000001', 1797674460072, NULL, 0, NULL);
insert into upload values(3, X'01A28DBF63A874D98F1B000000000042', 1, 22, NULL, X'0303030303030303030303030303030303030303030303030303030303030303', 'text.pdf', 'application/pdf', NULL, 'text', NULL, X'01A28DBF63A874D98F1B000000000002', 1797674460072, NULL, 0, NULL);
insert into upload values(4, X'01A28DBF63A874D98F1B000000000043', 1, 22, NULL, X'0404040404040404040404040404040404040404040404040404040404040404', 'stopped.pdf', 'application/pdf', NULL, 'stopped', NULL, NULL, NULL, NULL, 0, 'denied');
insert into upload values(5, X'01A28DBF63A874D98F1B000000000044', 1, 22, NULL, NULL, 'over.pdf', 'application/pdf', NULL, 'over', NULL, NULL, NULL, NULL, 0, NULL);
insert into upload values(6, X'01A28DBF63A874D98F1B000000000045', 2, 23, NULL, X'0101010101010101010101010101010101010101010101010101010101010101', 'posting.pdf', 'application/pdf', NULL, 'posting', X'07070707070707070707070707070707', NULL, NULL, NULL, 0, NULL);
insert into copy values(1, 1, 1, 1, 0, 9, 9, 0, 0);
insert into copy values(2, 2, 1, 1, 0, 9, 9, 0, 0);
insert into copy values(3, 3, 1, 1, 0, 9, 9, 0, 0);
insert into copy values(4, 4, 1, 1, 0, 9, 9, 0, 0);
insert into copy values(5, 5, 1, 1, 0, 9, 9, 0, 0);
insert into copy values(6, 1, 2, 1, 0, 9, 9, 0, 0);
insert into copy values(7, 2, 2, 1, 0, 2, 9, 0, 1);
insert into copy values(8, 3, 2, 1, 0, 0, NULL, 0, 0);
insert into copy values(9, 4, 2, 1, 0, 0, NULL, 0, 0);
insert into account values(1, X'E2F4A6B81C3D4E5F8A9B0C1D2E3F4A5B');
insert into cell values(1, 1, 'purged', 'false', X'01A28DBF63A874D98F1B000000000901', 1, 1, '2027-01-15T08:00:00Z');
insert into cell values(1, 1, 'tag:to read', 'true', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(1, 1, 'title', '"A paper"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(1, 1, 'type', '"article"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(1, 2, 'link:01a28dbe-7900-7c1a-9e44-000000000003', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(1, 2, 'purged', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, '2027-01-15T08:00:00Z');
insert into cell values(1, 2, 'title', '"A book"', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(1, 3, 'parent', '"01a28dbe-7900-7c1a-9e44-000000000001"', X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(1, 3, 'purged', 'false', X'01A28DBF63A874D98F1B000000000903', 3, 1, '2027-01-15T08:00:00Z');
insert into cell values(1, 3, 'text', NULL, X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(1, 4, 'purged', 'true', X'01A28DBF63A874D98F1B000000000904', 4, 1, '2027-01-15T08:00:00Z');
insert into cell values(2, 5, 'purged', 'false', X'01A28DBF63A874D98F1B000000000901', 1, 1, '2027-01-15T08:00:00Z');
insert into cell values(2, 5, 'tag:to read', 'true', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(2, 5, 'title', '"A paper"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(2, 5, 'type', '"article"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(2, 6, 'link:01a28dbe-7900-7c1a-9e44-000000000003', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(2, 6, 'purged', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, '2027-01-15T08:00:00Z');
insert into cell values(2, 6, 'title', '"A book"', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(2, 7, 'parent', '"01a28dbe-7900-7c1a-9e44-000000000001"', X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(2, 7, 'purged', 'false', X'01A28DBF63A874D98F1B000000000903', 3, 1, '2027-01-15T08:00:00Z');
insert into cell values(2, 7, 'text', NULL, X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(2, 8, 'purged', 'true', X'01A28DBF63A874D98F1B000000000904', 4, 1, '2027-01-15T08:00:00Z');
insert into cell values(3, 9, 'purged', 'false', X'01A28DBF63A874D98F1B000000000901', 1, 1, '2027-01-15T08:00:00Z');
insert into cell values(3, 9, 'tag:to read', 'true', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(3, 9, 'title', '"A paper"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(3, 9, 'type', '"article"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(3, 10, 'link:01a28dbe-7900-7c1a-9e44-000000000003', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(3, 10, 'purged', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, '2027-01-15T08:00:00Z');
insert into cell values(3, 10, 'title', '"A book"', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(3, 11, 'parent', '"01a28dbe-7900-7c1a-9e44-000000000001"', X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(3, 11, 'purged', 'false', X'01A28DBF63A874D98F1B000000000903', 3, 1, '2027-01-15T08:00:00Z');
insert into cell values(3, 11, 'text', NULL, X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(3, 12, 'purged', 'true', X'01A28DBF63A874D98F1B000000000904', 4, 1, '2027-01-15T08:00:00Z');
insert into cell values(4, 13, 'purged', 'false', X'01A28DBF63A874D98F1B000000000901', 1, 1, '2027-01-15T08:00:00Z');
insert into cell values(4, 13, 'tag:to read', 'true', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(4, 13, 'title', '"A paper"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(4, 13, 'type', '"article"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(4, 14, 'link:01a28dbe-7900-7c1a-9e44-000000000003', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(4, 14, 'purged', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, '2027-01-15T08:00:00Z');
insert into cell values(4, 14, 'title', '"A book"', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(4, 15, 'parent', '"01a28dbe-7900-7c1a-9e44-000000000001"', X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(4, 15, 'purged', 'false', X'01A28DBF63A874D98F1B000000000903', 3, 1, '2027-01-15T08:00:00Z');
insert into cell values(4, 15, 'text', NULL, X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(4, 16, 'purged', 'true', X'01A28DBF63A874D98F1B000000000904', 4, 1, '2027-01-15T08:00:00Z');
insert into cell values(5, 17, 'purged', 'false', X'01A28DBF63A874D98F1B000000000901', 1, 1, '2027-01-15T08:00:00Z');
insert into cell values(5, 17, 'tag:to read', 'true', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(5, 17, 'title', '"A paper"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(5, 17, 'type', '"article"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(5, 18, 'link:01a28dbe-7900-7c1a-9e44-000000000003', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(5, 18, 'purged', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, '2027-01-15T08:00:00Z');
insert into cell values(5, 18, 'title', '"A book"', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(5, 19, 'parent', '"01a28dbe-7900-7c1a-9e44-000000000001"', X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(5, 19, 'purged', 'false', X'01A28DBF63A874D98F1B000000000903', 3, 1, '2027-01-15T08:00:00Z');
insert into cell values(5, 19, 'text', NULL, X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(5, 20, 'purged', 'true', X'01A28DBF63A874D98F1B000000000904', 4, 1, '2027-01-15T08:00:00Z');
insert into cell values(6, 1, 'purged', 'false', X'01A28DBF63A874D98F1B000000000901', 1, 1, '2027-01-15T08:00:00Z');
insert into cell values(6, 1, 'tag:to read', 'true', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(6, 1, 'title', '"A paper"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(6, 1, 'type', '"article"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(6, 2, 'link:01a28dbe-7900-7c1a-9e44-000000000003', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(6, 2, 'purged', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, '2027-01-15T08:00:00Z');
insert into cell values(6, 2, 'title', '"A book"', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(6, 3, 'parent', '"01a28dbe-7900-7c1a-9e44-000000000001"', X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(6, 3, 'purged', 'false', X'01A28DBF63A874D98F1B000000000903', 3, 1, '2027-01-15T08:00:00Z');
insert into cell values(6, 3, 'text', NULL, X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(6, 4, 'purged', 'true', X'01A28DBF63A874D98F1B000000000904', 4, 1, '2027-01-15T08:00:00Z');
insert into cell values(7, 5, 'purged', 'false', X'01A28DBF63A874D98F1B000000000901', 1, 1, '2027-01-15T08:00:00Z');
insert into cell values(7, 5, 'tag:to read', 'true', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(7, 5, 'title', '"A paper"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(7, 5, 'type', '"article"', X'01A28DBF63A874D98F1B000000000901', 1, 1, NULL);
insert into cell values(7, 6, 'link:01a28dbe-7900-7c1a-9e44-000000000003', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(7, 6, 'purged', 'false', X'01A28DBF63A874D98F1B000000000902', 2, 1, '2027-01-15T08:00:00Z');
insert into cell values(7, 6, 'title', '"A book"', X'01A28DBF63A874D98F1B000000000902', 2, 1, NULL);
insert into cell values(7, 7, 'parent', '"01a28dbe-7900-7c1a-9e44-000000000001"', X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(7, 7, 'purged', 'false', X'01A28DBF63A874D98F1B000000000903', 3, 1, '2027-01-15T08:00:00Z');
insert into cell values(7, 7, 'text', NULL, X'01A28DBF63A874D98F1B000000000903', 3, 1, NULL);
insert into cell values(7, 8, 'purged', 'true', X'01A28DBF63A874D98F1B000000000904', 4, 1, '2027-01-15T08:00:00Z');
insert into entry values(1, 1, 'item', NULL, 0, 'article', 'Applied', '', 2020, 'applied', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(1, 2, 'item', NULL, 0, NULL, 'A book', '', NULL, 'a book', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(1, 3, 'note', 1, 0, NULL, '', '', NULL, '', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(2, 5, 'item', NULL, 0, 'article', 'Again', '', 2021, 'again', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(2, 7, 'note', 5, 0, NULL, '', '', NULL, '', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(3, 9, 'item', NULL, 0, 'article', 'In a hidden library', '', NULL, 'in a hidden library', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(3, 10, 'item', NULL, 0, NULL, 'A book', '', NULL, 'a book', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(3, 11, 'note', 9, 0, NULL, '', '', NULL, '', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(4, 13, 'item', NULL, 0, 'article', 'In a halted library', '', NULL, 'in a halted library', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(4, 14, 'item', NULL, 0, NULL, 'A book', '', NULL, 'a book', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(4, 15, 'note', 13, 0, NULL, '', '', NULL, '', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(5, 17, 'item', NULL, 0, 'article', 'In a lost library', '', NULL, 'in a lost library', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(5, 18, 'item', NULL, 0, NULL, 'A book', '', NULL, 'a book', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(5, 19, 'note', 17, 0, NULL, '', '', NULL, '', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(6, 1, 'item', NULL, 0, 'article', 'A paper', '', 2020, 'a paper', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(6, 2, 'item', NULL, 0, NULL, 'A book', '', NULL, 'a book', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(6, 3, 'note', 1, 0, NULL, '', '', NULL, '', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(7, 5, 'item', NULL, 0, 'article', 'A paper', '', 2021, 'a paper', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into entry values(7, 7, 'note', 5, 0, NULL, '', '', NULL, '', '', '2027-01-15T08:00:00.000Z', 1, 1);
insert into member values(1, 'link:01a28dbe-7900-7c1a-9e44-000000000003', 2);
insert into member values(1, 'tag:early', 1);
insert into member values(1, 'tag:equal', 1);
insert into member values(1, 'tag:to read', 1);
insert into member values(2, 'tag:sent', 5);
insert into member values(2, 'tag:to read', 5);
insert into member values(3, 'link:01a28dbe-7900-7c1a-9e44-000000000003', 10);
insert into member values(3, 'tag:to read', 9);
insert into member values(4, 'link:01a28dbe-7900-7c1a-9e44-000000000003', 14);
insert into member values(4, 'tag:to read', 13);
insert into member values(5, 'link:01a28dbe-7900-7c1a-9e44-000000000003', 18);
insert into member values(5, 'tag:to read', 17);
insert into member values(6, 'link:01a28dbe-7900-7c1a-9e44-000000000003', 2);
insert into member values(6, 'tag:early', 1);
insert into member values(6, 'tag:to read', 1);
insert into member values(7, 'tag:sent', 5);
insert into member values(7, 'tag:to read', 5);
insert into search_data values(1, X'0C821A');
insert into search_data values(10, X'00000000FF000001020C32000C110101011001050A0101011111010101020101121201010103010113130101010401011414010101050101151500000106010116160000010701011717000001080101181800000109010119190101020A01011A1A0000010B01011B1B0000010000');
insert into search_data values(137438953473, X'000000B6023061A080808005020D020164A080808005020B02026761A08080800502020202696EA0808080050204010164A080808005040C0B010165A080808005021402026164A080808005020A010167A080808005020E02026169A0808080050203010169A080808005020F02016EA080808005020501016EA08080800504060C01016FA08080800504080C010172A080808005021302026561A0808080050209010174A080808005021102016FA0808080050207040A0A0B0B0B0A0B0A0B0A0A0B0B0A0B0A');
insert into search_data values(274877906945, X'000000B6023061A080808005020D020164A080808005020B02026761A08080800502020202696EA0808080050204010164A080808005040C0B010165A080808005021402026164A080808005020A010167A080808005020E02026169A0808080050203010169A080808005020F02016EA080808005020501016EA08080800504060C01016FA08080800504080C010172A080808005021302026561A0808080050209010174A080808005021102016FA0808080050207040A0A0B0B0B0A0B0A0B0A0A0B0B0A0B0A');
insert into search_data values(412316860417, X'00000140023030A080808005021802023231A0808080050203010131A080808005040516010132A080808005021702023032A0808080050202020131A0808080050204010161A080808005021A020164A080808005020F02026761A08080800502060202696EA0808080050208010162A08080800502230202726FA0808080050211010164A080808005041014010165A080808005022102026164A080808005020E02016EA0808080050215010167A080808005021B02026169A0808080050207010169A080808005021C02016EA080808005020901016BA08080800502240202656EA080808005021401016EA080808005060A0E0901016FA080808005040C1502026B65A0808080050213010172A080808005022002026561A080808005020D02026F6BA0808080050212010174A080808005021E02016FA080808005020B040A0B0B0A0B0A0A0A0B0B0A0B0B0A0B0A0A0B0A0A0A0B0C0B0B0A0B0B0A');
insert into search_data values(549755813889, X'000000F5023030A080808005021202023231A0808080050203010131A080808005040510010132A080808005021102023032A0808080050202020131A0808080050204010161A0808080050214020164A080808005020F02026761A08080800502060202696EA0808080050208010164A08080800504100E010165A080808005021B02026164A080808005020E010167A080808005021502026169A0808080050207010169A080808005021602016EA080808005020901016EA080808005040A0F01016FA080808005040C0F010172A080808005021A02026561A080808005020D010174A080808005021802016FA080808005020B040A0B0B0A0B0A0A0A0B0B0B0A0B0A0B0A0A0B0B0A0B0A');
insert into search_data values(687194767361, X'00000120023030A080808005021602023231A0808080050203010131A080808005040514010132A080808005021502023032A0808080050202020131A0808080050204010161A0808080050218020164A080808005020F02026761A08080800502060202696EA0808080050208010164A080808005041012010165A080808005021F02026164A080808005020E02026E74A0808080050212010167A080808005021902026169A0808080050207010169A080808005021A02016EA080808005020901016EA080808005040A13020174A080808005021301016FA080808005040C13010172A080808005021E02026561A080808005020D010173A08080800502210202656EA0808080050211010174A08080800504140A02016FA080808005020B040A0B0B0A0B0A0A0A0B0B0B0A0B0B0A0B0A0A0B0A0B0A0B0A0B0B');
insert into search_data values(824633720833, X'0000012D023061B080808009040418020164B080808009021602027279B080808009020F010162B080808009021F02027261B080808009020D010164B08080800904170702026465B08080800902070202656EB0808080090208010165B080808009021D02026164B080808009021502016EB0808080090209010168B080808009021B02026964B0808080090205010169B080808009021802026272B080808009020C02026464B080808009020602016EB080808009020201016CB080808009021E02026962B080808009020B01016EB0808080090603091101016FB080808009041312010172B080808009022002026172B080808009020E02026561B0808080090214020179B0808080090210010174B080808009022202016FB0808080090212010179B080808009041112040B0A0B0A0B0B0B0B0A0B0A0A0B0A0B0B0A0A0B0C0B0A0B0B0A0A0A');
insert into search_data values(962072674305, X'0000012D023061C08080800D040418020164C08080800D021602026C74C08080800D020602027279C08080800D020F010162C08080800D022002027261C08080800D020D010164C08080800D060A0F0A010165C08080800D021E02026164C08080800D0215020164C08080800D0209010168C08080800D021B0202616CC08080800D0205010169C08080800D021802026272C08080800D020C02016EC08080800D020201016CC08080800D021C02026962C08080800D020B02027465C08080800D020701016EC08080800D04031801016FC08080800D041312010172C08080800D022102026172C08080800D020E02026561C08080800D0214020179C08080800D0210010174C08080800D021D02026564C08080800D020802016FC08080800D0212010179C08080800D041113040B0A0B0B0A0B0C0A0B0A0A0B0A0B0A0A0B0B0B0B0A0B0B0A0A0B0A');
insert into search_data values(1099511627777, X'00000117023061D080808011040416020164D080808011021402027279D080808011020D010162D080808011021D02027261D080808011020B010164D08080801104150E010165D080808011022002026164D0808080110213010169D080808011021602026272D080808011020A02016ED080808011020201016CD080808011021902026962D080808011020902026F73D080808011020501016ED08080801104031601016FD08080801104110B02027374D0808080110206010172D080808011021E02026172D080808011020C02026561D0808080110212020179D080808011020E010173D080808011021B020174D0808080110207010174D08080801104081602016FD0808080110210010179D080808011040F12040B0A0B0A0B0B0A0B0A0B0A0A0B0B0B0B0B0A0B0B0A0A0A0B0A');
insert into search_data values(1236950581249, X'00000152023030E08080800104051502023230E0808080010203010132E0808080010217020130E0808080010204030132E0808080010202010161E08080800104061501040207020164E080808001021002027065E08080800102080202726CE0808080010213010162E080808002020802026F6FE0808080020203010164E080808001041110010165E080808001021B02026164E080808001020F030172E0808080010212020172E080808001020A01016BE08080800204060601016CE0808080010220020179E080808001021501016FE080808001040D1301020902016BE080808002020502026F6BE0808080020204010170E080808001021A02026170E080808001020702026572E0808080010209010172E080808001040B1302026561E080808001020E02026C79E0808080010214010174E080808001021D02016FE080808001020C010179E08080800104160D040B0B0A0A0A0F0A0B0B0A0B0B0A0B0A0A0B0A0A0E0A0B0A0B0B0B0B0B0A0A');
insert into search_data values(1374389534721, X'00000117023030F080808005021702023231F0808080050203010131F080808005040515010132F080808005021602023032F0808080050202020131F0808080050204010161F080808005040615020164F080808005021002027065F0808080050208010164F080808005041110010165F080808005021B02026164F080808005020F02026E74F0808080050213020172F080808005020A01016EF0808080050221020174F080808005021401016FF080808005040D13010170F080808005021A02026170F080808005020702026572F0808080050209010172F080808005040B1302026561F080808005020E010173F08080800502200202656EF0808080050212010174F08080800504150A02016FF080808005020C040A0B0B0A0B0A0B0A0B0B0A0B0B0A0A0A0B0A0B0B0B0B0A0B0B');
insert into search_data values(1511828488193, X'00000116023030E08080800104051502023230E0808080010203010132E0808080010217020130E0808080010204030132E0808080010202010161E080808001040615020164E080808001021002027065E08080800102080202726CE0808080010213010164E080808001041110010165E080808001021B02026164E080808001020F030172E0808080010212020172E080808001020A01016CE0808080010220020179E080808001021501016FE080808001040D13010170E080808001021A02026170E080808001020702026572E0808080010209010172E080808001040B1302026561E080808001020E02026C79E0808080010214010174E080808001021D02016FE080808001020C010179E08080800104160D040B0B0A0A0A0B0A0B0B0B0A0B0A0A0A0A0B0A0B0B0B0B0B0A0A');
insert into search_data values(2336462209025, X'0000048D023030908080800104051B02023230908080800102030101329080808001021D02013090808080010204030132908080800102020101619080808001021F010402079080808003021E01040207908080800304020E01040207908080800304020E01040207908080800304020E0104020702016490808080010211908080800402139080808004020C9080808004020C9080808004020C02016C9080808001021B02027065B08080800902049080808004020490808080040204030170908080800102060202726C9080808001021402027365A080808005020C010162908080800202089080808003021D01020890808080040208908080800402089080808004020802026173A080808005020B02026F6F90808080020203908080800402039080808004020390808080040203908080800402030101649080808001060C0814908080800404140D9080808004040D099080808004040D099080808004040D09010165908080800102239080808004040E0D9080808004021090808080040210908080800402100202616490808080010210908080800402129080808004020B9080808004020B9080808004020B030172908080800102130201649080808001020B0202717590808080010218020172B08080800902069080808004020690808080040206020173A0808080050206010169908080800102229080808004021B020265649080808001020A02027473A080808005020801016B9080808002040606908080800404060690808080040406069080808004040606908080800404060601016C9080808001041C0702026965908080800102090201799080808001021601016F9080808001040E1A0102099080808003041009010209908080800304090C010209908080800304090C010209908080800304090C01020902016B908080800202059080808004020590808080040205908080800402059080808004020502026F6B908080800202049080808004020490808080040204908080800402049080808004020402027665A080808005020401017090808080010220908080800402159080808004020F9080808004020F9080808004020F02026170B0808080090203908080800402039080808004020302026572B0808080090205908080800402059080808004020502026C69908080800102080202706C908080800102070202726FA08080800502020101719080808001022902027561908080800102190101729080808001022790808080040216908080800404070C908080800404070C908080800404070C020265619080808001020F908080800402119080808004020A9080808004020A9080808004020A02026C799080808001021502026F76A0808080050203010173A08080800506070512020165A080808005020D010174908080800102259080808004021C90808080040212908080800402129080808004021202016F9080808001020D9080808004020F908080800402089080808004020890808080040208020173A08080800502090101759080808001022A0202616C9080808001021A010176A080808005021802026573A08080800502050101799080808001041713040B0B0A0A0A3D260A190A0B0B290B272C27270A0A0B180A110B0B2B0B0B0A3A26270B2619190B0B0B0A0B29270B0B0C0A26260A0A0B0A0B');
insert into search_data values(9007336693694464, X'080000000000000100000000000000000000000000000000000000000000000000000000000000000000000000000000000000020000000500000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
insert into search_data values(9007474132647936, X'080000000000000100000000000000000000000000000000000000000000000000000000000000000000000000000000000000020000000500000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
insert into search_data values(9007611571601408, X'080000000000000100000000000000000000000000000000000000000000000000000000000000000000000000000000000000020000000500000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
insert into search_data values(9007749010554880, X'080000000000000100000000000000000000000000000000000000000000000000000000000000000000000000000000000000020000000500000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
insert into search_data values(9008436205322240, X'080000000000000100000000000000000000000600000001000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
insert into search_data values(9009535716950016, X'08000000000000050000000000000000000000000000000000000000000000000000000000000000000000000000000000000002000000050000000200000006000000000000000000000000000000000000000300000009000000000000000000000000000000000000000000000000000000040000000D000000000000000000000000000000000000000000000000000000050000001100000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000');
insert into search_idx values(1, X'', 2);
insert into search_idx values(2, X'', 2);
insert into search_idx values(3, X'', 2);
insert into search_idx values(4, X'', 2);
insert into search_idx values(5, X'', 2);
insert into search_idx values(6, X'', 2);
insert into search_idx values(7, X'', 2);
insert into search_idx values(8, X'', 2);
insert into search_idx values(9, X'', 2);
insert into search_idx values(10, X'', 2);
insert into search_idx values(11, X'', 2);
insert into search_idx values(17, X'', 2);
insert into search_docsize values(4294967297, X'29', 13);
insert into search_docsize values(4294967298, X'09', 12);
insert into search_docsize values(8589934597, X'20', 21);
insert into search_docsize values(12884901897, X'22', 22);
insert into search_docsize values(12884901898, X'09', 3);
insert into search_docsize values(17179869197, X'22', 23);
insert into search_docsize values(17179869198, X'09', 4);
insert into search_docsize values(21474836497, X'20', 24);
insert into search_docsize values(21474836498, X'09', 5);
insert into search_docsize values(25769803777, X'20', 27);
insert into search_docsize values(25769803778, X'09', 25);
insert into search_docsize values(30064771077, X'20', 26);
insert into search_config values('version', 4);
CREATE UNIQUE INDEX edit_unsent on edit(record, cell, coalesce(base, x''))
  where state = 'waiting' and sent = 0 and cell is not null;
CREATE INDEX edit_state on edit(library, state, seq);
CREATE INDEX write_edit on write(edit);
CREATE INDEX need_on on need(on_edit);
CREATE INDEX file_use_of on file_use(sha256);
CREATE UNIQUE INDEX upload_one on upload(library, attachment) where state in ('waiting', 'posting');
CREATE INDEX upload_open on upload(attachment) where state <> 'over';
CREATE INDEX upload_of on upload(sha256);
CREATE TRIGGER library_shown before update of shown on library
  when new.shown is not null and not exists(
    select 1 from copy
    where id = new.shown and library = new.id and cursor >= goal and bulk = 0)
  begin select raise(abort, 'a copy is shown once it is complete'); end;
CREATE TRIGGER edit_new before insert on edit
  when not (new.sent = 0 and (new.state = 'waiting'
    or (new.state = 'aside' and new.cause = 'behind')
    or (new.state = 'refused' and new.cause = 'device')))
  begin select raise(abort, 'an edit begins on this device'); end;
CREATE TRIGGER edit_home before insert on edit
  when (select library from record where id = new.record) is not new.library
  begin select raise(abort, 'an edit and its record have one library'); end;
CREATE TRIGGER edit_closed before insert on edit
  when exists(select 1 from meta where key = 'erase')
  begin select raise(abort, 'the copy is being deleted'); end;
CREATE TRIGGER edit_fixed before update of seq, id, library, time, record, cell, base on edit
  begin select raise(abort, 'an edit does not change'); end;
CREATE TRIGGER edit_text before update of command on edit
  when new.command is not null and new.command is not old.command
  begin select raise(abort, 'an edit does not change'); end;
CREATE TRIGGER edit_sent before update of sent on edit
  when old.sent > new.sent
  begin select raise(abort, 'a sent edit stays sent'); end;
CREATE TRIGGER edit_result before update of epoch, number, version on edit
  when old.state = 'applied' and (new.epoch is not old.epoch or new.version is not old.version
    or (old.number is not null and new.number is not old.number))
  begin select raise(abort, 'a result does not change'); end;
CREATE TRIGGER edit_step before update of state on edit
  when old.state <> new.state and not case old.state
    when 'waiting' then new.state in ('aside', 'applied', 'expired', 'refused')
      or (new.state = 'replaced' and old.sent = 0)
      or (new.state = 'dismissed'
        and (select state from library where id = old.library) = 'lost')
    when 'aside' then new.state in ('applied', 'expired', 'refused', 'dismissed')
    when 'expired' then new.state in ('applied', 'refused', 'dismissed')
    when 'refused' then new.state = 'dismissed'
    else 0 end
  begin select raise(abort, 'no such step of an edit'); end;
CREATE TRIGGER edit_stays before delete on edit
  begin select raise(abort, 'the id of an edit stays known'); end;
CREATE TRIGGER write_fixed before update on write
  begin select raise(abort, 'an edit does not change'); end;
CREATE TRIGGER write_stays before delete on write
  when (select command from edit where seq = old.edit) is not null
  begin select raise(abort, 'an edit keeps its text'); end;
CREATE TRIGGER upload_closed before insert on upload
  when exists(select 1 from meta where key = 'erase')
  begin select raise(abort, 'the copy is being deleted'); end;
CREATE TRIGGER upload_fixed before update of id, uid, library, attachment, base, kept on upload
  begin select raise(abort, 'the choice of a file does not change'); end;
CREATE TRIGGER upload_bytes before update of sha256 on upload
  when new.sha256 is not null and new.sha256 is not old.sha256
  begin select raise(abort, 'the choice of a file does not change'); end;
CREATE TRIGGER upload_step before update of state on upload
  when old.state <> new.state and not case old.state
    when 'waiting' then new.state in ('posting', 'commanded', 'stopped', 'over')
    when 'posting' then new.state in ('waiting', 'commanded', 'stopped', 'over')
    when 'commanded' then new.state in ('waiting', 'text', 'over')
    when 'text' then new.state = 'over'
    when 'stopped' then new.state = 'over'
    else 0 end
  begin select raise(abort, 'no such step of an upload'); end;
CREATE TRIGGER upload_stays before delete on upload
  begin select raise(abort, 'the id of a choice stays known'); end;
CREATE INDEX copy_library on copy(library, id);
CREATE TRIGGER copy_new before insert on copy
  when new.epoch < (select max(epoch) from copy where library = new.library)
  begin select raise(abort, 'an old epoch does not return'); end;
CREATE TRIGGER copy_fixed before update of id, library, epoch, reads on copy
  begin select raise(abort, 'a copy keeps its epoch'); end;
CREATE TRIGGER copy_cursor before update of cursor on copy
  when new.cursor < old.cursor
  begin select raise(abort, 'a cursor does not go back'); end;
CREATE INDEX cell_missing on cell(copy, record) where value is null;
CREATE INDEX entry_title on entry(copy, kind, trashed, title_key, record) where listed = 1;
CREATE INDEX entry_parent on entry(copy, parent, record, trashed) where parent is not null;
CREATE INDEX entry_alone on entry(copy, trashed, title_key, record)
  where listed = 1 and parent is null and kind in ('note', 'attachment');
CREATE INDEX entry_creators on entry(copy, trashed, creators_key, title_key, record)
  where listed = 1 and kind = 'item';
CREATE INDEX entry_year on entry(copy, trashed, year, title_key, record)
  where listed = 1 and kind = 'item';
CREATE INDEX entry_added on entry(copy, trashed, added, title_key, record)
  where listed = 1 and kind = 'item';
pragma writable_schema = reset;
pragma user_version = 1;
