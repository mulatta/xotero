pragma foreign_keys = off;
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
CREATE TABLE search(
  copy int not null,
  record int not null,
  text text not null,
  primary key(copy, record)
) strict, without rowid;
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
insert into copy values(1, 1, 1, 1, 0, 9, 9, 0);
insert into copy values(2, 2, 1, 1, 0, 9, 9, 0);
insert into copy values(3, 3, 1, 1, 0, 9, 9, 0);
insert into copy values(4, 4, 1, 1, 0, 9, 9, 0);
insert into copy values(5, 5, 1, 1, 0, 9, 9, 0);
insert into copy values(6, 1, 2, 1, 0, 9, 9, 0);
insert into copy values(7, 2, 2, 1, 0, 2, 9, 0);
insert into copy values(8, 3, 2, 1, 0, 0, NULL, 0);
insert into copy values(9, 4, 2, 1, 0, 0, NULL, 0);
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
insert into search values(1, 1, 'applied
2020
early
equal
to read');
insert into search values(1, 2, 'a book');
insert into search values(2, 5, 'again
2021
sent
to read');
insert into search values(3, 9, 'in a hidden library
to read');
insert into search values(3, 10, 'a book');
insert into search values(4, 13, 'in a halted library
to read');
insert into search values(4, 14, 'a book');
insert into search values(5, 17, 'in a lost library
to read');
insert into search values(5, 18, 'a book');
insert into search values(6, 1, 'a paper
2020
early
to read');
insert into search values(6, 2, 'a book');
insert into search values(7, 5, 'a paper
2021
sent
to read');
CREATE UNIQUE INDEX edit_unsent on edit(record, cell)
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
CREATE INDEX entry_parent on entry(copy, parent) where parent is not null;
CREATE INDEX entry_alone on entry(copy, trashed, title_key, record)
  where listed = 1 and parent is null and kind in ('note', 'attachment');
CREATE INDEX entry_creators on entry(copy, trashed, creators_key, title_key, record)
  where listed = 1 and kind = 'item';
CREATE INDEX entry_year on entry(copy, trashed, year, title_key, record)
  where listed = 1 and kind = 'item';
CREATE INDEX entry_added on entry(copy, trashed, added, title_key, record)
  where listed = 1 and kind = 'item';
pragma user_version = 1;
