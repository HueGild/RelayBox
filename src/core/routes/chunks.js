// RelayBox core routes — chunked upload (chunk / chunk-status / chunk-complete).
// Supports built-in R2, built-in local disk (VPS), dynamic S3/R2 pools (v3.2), and sub-accounts (v3.8.0).

import { readJsonBody, kindOf, extOf, safeName, parseDim, parseExpiresHours, expiresAtOf, CHUNK_SIZE, MIN_FREE_BYTES, log } from '../lib/util.js';
import { getAuthContext, assertFolderInSubtree, checkUserQuota, auditUserPrefix, authOrPassword, authFail, clientMeta } from '../lib/auth.js';
import { recordAudit } from '../lib/audit.js';
import { BUILTIN_R2_ID, resolveUploadTarget } from './pools.js';

export function firstMissingPart(meta) {
  const present = new Set(meta.received.filter((part) => part.etag).map((part) => part.partNumber));
  for (let index = 0; index < meta.total; index++) {
    if (!present.has(index)) return index;
  }
  return -1;
}

function requestedTarget(input, user) {
  const poolId = typeof input.poolId === 'string' ? input.poolId.trim() : '';
  return {
    folderId: input.folderId || user?.rootFolderId || null,
    poolId: poolId === BUILTIN_R2_ID ? null : poolId || null,
    storage: 'r2',
    visibility: input.visibility === 'public' ? 'public' : 'private',
    expiresHours: parseExpiresHours(input.expires),
  };
}

function matchesTarget(task, input, user) {
  if (!['folderId', 'poolId', 'storage', 'visibility', 'expires'].some(field => input[field] !== undefined)) return true;
  const target = requestedTarget(input, user);
  return Object.keys(target).every(field => target[field] === task[field]);
}

async function canAccessTask(deps, task, user) {
  if (task.ownerId && task.ownerId !== (user?.id || 'admin')) return false;
  return !user || await assertFolderInSubtree(deps, task.folderId, user.rootFolderId);
}

