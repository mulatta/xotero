import { type AccountDir, take } from "../src/host/disk.ts";
import { dumpOf } from "./check.ts";

onmessage = async ({ data: account }: MessageEvent<AccountDir>) => {
  const place = await take(account, false);
  postMessage(place && { ...dumpOf(place.driver), bytes: await place.bytes.names() });
  place?.release();
};
