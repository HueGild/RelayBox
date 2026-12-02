import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const state = mkdtempSync(join(tmpdir(), 'relaybox-worker-test-'));
const cli = './node_modules/wrangler/bin/wrangler.js';
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' };
const password = 'temporary-worker-smoke-test';
const socket = createServer();
let worker;
let output = '';

try {
  const migration = spawnSync(process.execPath, [cli, 'd1', 'migrations', 'apply', 'DB', '--local', '--persist-to', state], { env, encoding: 'utf8' });
  assert.equal(migration.status, 0, migration.stdout + migration.stderr);

  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  worker = spawn(process.execPath, [
    cli, 'dev', '--local', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0',
    '--persist-to', state, '--var', 'UPLOAD_PASSWORD:' + password,
  ], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [worker.stdout, worker.stderr]) stream.on('data', data => { output += data; });

  const base = 'http://127.0.0.1:' + port;
  const request = (path, options = {}) => fetch(base + path, { ...options, signal: AbortSignal.timeout(5000) });
  const send = (path, method, body, cookie) => request(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
  let login;
  for (let attempt = 0; attempt < 60 && !login; attempt++) {
    assert.equal(worker.exitCode, null, output);
    try { login = await send('/api/login', 'POST', { password }); }
    catch { await delay(250); }
  }
  assert.ok(login, output);
  assert.equal(login.status, 200, await login.text());
  const cookie = login.headers.get('Set-Cookie').split(';')[0];

  const bytes = Buffer.from('abc123');
  const upload = await request('/api/upload-proxy?name=before.jpg&size=6&visibility=public', {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'image/jpeg' }, body: bytes,
  });
  const result = await upload.json();
  assert.equal(upload.status, 200, JSON.stringify(result));
  const id = result.file.id;
  const auth = 'Basic ' + Buffer.from('admin:' + password).toString('base64');

  const fileURL = '/f/' + id;
  const before = await request(fileURL);
  assert.equal(await before.text(), 'abc123');
  const oldETag = before.headers.get('ETag');
  assert.ok(oldETag);

  const davURL = '/dav/before.jpg';
  const overwritten = await request(davURL, {
    method: 'PUT', headers: { Authorization: auth, 'Content-Type': 'image/jpeg' }, body: 'abc456',
  });
  assert.equal(overwritten.status, 204, await overwritten.text());
  const newETag = overwritten.headers.get('ETag');
  assert.ok(newETag);
  assert.notEqual(newETag, oldETag);
  const davHead = await request(davURL, { method: 'HEAD', headers: { Authorization: auth, 'If-None-Match': newETag } });
  assert.equal(davHead.status, 304);

  const refreshed = await request(fileURL, { headers: { 'If-None-Match': oldETag } });
  assert.equal(refreshed.status, 200);
  assert.equal(await refreshed.text(), 'abc456');
  assert.equal(refreshed.headers.get('ETag'), newETag);

  const visibility = await send('/api/files/' + id + '/visibility', 'POST', { visibility: 'private' }, cookie);
  assert.equal(visibility.status, 200, await visibility.text());
  assert.equal((await request(fileURL, { headers: { 'If-None-Match': newETag } })).status, 403);
  const directory = await (await request('/api/files?limit=1&view=directory', { headers: { Cookie: cookie } })).json();
  assert.equal(directory.files[0].visibility, 'private');
  assert.ok(!Object.hasOwn(directory, 'trashCount'));

  const share = await (await send('/api/files/' + id + '/share', 'POST', {}, cookie)).json();
  assert.ok(share.ok);
  assert.match(share.pickupCode, /^[A-Z0-9]{5}$/);
  assert.equal((await request(fileURL)).status, 403);
  const shared = await request(fileURL + '?share=' + share.token + '&download=1');
  assert.equal(shared.status, 200);
  assert.equal(await shared.text(), 'abc456');

  const page = await request('/api/files?limit=1&view=page', { headers: { Cookie: cookie } });
  assert.equal((await page.json()).files[0].id, id);
  const search = async (query, authenticated = true) => (await request('/api/search?' + new URLSearchParams(query), {
    headers: authenticated ? { Cookie: cookie } : {},
  })).json();
  const filters = { q: 'before', scope: 'folder', kind: 'image', minBytes: 6, poolId: 'builtin-r2' };
  assert.deepEqual((await search(filters)).files.map(file => file.id), [id]);
  assert.deepEqual((await search(filters, false)).files, []);
  assert.deepEqual((await search({ ...filters, minBytes: 7 })).files, []);
  assert.deepEqual((await search({ ...filters, folderId: 'other' })).files, []);
  console.log('Worker smoke passed: migrations, HTTP upload, WebDAV revisions, cache revocation, compact directory, private file sharing and filtered search.');
} catch (error) {
  console.error(output);
  throw error;
} finally {
  if (worker && worker.exitCode === null && worker.signalCode === null) {
    const exited = once(worker, 'exit');
    worker.kill('SIGTERM');
    const timeout = setTimeout(() => worker.kill('SIGKILL'), 3000);
    await exited;
    clearTimeout(timeout);
  }
  rmSync(state, { recursive: true, force: true });
}
