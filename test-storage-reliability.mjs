import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import vm from 'node:vm';
import { D1MetaStore } from './src/adapters/cf/d1-meta.js';
import { createApp } from './src/core/app.js';
import { cleanupChunks, cleanupExpired } from './src/core/lib/cleanup.js';
import { decryptSecret, encryptSecret } from './src/core/lib/crypto.js';
import { runSingleGithubWatch } from './src/core/routes/github.js';

class TestD1 {
  constructor(t) {
    this.sqlite = new DatabaseSync(':memory:');
    t.after(() => this.sqlite.close());
    const dir = new URL('./migrations/', import.meta.url);
    for (const name of readdirSync(dir).filter(name => name.endsWith('.sql')).sort()) {
      this.sqlite.exec(readFileSync(new URL(name, dir), 'utf8'));
    }
    this.requests = 0;
    this.failNextFileInsert = false;
  }

  prepare(sql) {
    const execute = (params) => {
      if (this.failNextFileInsert && sql.startsWith('INSERT INTO files')) {
        this.failNextFileInsert = false;
        throw new Error('simulated D1 registration failure');
      }
      const results = this.sqlite.prepare(sql).all(...params);
      const { changes } = this.sqlite.prepare('SELECT changes() AS changes').get();
      return { results, meta: { changes } };
    };
    const bind = (...params) => ({
      execute: () => execute(params),
      first: async () => {
        this.requests++;
        return execute(params).results[0] || null;
      },
      all: async () => {
        this.requests++;
        return execute(params);
      },
      run: async () => {
        this.requests++;
        return execute(params);
      },
    });
    return { bind, ...bind() };
  }

  async batch(statements) {
    this.requests++;
    this.sqlite.exec('BEGIN');
    try {
      const results = statements.map(statement => statement.execute());
      this.sqlite.exec('COMMIT');
      return results;
    } catch (error) {
      this.sqlite.exec('ROLLBACK');
      throw error;
    }
  }
}

function fixture(t, uploadPassword = 'local-test-password') {
  const db = new TestD1(t);
  const objects = new Map();
  const plannedSizes = new Map();
  const r2 = {
    enabled: true,
    proxySupported: true,
    freeBytes: () => Infinity,
    totalBytes: () => 0,
    failDelete: new Set(),
    completeCalls: 0,
    async head(key) { return objects.get(key) || null; },
    async completeMultipartUpload(_uploadId, key, parts) {
      this.completeCalls++;
      assert.deepEqual(parts.map(part => part.partNumber), parts.map((_, index) => index + 1));
      assert.ok(parts.every(part => part.etag));
      objects.set(key, { size: plannedSizes.get(key) });
    },
    async abortMultipartUpload() {},
    async delete(key) {
      if (this.failDelete.has(key)) throw new Error('simulated storage timeout');
      objects.delete(key);
    },
    async deleteThumb() {},
  };
  const meta = new D1MetaStore(db, r2);
  const deps = {
    config: { uploadPassword, maxUploadSize: 5 * 1024 ** 3 },
    meta,
    local: r2,
    r2,
  };
  const app = createApp(() => deps);
  const json = (path, data, { method = 'POST', cookie } = {}) => app.request(path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
  });
  const addChunkUpload = async (uploadId, total = 52) => {
    const storageKey = 'chunks/' + uploadId; // Exercise existing tasks created before migration 0008.
    const size = total === 52 ? 1024 ** 3 : total * 20 * 1024 ** 2;
    await meta.createChunkUpload({
      uploadId, size, total, storageKey, name: uploadId + '.bin', r2UploadId: 'mp-' + uploadId,
      received: Array.from({ length: total }, (_, partNumber) => ({ partNumber, etag: 'etag-' + partNumber })),
    });
    plannedSizes.set(storageKey, size);
    return storageKey;
  };
  const logIn = async () => {
    const result = await json('/api/login', { password: uploadPassword });
    assert.equal(result.status, 200);
    return result.headers.get('Set-Cookie').split(';')[0];
  };
  return { app, db, meta, deps, objects, r2, json, addChunkUpload, logIn };
}

