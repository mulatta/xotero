import { spawn } from "node:child_process";
import { openSync } from "node:fs";
import http from "node:http";
import { connect } from "node:net";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { patient } from "./limits.ts";

export interface Reply {
  readonly status?: number;
  readonly items: unknown;
}

export interface Lookups {
  readonly socket: string;
  readonly asked: string[];
  close(): void;
}

export async function fakeLookups(
  folder: string,
  answer: (identifier: string) => Reply | Promise<Reply>,
): Promise<Lookups> {
  const socket = join(folder, "lookup.sock");
  const asked: string[] = [];
  const server = http.createServer((request, response) => {
    void text(request).then(async (identifier) => {
      asked.push(identifier);
      const { status = 200, items } = await answer(identifier);
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(items));
    });
  });
  server.listen(socket);
  await new Promise((ready) => server.once("listening", ready));
  return {
    socket,
    asked,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

export async function openFiles(folder: string, logs: string): Promise<string> {
  const program = process.env["TRANSLATION_SERVER"];
  if (program === undefined) {
    throw new Error("TRANSLATION_SERVER is not set");
  }
  const socket = join(folder, "files.sock");
  const log = openSync(join(logs, "translation.log"), "a");
  spawn(program, [], {
    env: { PATH: process.env["PATH"], HOME: folder, NODE_CONFIG: JSON.stringify({ port: socket }) },
    stdio: ["ignore", log, log],
  });
  await patient(
    () =>
      new Promise<void>((ready, failed) => {
        const probe = connect(socket, () => {
          probe.destroy();
          ready();
        });
        probe.once("error", failed);
      }),
  );
  return socket;
}
