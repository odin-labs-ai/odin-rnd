// Test fixture: the vendored fixture embedder and the reference app (fixtures/reference-server.mjs), run as an
// ALREADY-RUNNING app for the MCP server. It sits outside test/ so that `node --test` never runs a fixture as a test. Correct mode = REF_DEFECT empty; a defect mode = one named mistake.
// The reference stores JSON files under a temp dir (no database). Temp dirs are removed with rmSync.
// Adapted from a test fixture of Odin R&D's agent-harness experiment (not yet published), 2026-12-06.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, '..');
export const REF_SERVER = join(HERE, 'reference-server.mjs');
const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function startFixtureEmbedder() {
  const { startEmbedder } = await import(pathToFileURL(join(ROOT, 'vendor', 'tasks', '_shared', 'embedder.mjs')).href);
  return startEmbedder({ port: 0 });
}

// A port that was free a moment ago, for tests that must name a port on a command line (test/embedder-flag.test.mjs).
// Another process can take it before it is bound; startReference does not use it.
export function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
  });
}

// Start the reference app for one task. Returns { url, stop() }. The child binds port 0 and reports the port the
// system gave it once it listens; the launcher connects to that port only, so it can never pick up another process
// that happens to answer on a port chosen in advance.
export async function startReference({ task, defect = '', embedUrl }) {
  const dir = mkdtempSync(join(tmpdir(), 'acm-ref-'));
  let out = '', reportPort;
  const reported = new Promise(r => { reportPort = r; });
  const child = spawn(process.execPath, [REF_SERVER], {
    env: { PATH: process.env.PATH, PORT: '0', EMBED_URL: embedUrl, REF_TASK: task, REF_DEFECT: defect, REF_DATA_DIR: join(dir, 'data') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // The exit is recorded from the moment of spawn: a child that dies by a signal keeps exitCode null (signalCode is
  // set instead), and an 'exit' listener added after the event never fires, so stop() must not rely on either.
  let exited = false;
  const exit = new Promise(r => child.once('exit', () => { exited = true; r(); }));
  child.stdout.on('data', d => {
    out = (out + d).slice(-4000);
    // Only a complete, newline-ended line counts: a chunk can end partway through the port digits.
    const m = out.match(/^reference app listening on 127\.0\.0\.1:(\d+)\n/m);
    if (m) reportPort(Number(m[1]));
  });
  child.stderr.resume();
  exit.then(() => reportPort(null));
  const stop = async () => {
    if (!exited) {
      child.kill('SIGTERM');
      await Promise.race([exit, sleep(5000)]);
      if (!exited) { child.kill('SIGKILL'); await exit; }
    }
    rmSync(dir, { recursive: true, force: true });
  };
  const port = await Promise.race([reported, new Promise(r => setTimeout(r, 30000, null).unref())]);
  if (port && !exited) return { url: `http://127.0.0.1:${port}`, stop };
  await stop();
  // Constant text: the child's output can hold a stack with paths into this folder.
  throw new Error('reference app did not report a listening port');
}
