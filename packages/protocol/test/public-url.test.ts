import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicOrigin } from '../src/public-url.ts';

test('public origins support fixed URLs and port-forwarding templates', () => {
  assert.equal(publicOrigin(undefined, 4800), undefined);
  assert.equal(publicOrigin('https://port-{port}.workspace.example.test/', 4800), 'https://port-4800.workspace.example.test');
  assert.equal(publicOrigin('https://{port}--agent--workspace--user.example.test', 4817), 'https://4817--agent--workspace--user.example.test');
  assert.equal(publicOrigin('https://editor.example.test', 4817), 'https://editor.example.test');
  assert.equal(publicOrigin('http://localhost:{port}', 4817), 'http://localhost:4817');
});

test('public origins refuse credentials, paths, wildcards, and unrecognized placeholders', () => {
  for (const template of ['', 'not a URL', 'file:///tmp/editor', 'https://user:secret@example.test', 'https://example.test/editor', 'https://example.test/?x=1', 'https://example.test/#editor', 'https://*.example.test', 'https://{host}.example.test']) {
    assert.throws(() => publicOrigin(template, 4800), { code: 'invalid_argument' });
  }
});
