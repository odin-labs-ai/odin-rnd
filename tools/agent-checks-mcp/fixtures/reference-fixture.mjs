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

export function freePort() {
  return new Promise((res, rej) => {
    const s = createServer();
    s.once('error', rej);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
  });
}

// Start the reference app for one task. Returns { url, stop() }.
export async function startReference({ task, defect = '', embedUrl }) {
  const dir = mkdtempSync(join(tmpdir(), 'acm-ref-'));
  const port = await freePort();
  let log = '';
  const child = spawn(process.execPath, [REF_SERVER], {
    env: { PATH: process.env.PATH, PORT: String(port), EMBED_URL: embedUrl, REF_TASK: task, REF_DEFECT: defect, REF_DATA_DIR: join(dir, 'data') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', d => { log = (log + d).slice(-4000); });
  child.stderr.on('data', d => { log = (log + d).slice(-4000); });
  const stop = async () => {
    if (child.exitCode === null) {
      const done = new Promise(r => child.once('exit', r));
      child.kill('SIGTERM');
      await Promise.race([done, sleep(5000)]);
      if (child.exitCode === null) { child.kill('SIGKILL'); await done; }
    }
    rmSync(dir, { recursive: true, force: true });
  };
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) })).status === 200) return { url: `http://127.0.0.1:${port}`, stop }; } catch { /* not up */ }
    if (child.exitCode !== null) break;
    await sleep(250);
  }
  await stop();
  throw new Error(`reference app did not answer /health: ${log}`);
}
