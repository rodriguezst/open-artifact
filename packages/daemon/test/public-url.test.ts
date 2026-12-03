import { tempDir } from './helpers.ts';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterEach, test } from 'node:test';
import { promisify } from 'node:util';
import { artifactIdOf, type DaemonState, type ShellBoot, type ToolCallResult } from '@open-artifact/protocol';
import { api, readDaemon } from '../src/client.ts';
import { BOOT_PLACEHOLDER, Daemon, startDaemon } from '../src/daemon.ts';
import { files } from '../src/paths.ts';
import { loadSettings } from '../src/settings.ts';

afterEach(() => rmSync(files.settings(), { force: true }));

test('each server has an explicit public origin and the daemon environment takes precedence', () => {
  writeFileSync(files.settings(), JSON.stringify({ publicOrigin: 'https://artifacts.example.test/', typeServers: { slides: { port: 4901, publicOrigin: 'https://slides.example.test/' } } }));
  assert.equal(loadSettings().publicOrigin, 'https://artifacts.example.test');
  assert.deepEqual(loadSettings().typeServers?.slides, { port: 4901, publicOrigin: 'https://slides.example.test' });
  process.env.OPEN_ARTIFACT_PUBLIC_ORIGIN = 'https://other.example.test';
  try {
    assert.equal(loadSettings().publicOrigin, 'https://other.example.test');
    assert.equal(loadSettings().typeServers?.slides?.publicOrigin, 'https://slides.example.test');
  } finally {
    delete process.env.OPEN_ARTIFACT_PUBLIC_ORIGIN;
  }
});

test('type server origins and fixed ports are validated', () => {
  for (const typeServers of [[], null, { slides: null }, { slides: { port: 0 } }, { slides: { port: 65536 } }, { slides: { publicOrigin: 'https://*.example.test' } }]) {
    writeFileSync(files.settings(), JSON.stringify({ typeServers }));
    assert.throws(() => loadSettings(), { code: 'invalid_argument' });
  }
});

test('a configured public origin prevents silently moving to a different listener port', async () => {
  const occupied = createServer();
  occupied.listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const port = (occupied.address() as AddressInfo).port;
  writeFileSync(files.settings(), JSON.stringify({ publicOrigin: 'https://artifacts.example.test' }));
  const daemon = new Daemon({ port, quiet: true, builtinTypesDir: null });
  try {
    await assert.rejects(daemon.start(), { code: 'EADDRINUSE' });
    await assert.rejects(promisify(execFile)(process.execPath, [resolve('packages/type-server/src/cli.ts'), 'serve', '--port', String(port)], {
      env: { ...process.env, OPEN_ARTIFACT_PUBLIC_ORIGIN: 'https://slides.example.test' }, timeout: 10_000,
    }), /EADDRINUSE/);
  } finally {
    daemon.close();
    await daemon.drained();
    await new Promise<void>((done) => occupied.close(() => done()));
  }
});