test('an unconfigured or blank admin password fails closed', async (t) => {
  const { deps, json } = fixture(t);
  for (const config of ['', '   ', undefined]) {
    deps.config.uploadPassword = config;
    const login = await json('/api/login', {});
    assert.equal(login.status, 503);
    assert.equal(login.headers.get('Set-Cookie'), null);
    const result = await json('/api/upload/chunk-complete', {});
    assert.equal(result.status, 503);
  }
});

test('a 52-part admin upload uses a bounded number of D1 calls and can retry registration', async (t) => {
  const { db, meta, objects, r2, json, addChunkUpload, logIn } = fixture(t);
  const cookie = await logIn();
  const key = await addChunkUpload('admin-52');
  const finish = () => json('/api/upload/chunk-complete', { uploadId: 'admin-52' }, { cookie });

  db.requests = 0;
  db.failNextFileInsert = true;
  assert.equal((await finish()).status, 500);
  assert.ok(db.requests < 20);
  assert.ok(objects.has(key));
  const pending = await meta.getChunkUpload('admin-52');
  assert.equal(pending.completedAt, null);
  assert.equal(await meta.getFile(pending.fileId), null);

  const retry = await finish();
  assert.equal(retry.status, 200);
  const result = await retry.json();
  assert.equal(result.file.id, pending.fileId);
  assert.equal((await (await finish()).json()).file.id, result.file.id);
  assert.equal(r2.completeCalls, 1);
});

test('a 52-part drop keeps its last slot after a registration failure and retries idempotently', async (t) => {
  const { db, meta, r2, json, addChunkUpload } = fixture(t);
  await meta.createDropLink({ token: 'drop-link', maxFiles: 1, maxFileSize: 2 * 1024 ** 3 });
  await addChunkUpload('drop_drop-link_first');
  await addChunkUpload('drop_drop-link_second');
  const finish = (uploadId) => json('/api/drop/drop-link/chunk-complete', { uploadId });
  db.requests = 0;
  db.failNextFileInsert = true;
  assert.equal((await finish('first')).status, 500);
  assert.ok(db.requests < 20);
  assert.equal((await meta.getDropLink('drop-link')).usedFiles, 0);

  const results = await Promise.all([finish('first'), finish('second')]);
  assert.deepEqual(results.map(response => response.status).sort(), [200, 410]);
  const winner = results.findIndex(response => response.status === 200);
  const response = await results[winner].json();
  assert.equal(response.usedFiles, 1);
  const retry = await finish(winner === 0 ? 'first' : 'second');
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).file.id, response.file.id);
  assert.equal((await meta.getDropLink('drop-link')).usedFiles, 1);
  assert.equal(r2.completeCalls, 2);
});

test('cleanup retries failed storage deletion and preserves registered chunk objects', async (t) => {
  const { db, deps, meta, objects, r2, json, addChunkUpload, logIn } = fixture(t);
  const cookie = await logIn();
  const completedKey = await addChunkUpload('completed');
  const abandonedKey = await addChunkUpload('abandoned');
  const finish = (uploadId) => json('/api/upload/chunk-complete', { uploadId }, { cookie });
  assert.equal((await finish('completed')).status, 200);
  db.failNextFileInsert = true;
  assert.equal((await finish('abandoned')).status, 500);
  r2.failDelete.add(abandonedKey);
  db.sqlite.prepare('UPDATE chunk_uploads SET touched_at = ?').run(Date.now() - 25 * 3600 * 1000);

  await cleanupChunks(deps);
  assert.ok(objects.has(completedKey));
  assert.ok(objects.has(abandonedKey));
  assert.equal(await meta.getChunkUpload('completed'), null);
  assert.ok(await meta.getChunkUpload('abandoned'));

  r2.failDelete.clear();
  db.sqlite.prepare('UPDATE chunk_uploads SET touched_at = ?').run(-(Date.now() - 6 * 60 * 1000));
  await cleanupChunks(deps);
  assert.equal(objects.has(abandonedKey), false);
  assert.equal(await meta.getChunkUpload('abandoned'), null);
  assert.ok(objects.has(completedKey));
});