export function registerChunks(app) {
  app.post('/api/upload/chunk', async (c) => {
    const deps = c.get('deps');
    const chunkSize = Number(deps.config.chunkSize) > 0 ? Number(deps.config.chunkSize) : CHUNK_SIZE;
    if (deps.local.freeBytes() < MIN_FREE_BYTES) {
      return c.json({ ok: false, error: '磁盘空间不足' }, 507);
    }
    const authCtx = await getAuthContext(c, deps);
    if (authCtx.user) {
      if (!authCtx.user.canUpload) return c.json({ ok: false, error: '当前账号没有上传权限' }, 403);
    } else if (!authCtx.isAdmin) {
      const auth = await authOrPassword(c, deps, c.req.header('X-Upload-Password') || '');
      if (auth !== 'ok') return authFail(c, auth);
    }
    const q = c.req.query();
    const uploadId = (q.uploadId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    const index = Number(q.index);
    const total = Number(q.total);
    const name = safeName(q.name || '');
    const size = Number(q.size);
    if (!uploadId || !Number.isInteger(index) || index < 0 || total !== Math.ceil(size / chunkSize) || index >= total || !name || !Number.isFinite(size) || size <= 0 || size > deps.config.maxUploadSize) {
      return c.json({ ok: false, error: '参数不对' }, 400);
    }
    const target = requestedTarget(q, authCtx.user);
    if (authCtx.user) {
      if (!(await assertFolderInSubtree(deps, target.folderId, authCtx.user.rootFolderId))) {
        return c.json({ ok: false, error: '无权上传到该目录' }, 403);
      }
      const qCheck = await checkUserQuota(deps, authCtx.user, size);
      if (!qCheck.ok) {
        return c.json({ ok: false, error: '已超出账号空间配额' }, 413);
      }
    }
    const chunks = [];
    let len = 0;
    try {
      const rawBody = c.req.raw.body;
      const reader = rawBody ? rawBody.getReader() : null;
      if (!reader) throw new Error('no body');
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        len += value.length;
        if (len > chunkSize + 1024 * 1024) return c.json({ ok: false, error: '分片太大' }, 413);
      }
    } catch (e) {
      return c.json({ ok: false, error: '读取分片失败' }, 400);
    }
    const buf = new Uint8Array(len);
    let offset = 0;
    for (const part of chunks) {
      buf.set(part, offset);
      offset += part.length;
    }
    const expect = index === total - 1 ? size - index * chunkSize : chunkSize;
    if (buf.byteLength !== expect) return c.json({ ok: false, error: '分片大小不对' }, 400);

    let meta = await deps.meta.getChunkUpload(uploadId);
    const resolved = await resolveUploadTarget(deps, target.poolId, target.storage);
    if (!resolved.ok) return c.json({ ok: false, error: resolved.error }, resolved.status || 400);
    if (!meta) {
      meta = await deps.meta.createChunkUpload({
        ...target, uploadId, name, size, total, ownerId: authCtx.user?.id || 'admin',
        createdAt: Date.now(), received: [],
      });
    }
    if (!(await canAccessTask(deps, meta, authCtx.user))) {
      return c.json({ ok: false, error: '无权操作该上传任务' }, 403);
    }
    if (meta.name !== name || meta.size !== size || meta.total !== total
        || !matchesTarget(meta, q, authCtx.user)) {
      return c.json({ ok: false, error: '分片信息和首次不一致' }, 409);
    }
    const uploadTarget = meta.poolId === target.poolId && meta.storage === target.storage
      ? resolved
      : await resolveUploadTarget(deps, meta.poolId, meta.storage);
    if (!uploadTarget.ok) return c.json({ ok: false, error: uploadTarget.error }, uploadTarget.status || 400);
    const updated = await deps.meta.writeChunkPart(uploadId, index, buf, uploadTarget.driver);
    if (!updated) return c.json({ ok: false, error: '上传任务不存在或已过期' }, 404);
    return c.json({ ok: true, received: index, done: updated.received.length, total });
  });

  app.get('/api/upload/chunk-status', async (c) => {
    const deps = c.get('deps');
    const authCtx = await getAuthContext(c, deps);
    if (authCtx.user) {
      if (!authCtx.user.canUpload) return c.json({ ok: false, error: '当前账号没有上传权限' }, 403);
    } else if (!authCtx.isAdmin) {
      const auth = await authOrPassword(c, deps, c.req.header('X-Upload-Password') || '');
      if (auth !== 'ok') return authFail(c, auth);
    }
    const uploadId = (c.req.query('uploadId') || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    const meta = uploadId ? await deps.meta.getChunkUpload(uploadId) : null;
    if (!meta) return c.json({ ok: true, received: [], meta: null });
    if (!(await canAccessTask(deps, meta, authCtx.user))) {
      return c.json({ ok: false, error: '无权查看该上传任务' }, 403);
    }
    if (!matchesTarget(meta, c.req.query(), authCtx.user)) {
      return c.json({ ok: false, error: '续传目标和首次不一致' }, 409);
    }
    return c.json({
      ok: true,
      received: meta.received.filter((r) => r.etag).map((r) => r.partNumber),
      meta: { name: meta.name, size: meta.size, total: meta.total },
    });
  });

  app.post('/api/upload/chunk-complete', async (c) => {
    const deps = c.get('deps');
    const body = await readJsonBody(c);
    const cleanId = String(body.uploadId || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    const authCtx = await getAuthContext(c, deps);
    if (authCtx.user) {
      if (!authCtx.user.canUpload) return c.json({ ok: false, error: '当前账号没有上传权限' }, 403);
    } else if (!authCtx.isAdmin) {
      const auth = await authOrPassword(c, deps, body.password || '');
      if (auth !== 'ok') return authFail(c, auth);
    }
    const meta = cleanId ? await deps.meta.getChunkUpload(cleanId) : null;
    if (!meta) return c.json({ ok: false, error: '上传任务不存在或已过期' }, 404);
    if (!(await canAccessTask(deps, meta, authCtx.user))) {
      return c.json({ ok: false, error: '无权完成该上传任务' }, 403);
    }
    if (!matchesTarget(meta, body, authCtx.user)) {
      return c.json({ ok: false, error: '续传目标和首次不一致' }, 409);
    }
    const task = await deps.meta.touchChunkUpload(cleanId);
    if (!task) return c.json({ ok: false, error: '上传任务不存在或已过期' }, 404);

    const completed = async () => {
      const file = await deps.meta.getFile(task.fileId);
      if (!file || file.deletedAt || file.storageKey !== task.storageKey) {
        return c.json({ ok: false, error: '已登记的文件不存在' }, 404);
      }
      if (authCtx.user && !(await assertFolderInSubtree(deps, file.folderId, authCtx.user.rootFolderId))) {
        return c.json({ ok: false, error: '无权访问该文件' }, 403);
      }
      return c.json({ ok: true, file });
    };
    if (task.completedAt) return completed();
    if (authCtx.user) {
      const qCheck = await checkUserQuota(deps, authCtx.user, task.size);
      if (!qCheck.ok) {
        return c.json({ ok: false, error: '已超出账号空间配额' }, 413);
      }
    }
    const missing = firstMissingPart(task);
    if (missing !== -1) return c.json({ ok: false, error: `还缺第 ${missing + 1} 片` }, 400);
    const target = await resolveUploadTarget(deps, task.poolId, 'r2');
    if (!target.ok) return c.json({ ok: false, error: target.error }, target.status || 400);
    if (!task.r2UploadId || !task.storageKey) return c.json({ ok: false, error: '上传任务未初始化' }, 400);
    try {
      if (await deps.meta.assembleChunks(task, target.driver) !== task.size) throw new Error('assembled size mismatch');
    } catch (e) {
      log('chunk assemble failed:', e && e.message);
      return c.json({ ok: false, error: '合并失败，请重试' }, 500);
    }

    const ext = extOf(task.name);
    const folder = task.folderId ? await deps.meta.getFolder(task.folderId) : null;
    if (task.folderId && !folder && body.folderId !== undefined) {
      return c.json({ ok: false, error: '续传目标文件夹已不存在，请重新选择上传目录' }, 409);
    }
    const folderId = folder?.id || authCtx.user?.rootFolderId || null;
    const { uploadIp, uploadGeo } = clientMeta(c, deps);
    const item = {
      id: task.fileId, name: task.name, size: task.size, ext, kind: kindOf(ext),
      visibility: task.visibility, storage: task.storage, storageKey: task.storageKey, folderId,
      expiresAt: expiresAtOf(task.expiresHours),
      uploadedAt: new Date().toISOString(),
      downloads: 0,
      uploadIp, uploadGeo,
      width: parseDim(body.width),
      height: parseDim(body.height),
      poolId: task.poolId || null,
      ownerId: authCtx.user ? authCtx.user.id : null,
    };
    try {
      if (!(await deps.meta.createFile(item, { uploadId: cleanId }))) return completed();
    } catch (e) {
      log('meta save failed:', e && e.message);
      return c.json({ ok: false, error: '保存失败' }, 500);
    }
    if (authCtx.user) {
      await recordAudit(deps, c, 'file_upload', task.name, `${auditUserPrefix(authCtx)}${task.size} bytes (chunked)`);
    }
    log('uploaded (chunked):', task.name, (task.size / 1024 / 1024).toFixed(2) + 'MB', task.poolId || task.storage);
    return c.json({ ok: true, file: item });
  });
}
