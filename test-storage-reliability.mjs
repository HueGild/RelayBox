import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { D1MetaStore } from './src/adapters/cf/d1-meta.js';
import { createApp } from './src/core/app.js';
import { cleanupChunks, cleanupExpired } from './src/core/lib/cleanup.js';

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
  return { db, meta, deps, objects, r2, json, addChunkUpload, logIn };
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
  const { deps, meta, objects, r2, json, logIn } = fixture(t);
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
  await cleanupExpired(deps);
  assert.equal(await meta.getFile('retry'), null);
  assert.equal(objects.size, 0);
});