test('trash reports only confirmed deletions and scheduled cleanup retries failures', async (t) => {
  const { db, deps, meta, objects, r2, json, logIn } = fixture(t);
  const cookie = await logIn();
  const deletedAt = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
  for (const id of ['good', 'retry']) {
    const file = { id, name: id, size: 7, visibility: 'private', storage: 'r2', storageKey: id, deletedAt, uploadedAt: deletedAt };
    await meta.createFile(file);
    objects.set(id, { size: file.size });
  }
  r2.failDelete.add('retry');
  assert.equal((await json('/api/trash/retry', undefined, { method: 'DELETE', cookie })).status, 503);
  const bulk = await json('/api/trash/empty', {}, { cookie });
  assert.equal(bulk.status, 200);
  assert.deepEqual(await bulk.json(), { ok: true, purged: 1, freedBytes: 7, failed: 1, failedIds: ['retry'] });
  assert.ok(await meta.getFile('retry'));
  assert.equal(await meta.getFile('good'), null);
  r2.failDelete.clear();
  db.sqlite.prepare("UPDATE files SET purge_after = ? WHERE id = ?").run(Date.now() - 1, "retry");
  await cleanupExpired(deps);
  assert.equal(await meta.getFile('retry'), null);
  assert.equal(objects.size, 0);
});

test('ZIP preserves every file and reserved names with numeric suffixes', async () => {
  const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');
  const source = html.slice(html.indexOf('const ZIP_MAX_SINGLE_BYTES'), html.indexOf('async function bulkDownload()'));
  const entries = ['a.txt', 'a.txt', 'a(1).txt', 'a.txt', '.env', '.env'].map((name, i) => ({
    name, size: 1, url: String(i), path: 'files/' + name,
  }));
  const packed = new Map();
  const context = {
    JSZip: class {
      file(name, data) { packed.set(name, data); }
      async generateAsync() { return {}; }
    },
    fetch: async url => ({ ok: true, blob: async () => url }),
    document: { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } },
    URL: { createObjectURL: () => 'mock:' },
    setTimeout() {},
    entries,
  };
  assert.equal(await vm.runInNewContext(source + `
    downloadFilesAsZip(entries, 'files', { onProgress() {}, onError() {}, onDone() {} })
  `, context), true);
  assert.equal(packed.size, entries.length);
  assert.equal(packed.get('files/a(1).txt'), '2');
  assert.ok(packed.has('files/a(2).txt'));
  assert.ok(packed.has('files/.env(1)'));

  packed.clear();
  const messages = [];
  const partialContext = {
    ...context,
    entries: entries.slice(0, 2),
    fetch: async url => url === '1' ? { ok: false, status: 410 } : { ok: true, blob: async () => url },
    messages,
  };
  assert.equal(await vm.runInNewContext(source + `
    downloadFilesAsZip(entries, 'files', {
      allowPartial: true, concurrency: 1, onProgress() {},
      onDone(message) { messages.push(message); },
      onError(message) { messages.push(message); },
    })
  `, partialContext), true);
  assert.deepEqual([...packed.keys()], ['files/a.txt']);
  assert.match(messages.at(-1), /已保存 1 个文件，1 个失败/);
});

test('completed uploads open sharing and limited ZIP shows the cost of selected files', () => {
  const html = readFileSync(new URL('./public/index.html', import.meta.url), 'utf8');
  const queue = html.slice(html.indexOf('let jobSeq ='), html.indexOf('function cancelUploadJob'));
  const zip = html.slice(html.indexOf('function getShareZipSelection('), html.indexOf('async function downloadShareFolderZip'));
  const elements = {
    uploadQueueBox: { classList: { add() {}, remove() {} }, innerHTML: '' },
    shareZipQuota: { textContent: '' },
  };
  const openCalls = [];
  let canShare = true;
  let selected = [];
  const context = {
    $: id => elements[id], ICONS: { close: 'close' }, escapeHtml: String, canUserShare: () => canShare,
    openShareSettings: (...args) => openCalls.push(args),
    document: { querySelectorAll: () => selected.map(id => ({ dataset: { shareZipId: id } })) },
    ZIP_MAX_SINGLE_BYTES: 150,
    lastShareFolderData: {
      files: [{ id: 'one', size: 10 }, { id: 'two', size: 20 }, { id: 'large', size: 160 }],
      share: { maxDownloads: 2, usedDownloads: 1 },
    },
  };
  vm.runInNewContext(queue + zip + `
    const job = { jid: 1, file: { name: 'a.txt' } };
    queueDisplay.push(job);
    completeUploadJob(job, { id: 'file-id', name: 'a.txt' });
    shareUploadedFile(1);
  `, context);
  assert.match(elements.uploadQueueBox.innerHTML, /shareUploadedFile\(1\)/);
  assert.deepEqual(openCalls, [['file-id', 'file', 'a.txt']]);
  canShare = false;
  context.renderUploadQueue();
  assert.doesNotMatch(elements.uploadQueueBox.innerHTML, /shareUploadedFile/);
  context.updateShareZipQuota();
  assert.equal(elements.shareZipQuota.textContent, '剩余 1 次 · 打包需 2 次');
  selected = ['two'];
  context.updateShareZipQuota();
  assert.equal(elements.shareZipQuota.textContent, '剩余 1 次 · 已选 1 个 · 打包需 1 次');
});

