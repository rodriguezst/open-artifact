import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publicOrigin } from '../src/public-url.ts';

test('public origins are explicit HTTP(S) origins', () => {
  assert.equal(publicOrigin(undefined), undefined);
  assert.equal(publicOrigin('https://artifacts.example.test/'), 'https://artifacts.example.test');
  assert.equal(publicOrigin('https://slides.example.test'), 'https://slides.example.test');
  assert.equal(publicOrigin('http://localhost:4817'), 'http://localhost:4817');
});

test('public origins refuse credentials, paths, wildcards, and unrecognized placeholders', () => {
  for (const value of ['', 'not a URL', 'file:///tmp/editor', 'https://user:secret@example.test', 'https://example.test/editor', 'https://example.test/?x=1', 'https://example.test/#editor', 'https://*.example.test', 'https://{host}.example.test', 'https://port-{port}.example.test']) {
    assert.throws(() => publicOrigin(value), { code: 'invalid_argument' });
  }
});
