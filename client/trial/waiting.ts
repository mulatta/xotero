import { type AccountDir, take } from "../src/host/disk.ts";

const COUNTED = `
select (select count(*) from edit where state = 'waiting') as edits,
  (select coalesce(sum(octet_length(command)), 0) from edit where state = 'waiting') as commands,
  (select sum(pgsize) from dbstat where name in (
    select name from sqlite_schema where tbl_name in ('edit', 'write', 'need'))) as pages`;

onmessage = async ({ data: account }: MessageEvent<AccountDir>) => {
  const place = await take(account, false);
  postMessage(place?.driver.prepare(COUNTED).all([])[0]);
  place?.release();
};