test('resuming uses the same folder, pool, visibility and expiry', async (t) => {
  const { deps, meta, json, logIn } = fixture(t);
  const cookie = await logIn();
  const base = { uploadId: 'resume-target', folderId: 'folder-a', poolId: 'pool-a', storage: 'r2', visibility: 'private', expires: '24' };
  await meta.createChunkUpload({
    uploadId: base.uploadId, ownerId: 'admin', name: 'sample.txt', size: 4, total: 1,
    folderId: base.folderId, poolId: base.poolId, visibility: base.visibility, expiresHours: 24,
  });
  const status = async (options) => json('/api/upload/chunk-status?' + new URLSearchParams(options), undefined, { method: 'GET', cookie });
  assert.equal((await status(base)).status, 200);
  for (const wrong of [{ folderId: 'folder-b' }, { poolId: 'pool-b' }, { visibility: 'public' }, { expires: '168' }]) {
    const changed = { ...base, ...wrong };
    assert.equal((await status(changed)).status, 409);
    assert.equal((await json('/api/upload/chunk-complete', changed, { cookie })).status, 409);
  }
  deps.config.chunkSize = 4;
  await meta.createChunkUpload({ uploadId: 'owner-test', ownerId: 'subaccount', name: 'sample.txt', size: 4, total: 1 });
  assert.equal((await status({ uploadId: 'owner-test' })).status, 403);
});

test('credential migration preserves stored values through admin password rotation', async (t) => {
  const { deps, db, meta, json, logIn } = fixture(t);
  const cookie = await logIn();
  const migrate = () => json('/api/admin/migrate-credentials', {}, { cookie });
  const original = 'local-only-test-credential';
  const oldPassword = deps.config.uploadPassword;
  const legacy = await encryptSecret(original, deps.config);
  const token = async () => db.sqlite.prepare('SELECT token_enc FROM api_tokens WHERE id = ?').get('token').token_enc;
  db.sqlite.prepare("INSERT INTO api_tokens (id, name, token_hash, token_enc, prefix, scope, created_at) VALUES ('token','test','hash',?,'test','all',?)")
    .run(legacy, Date.now());
  await meta.createStoragePool({
    id: 'pool',
    name: 'Test pool',
    endpoint: 'https://test.invalid',
    bucket: 'test',
    accessKeyId: 'test',
    secretKeyEnc: legacy,
  });
  await meta.setSetting('github_token_enc', legacy);
  await meta.setSetting('tg_notify', JSON.stringify({ botTokenEnc: legacy, chatId: 'unchanged' }));
  await meta.setSetting('media_parser', JSON.stringify({ apiKeyEnc: legacy, enabled: true }));
  assert.equal((await migrate()).status, 503);
  deps.config.dataEncryptionKey = 'local-independent-test-key';
  assert.equal(await decryptSecret(legacy, deps.config), original);
  deps.config.uploadPassword = 'local-rotated-test-password';
  assert.equal((await migrate()).status, 409);
  deps.config.legacyEncryptionKey = oldPassword;
  assert.deepEqual(await (await migrate()).json(), { ok: true, migrated: 5, failed: 0, remaining: false });
  delete deps.config.legacyEncryptionKey;
  const telegram = JSON.parse(await meta.getSetting('tg_notify'));
  const media = JSON.parse(await meta.getSetting('media_parser'));
  for (const value of [await token(), (await meta.getStoragePool('pool')).secretKeyEnc, await meta.getSetting('github_token_enc'), telegram.botTokenEnc, media.apiKeyEnc]) {
    assert.match(value, /^enc:v2:/);
    assert.equal(await decryptSecret(value, deps.config), original);
  }
  assert.equal(telegram.chatId, 'unchanged');
  assert.equal(media.enabled, true);
  assert.deepEqual(await (await migrate()).json(), { ok: true, migrated: 0, failed: 0, remaining: false });
});