test('a reverse-proxied daemon and native editor retain local control, browser edits, and event sockets', async () => {
  const publicDaemon = 'https://artifacts.example.test';
  const publicEditor = 'https://slides.example.test';
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const editorPort = (reservation.address() as AddressInfo).port;
  await new Promise<void>((done) => reservation.close(() => done()));
  writeFileSync(files.settings(), JSON.stringify({ publicOrigin: publicDaemon, typeServers: { slides: { port: editorPort, publicOrigin: publicEditor } } }));
  const assets = tempDir('forwarded-editor-assets-');
  mkdirSync(join(assets, 'editors', 'slides'), { recursive: true });
  mkdirSync(join(assets, 'shell'));
  writeFileSync(join(assets, 'editors', 'slides', 'index.html'), '<title>Slides</title>');
  writeFileSync(join(assets, 'shell', 'index.html'), `<script>window.boot=${BOOT_PLACEHOLDER}</script>`);
  const types = tempDir('forwarded-types-');
  mkdirSync(join(types, 'slides'));
  writeFileSync(join(types, 'slides', 'artifact-type.json'), JSON.stringify({
    name: 'slides', description: 'Forwarded native editor fixture.', detect: ['project/deck.json'],
    entry: { start: { command: 'node', args: [resolve('packages/type-server/src/cli.ts'), 'serve', '--type', 'slides', '--assets', assets] }, open: true },
  }));
  const daemon = await startDaemon({ port: 0, quiet: true, shellDir: join(assets, 'shell'), homeDir: assets, builtinTypesDir: types });
  const state = (await readDaemon())!;
  const localRequest = (base: string, path: string, host: string, options: { origin?: string; body?: string; headers?: Record<string, string> } = {}): Promise<{ status: number; body: string }> => new Promise((resolveResponse, reject) => {
    const req = request(new URL(path, base), {
      method: options.body ? 'POST' : 'GET',
      headers: { host, ...(options.origin ? { origin: options.origin } : {}), ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolveResponse({ status: res.statusCode!, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(options.body);
  });
  try {
    assert.equal(state.url, daemon.origin);
    assert.match(state.url, /^http:\/\/127\.0\.0\.1:/);
    assert.equal((JSON.parse(readFileSync(files.daemon(), 'utf8')) as DaemonState).url, state.url);
    const made = await api<ToolCallResult>(state, 'tools.call', {
      name: 'Artifact', arguments: { action: 'publish', type_url: 'open-artifact://type/slides', title: 'Forwarded deck' },
      caller: { harness: 'cli', session: 'public-url', workspace: tempDir('proxy-artifacts-') },
    });
    assert.equal(made.error, undefined, JSON.stringify(made.error));
    const id = artifactIdOf(String(made.url))!;
    assert.equal(made.view_url, `${publicDaemon}/a/${id}`);
    const root = String(made.root);
    mkdirSync(join(root, 'project'), { recursive: true });
    writeFileSync(join(root, 'project', 'deck.json'), JSON.stringify({ v: 4, title: 'Forwarded deck', order: [] }));
    const host = new URL(publicDaemon).host;
    assert.equal((await localRequest(state.url, `/a/${id}`, host)).status, 200);
    const bootResponse = await localRequest(state.url, `/api/open-artifact.artifacts.boot?id=${id}`, host);
    assert.equal(bootResponse.status, 200, bootResponse.body);
    const boot = JSON.parse(bootResponse.body) as ShellBoot;
    assert.equal(boot.problem, null);
    const editor = new URL(boot.page!);
    assert.equal(editor.origin, publicEditor);
    assert.equal(editor.searchParams.get('open_artifact_shell'), publicDaemon);
    const running = daemon.servers.running().find((server) => server.type === 'slides')!;
    assert.match(running.base, /^http:\/\/127\.0\.0\.1:/);
    assert.equal(new URL(running.base).port, String(editorPort));
    assert.equal((await localRequest(running.base, editor.pathname, new URL(publicDaemon).host)).status, 403, 'the editor does not inherit the daemon host');
    const session = await localRequest(running.base, editor.pathname + '_api/session', editor.host);
    assert.equal(session.status, 200);
    const edit = { files: { 'project/notes.txt': { content: 'Saved from the browser' } } };
    const saved = await localRequest(running.base, editor.pathname + '_api/publish', editor.host, { origin: editor.origin, body: JSON.stringify(edit) });
    assert.equal(saved.status, 200, saved.body);
    assert.equal(readFileSync(join(root, 'project', 'notes.txt'), 'utf8'), 'Saved from the browser');
    const sent = await localRequest(running.base, editor.pathname + '_api/agent/send', editor.host, {
      origin: editor.origin,
      body: JSON.stringify({ request: { text: 'Make the title larger', title: 'Send to agent' }, deliver: 'send' }),
    });
    assert.equal(sent.status, 200, sent.body);
    const answer = JSON.parse(sent.body) as { status: string; id: string };
    assert.equal(answer.status, 'queued', sent.body);
    assert.equal(daemon.requests.of(id).find((entry) => entry.id === answer.id)?.state, 'waiting', 'the native editor still reaches the local daemon');
    assert.equal((await localRequest(running.base, '/__open-artifact/health', editor.host)).status, 401, 'public hosts do not bypass the control secret');
    const standalone = await localRequest(running.base, editor.pathname, editor.host);
    assert.ok(standalone.body.includes(editor.origin + editor.pathname + 'index.html'), 'standalone Shell also uses the HTTPS editor origin');
    const foreign = 'attacker.example.test';
    assert.equal((await localRequest(state.url, '/', foreign, { headers: { 'x-forwarded-host': host } })).status, 421);
    assert.equal((await localRequest(running.base, editor.pathname, foreign)).status, 403);
    for (const origin of ['https://attacker.example.test', editor.origin.replace('https:', 'http:')]) {
      assert.equal((await localRequest(running.base, editor.pathname + '_api/publish', editor.host, { origin, body: JSON.stringify(edit) })).status, 403);
      assert.equal((await localRequest(running.base, editor.pathname + '_api/events', editor.host, {
        origin, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
      })).status, 403);
    }
    assert.equal((await localRequest(state.url, '/api/open-artifact.config.set', host, { origin: publicDaemon.replace('https:', 'http:'), body: '{}' })).status, 403);
    const config = await localRequest(state.url, '/api/open-artifact.config.set', host, { origin: publicDaemon, body: JSON.stringify({ key: 'artifactsDir', value: 'artifacts' }) });
    assert.equal(config.status, 200, config.body);
    const req = request(new URL(editor.pathname + '_api/events?client=forwarded-test', running.base), {
      headers: { host: editor.host, origin: editor.origin, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==', 'sec-websocket-version': '13' },
    });
    const upgraded = once(req, 'upgrade');
    req.on('response', (res) => { res.resume(); req.emit('error', new Error(`WebSocket returned ${res.statusCode}`)); });
    req.end();
    const [response, socket] = await upgraded;
    assert.equal(response.statusCode, 101);
    socket.destroy();
  } finally {
    daemon.close();
    await daemon.drained();
  }
});
