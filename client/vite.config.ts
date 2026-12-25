import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import type { Shell } from "./src/sw/words.ts";

const WORKER = "sw.js";

const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("base64");

function edit(path: string, from: string, to: string): void {
  const text = readFileSync(path, "utf8");
  if (!text.includes(from)) {
    throw new Error(`${path} has no ${from}`);
  }
  writeFileSync(
    path,
    text.replace(from, () => to),
  );
}

export function seal(folder: string): Shell {
  const names = readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(folder, join(entry.parentPath, entry.name)))
    .filter((name) => name !== WORKER)
    .sort();
  const digests = () => names.map((name) => [name, digest(readFileSync(join(folder, name)))]);
  const build = createHash("sha256").update(JSON.stringify(digests())).digest("hex").slice(0, 16);
  edit(join(folder, "index.html"), 'name="build" content=""', `name="build" content="${build}"`);
  const files = digests().map(([name, sha256]) => [
    name === "index.html" ? "/" : `/${name}`,
    `sha256-${sha256}`,
  ]);
  const shell: Shell = { build, files: Object.fromEntries(files) };
  edit(join(folder, WORKER), "__SHELL__", JSON.stringify(shell));
  return shell;
}

const offline = (): Plugin => ({
  name: "xotero:offline",
  apply: "build",
  writeBundle: {
    order: "post",
    sequential: true,
    handler: ({ dir }) => {
      if (dir !== undefined) {
        seal(dir);
      }
    },
  },
});

export default defineConfig({
  root: import.meta.dirname,
  plugins: [offline()],
  worker: { format: "es" },
  test: { testTimeout: 30_000 },
  build: {
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    rollupOptions: {
      input: {
        index: join(import.meta.dirname, "index.html"),
        sw: join(import.meta.dirname, "src/sw/sw.ts"),
      },
      output: {
        entryFileNames: ({ name }) => (name === "sw" ? WORKER : "assets/[name]-[hash].js"),
      },
    },
  },
});