test('purge and restore cannot both win for the same file', async (t) => {
  const { meta, objects, r2, json, logIn, deps } = fixture(t);
  const cookie = await logIn();
  const deletedAt = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
  for (const id of ['purge-wins', 'restore-wins']) {
    await meta.createFile({ id, name: id, size: 1, storage: 'r2', storageKey: id, visibility: 'private', uploadedAt: deletedAt, deletedAt });
    objects.set(id, { size: 1 });
  }
  const stale = await meta.getFile('restore-wins');
  assert.equal((await json('/api/trash/restore-wins/restore', {}, { cookie })).status, 200);
  assert.equal(await meta.claimFilePurge(stale, Date.now(), Date.now() + 300000), 0);

  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const originalDelete = r2.delete.bind(r2);
  r2.delete = async key => {
    started.resolve();
    await release.promise;
    return originalDelete(key);
  };
  const cleanup = cleanupExpired(deps);
  await started.promise;
  try {
    assert.equal((await json('/api/trash/purge-wins/restore', {}, { cookie })).status, 409);
  } finally {
    release.resolve();
    await cleanup;
  }
  assert.equal(await meta.getFile('purge-wins'), null);
  assert.ok(objects.has('restore-wins'));
});

test('expiry cleanup caps the number of objects per tick', async (t) => {
  const { meta, deps, objects } = fixture(t);
  const expiresAt = new Date(Date.now() - 60_000).toISOString();
  for (let index = 0; index < 7; index++) {
    const id = 'expired-' + index;
    await meta.createFile({ id, name: id, size: 1, storage: 'r2', storageKey: id, visibility: 'private', uploadedAt: expiresAt, expiresAt });
    objects.set(id, { size: 1 });
  }
  await cleanupExpired(deps);
  assert.equal(objects.size, 3);
  await cleanupExpired(deps);
  assert.equal(objects.size, 0);
});

test('single presign records destination, retries the same registration and removes staging', async (t) => {
  const { db, deps, meta, objects, r2, json, logIn } = fixture(t);
  const cookie = await logIn();
  await meta.createFolder({ id: 'target', name: 'target', createdAt: new Date().toISOString() });
  r2.presignedPutUrl = async key => 'https://test.invalid/' + key;
  r2.copy = async (from, to) => objects.set(to, { ...objects.get(from) });
  const request = await json('/api/upload-url', { name: 'a.bin', size: 4, folderId: 'target', visibility: 'private' }, { cookie });
  assert.equal(request.status, 200);
  const upload = await request.json();
  const task = await meta.getChunkUpload(upload.id);
  assert.equal(task.folderId, 'target');
  assert.ok(upload.key.startsWith('staging/'));
  objects.set(upload.key, { size: 4 });
  const finish = () => json('/api/upload-complete', { id: upload.id, key: upload.key, visibility: 'public', folderId: 'different' }, { cookie });

  db.failNextFileInsert = true;
  assert.equal((await finish()).status, 500);
  const result = await (await finish()).json();
  assert.equal(result.file.folderId, 'target');
  assert.equal(result.file.visibility, 'private');
  assert.equal((await (await finish()).json()).file.id, result.file.id);
  db.sqlite.prepare('UPDATE chunk_uploads SET touched_at = ? WHERE upload_id = ?').run(Date.now() - 25 * 3600_000, upload.id);
  await cleanupChunks(deps);
  assert.ok(objects.has(result.file.storageKey));
  assert.equal(objects.has(upload.key), false);
});

