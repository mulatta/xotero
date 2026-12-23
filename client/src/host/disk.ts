import type { Brand } from "../api/brand.ts";
import type { Sha256 } from "../api/generated.ts";
import type { Driver } from "../core/db.ts";
import { later } from "../core/later.ts";
import type { StoredBytes } from "../core/upload.ts";

export type AccountDir = Brand<string, "AccountDir">;

export interface Bytes {
  put(file: Blob): Promise<StoredBytes>;
  get(sha256: Sha256): Promise<Blob | null>;
  drop(sha256: Sha256): Promise<void>;
}

export interface Place {
  readonly driver: Driver;
  readonly bytes: Bytes;
  release(): void;
}

export const take: (account: AccountDir | null) => Promise<Place> = later("disk.take");

export const erase: (account: AccountDir) => Promise<void> = later("disk.erase");
