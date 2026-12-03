import { tempDir } from './helpers.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { artifactIdOf, type DaemonState, type ShellBoot, type ToolCallResult } from '@open-artifact/protocol';
import { api, readDaemon } from '../src/client.ts';
import { BOOT_PLACEHOLDER, startDaemon } from '../src/daemon.ts';
import { files } from '../src/paths.ts';

test('a forwarded daemon and native editor retain local control, browser edits, and event sockets', async () => {
  const template = 'https://port-{port}.workspace.example.test';
  writeFileSync(files.settings(), JSON.stringify({ publicUrlTemplate: template }));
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
  const publicDaemon = `https://port-${state.port}.workspace.example.test`;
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
      caller: { harness: 'cli', session: 'public-url', workspace: tempDir('forwarded-workspace-') },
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
    assert.match(editor.origin, /^https:\/\/port-\d+\.workspace\.example\.test$/);
    assert.equal(editor.searchParams.get('open_artifact_shell'), publicDaemon);
    const running = daemon.servers.running().find((server) => server.type === 'slides')!;
    assert.match(running.base, /^http:\/\/127\.0\.0\.1:/);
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
