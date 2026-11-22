#!/usr/bin/env node
import { run } from "./run";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];

  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));

  return Buffer.concat(chunks).toString("utf8");
}

const code = await run(process.argv.slice(2), process.env, {
  out: (text) => process.stdout.write(`${text}\n`),
  err: (text) => process.stderr.write(`${text}\n`),
  stdin: readStdin,
});

process.exitCode = code;

// Exit once output is flushed, so a WebSocket still in its close handshake cannot hold the process.
let pending = 2;

const flushed = (): void => {
  pending -= 1;

  if (pending === 0) process.exit(code);
};

process.stdout.write("", flushed);

process.stderr.write("", flushed);