test('collection presign retries without double-counting the last slot', async (t) => {
  const { db, meta, objects, r2, json } = fixture(t);
  r2.presignEnabled = true;
  r2.presignedPutUrl = async key => 'https://test.invalid/' + key;
  r2.copy = async (from, to) => objects.set(to, { ...objects.get(from) });
  await meta.createDropLink({ token: 'inbox', maxFiles: 1, maxFileSize: 1024 });
  const upload = await (await json('/api/drop/inbox/upload-url', { name: 'a.txt', size: 4 })).json();
  assert.ok(upload.ok);
  objects.set(upload.key, { size: 4 });
  const finish = () => json('/api/drop/inbox/upload-complete', { id: upload.id, key: upload.key });

  db.failNextFileInsert = true;
  assert.equal((await finish()).status, 500);
  assert.equal((await meta.getDropLink('inbox')).usedFiles, 0);
  const receipt = await (await finish()).json();
  assert.equal(receipt.usedFiles, 1);
  assert.ok(Number.isFinite(Date.parse(receipt.file.uploadedAt)));
  assert.deepEqual(await (await finish()).json(), receipt);
});

test('multipart sign, record and cancel stay on the existing upload task', async (t) => {
  const { app, deps, meta, r2, json, logIn } = fixture(t);
  const cookie = await logIn();
  deps.config.chunkSize = 4;
  r2.presignEnabled = true;
  r2.createMultipartUpload = async () => 'multipart-id';
  r2.presignedPartUrl = async (_id, _key, part) => 'https://test.invalid/' + part;
  const query = new URLSearchParams({ uploadId: 'direct-test', index: '0', total: '1', size: '4', name: 'a.txt' });
  const path = '/api/upload/chunk?' + query;
  assert.equal((await json(path + '&phase=sign', {}, { cookie })).status, 501);
  deps.config.directMultipart = true;
  assert.equal((await (await json(path + '&phase=sign', {}, { cookie })).json()).url, 'https://test.invalid/1');
  const r = await app.request(path + '&phase=record', {
    method: 'POST', headers: { Cookie: cookie, 'X-RelayBox-Part-ETag': '"test-etag"' },
  });
  assert.equal(r.status, 200);
  assert.equal((await meta.getChunkUpload('direct-test')).received[0].etag, 'test-etag');
  assert.equal((await json(path + '&phase=cancel', {}, { cookie })).status, 200);
  assert.equal((await json(path + '&phase=sign', {}, { cookie })).status, 409);
  await cleanupChunks(deps);
  assert.equal(await meta.getChunkUpload('direct-test'), null);
});

test('Release watcher keeps the old release until missing assets are retried', async (t) => {
  const { deps, meta, r2 } = fixture(t);
  const repo = 'demo-owner/demo-repo';
  const requested = new Map();
  const assets = ['one.bin', 'two.bin'].map((name, index) => ({
    id: index + 1, name, size: 3, browser_download_url: 'https://github.com/' + repo + '/releases/download/v2/' + name,
  }));
  r2.put = async () => {};
  deps.fetch = async url => {
    if (url.startsWith('https://api.github.com/')) return Response.json({ tag_name: 'v2', assets });
    requested.set(url, (requested.get(url) || 0) + 1);
    if (url.endsWith('/two.bin') && requested.get(url) === 1) return new Response(null, { status: 503 });
    return new Response('123', { headers: { 'Content-Length': '3' } });
  };
  await meta.createFile({ id: 'old', name: 'old.bin', storage: 'r2', storageKey: 'old', visibility: 'private', size: 3, uploadedAt: new Date().toISOString() });
  const watch = await meta.createGithubWatch({ id: 'watch', repo, lastTag: 'v1', lastFileIds: ['old'], replaceOld: true });
  assert.equal((await runSingleGithubWatch(deps, watch)).ok, false);
  const state = await meta.getGithubWatch('watch');
  assert.equal(state.lastTag, 'v1');
  assert.equal((await meta.getFile('old')).deletedAt, null);
  assert.equal(Object.keys(state.pendingAssets.files).length, 1);
  assert.equal((await runSingleGithubWatch(deps, state)).ok, true);
  assert.ok((await meta.getFile('old')).deletedAt);
  assert.equal((await meta.getGithubWatch('watch')).lastTag, 'v2');
  assert.deepEqual([...requested.values()], [1, 2]);
});

test('directory continuation avoids all-site listing and preserves file response shape', async (t) => {
  const { meta, json, logIn } = fixture(t);
  const cookie = await logIn();
  await meta.createFile({ id: 'one', name: 'a.bin', storage: 'r2', storageKey: 'one', visibility: 'private', size: 3, uploadedAt: new Date().toISOString() });
  meta.getDirListingBundle = async () => { throw new Error('page should not request global aggregates'); };
  const result = await json('/api/files?limit=1&offset=0&view=page', undefined, { cookie, method: 'GET' });
  assert.equal(result.status, 200);
  const page = await result.json();
  assert.equal(page.totalFiles, 1);
  assert.equal(page.files[0].id, 'one');
  assert.equal(page.hasMore, false);
});

test('directory first page keeps access and upload settings without global aggregates', async (t) => {
  const { db, meta, json, logIn } = fixture(t);
  const cookie = await logIn();
  const now = new Date().toISOString();
  for (const folder of [
    { id: 'visible', name: 'Visible' },
    { id: 'nested', name: 'Nested', parentId: 'visible' },
    { id: 'hidden', name: 'Hidden' },
  ]) await meta.createFolder({ ...folder, createdAt: now });
  for (const [id, folderId, visibility] of [
    ['public-child', 'nested', 'public'],
    ['private-child', 'hidden', 'private'],
    ['root-file', null, 'private'],
  ]) {
    await meta.createFile({ id, name: id, folderId, visibility, uploadedAt: now, storage: 'r2', storageKey: id, size: 3 });
  }
  const statements = [];
  const prepare = db.prepare.bind(db);
  db.prepare = sql => {
    statements.push(sql);
    return prepare(sql);
  };
  const list = async (path, auth) => {
    const response = await json(path, undefined, { cookie: auth, method: 'GET' });
    assert.equal(response.status, 200);
    return response.json();
  };
  const lite = await list('/api/files?limit=5&view=directory', cookie);
  const visitor = await list('/api/files?limit=5&view=directory');
  assert.deepEqual(lite.files.map(file => file.id), ['root-file']);
  assert.ok(lite.pools.some(pool => pool.id === 'builtin-r2'));
  assert.equal(lite.folders.find(folder => folder.id === 'hidden').fileCount, 1);
  assert.equal(lite.folders.find(folder => folder.id === 'visible').folderCount, 1);
  assert.ok(lite.maxUploadSize > 0);
  assert.ok(!Object.hasOwn(lite, 'trashCount'));
  assert.deepEqual(visitor.files, []);
  assert.deepEqual(visitor.folders.map(folder => folder.id), ['visible']);
  assert.equal(visitor.folders[0].folderCount, 1);
  assert.ok(!statements.some(sql => /GROUP BY effective_pool_id|SUM\(size\), 0\) AS total_bytes FROM files WHERE deleted_at IS NOT NULL/.test(sql)));
  const legacy = await list('/api/files?limit=5', cookie);
  assert.equal(legacy.trashCount, 0);
  assert.ok(statements.some(sql => sql.includes('GROUP BY effective_pool_id')));
});

test('revoked content and thumbnails never consult old edge entries', async (t) => {
  const { app, meta, deps, r2 } = fixture(t);
  const current = new Date().toISOString();
  const file = { id: 'one', name: 'one.jpg', size: 3, storage: 'r2', storageKey: 'one', visibility: 'private', uploadedAt: current };
  await meta.createFile(file);
  deps.cache = { async match() { throw new Error('private files must not check cache'); } };
  r2.get = async () => { assert.fail('private file should not be returned to a visitor'); };
  r2.getThumb = async () => { assert.fail('private thumb should not be read for a visitor'); };
  assert.equal((await app.request('/f/one')).status, 403);
  assert.equal((await app.request('/thumb/one')).status, 404);
  await meta.updateFile('one', { visibility: 'public', deletedAt: current });
  assert.equal((await app.request('/f/one')).status, 404);
  assert.equal((await app.request('/thumb/one')).status, 404);
});
