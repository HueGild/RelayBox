import { extOf, keyOf, MIME } from './util.js';

export const DIRECT_URL_TTL = 900;

export async function issueSingleUpload(deps, target, params) {
  const id = crypto.randomUUID();
  const key = `staging/${keyOf(id, params.name)}`;
  const uploadUrl = await target.driver.presignedPutUrl(key, { contentLength: params.size, expiresIn: DIRECT_URL_TTL });
  await deps.meta.createChunkUpload({
    ...params, uploadId: id, fileId: id, storageKey: key, total: 1,
    poolId: target.poolId, transferKind: 'single',
  });
  return { id, key, uploadUrl, expiresIn: DIRECT_URL_TTL, poolId: target.poolId };
}

export async function promoteSingleUpload(target, task) {
  const key = keyOf(task.fileId, task.name);
  const final = await target.driver.head(key);
  if (final && final.size === task.size) return key;
  const staged = await target.driver.head(task.storageKey);
  if (!staged || staged.size !== task.size) return null;
  const mime = MIME[extOf(task.name)] || 'application/octet-stream';
  await target.driver.copy(task.storageKey, key, mime);
  const copied = await target.driver.head(key);
  if (!copied || copied.size !== task.size) throw new Error('Copied file size mismatch');
  return key;
}

export async function transferChunk(c, deps, task, driver, index, expectedSize) {
  if (task.transferKind === 'single') return c.json({ ok: false, error: '上传类型不一致' }, 409);
  const phase = c.req.query('phase');
  if (phase === 'status') {
    return c.json({ ok: true, received: task.received.filter(part => part.etag).map(part => part.partNumber), completed: !!task.completedAt });
  }
  if (task.completedAt) {
    return c.json({ ok: true, received: index, done: task.received.length, total: task.total, completed: true });
  }
  if (phase === 'cancel') {
    if (!(await deps.meta.cancelChunkUpload(task.uploadId))) {
      return c.json({ ok: false, error: '上传任务已结束' }, 409);
    }
    return c.json({ ok: true });
  }
  if (phase === 'sign') {
    if (!deps.config.directMultipart || !driver?.presignEnabled) {
      return c.json({ ok: false, fallback: true, error: '分片直传未启用' }, 501);
    }
    const initialized = await deps.meta.prepareChunkObject(task.uploadId, driver);
    if (!initialized?.r2UploadId || initialized.completedAt) {
      return c.json({ ok: false, error: '上传任务已完成或失效' }, 409);
    }
    const url = await driver.presignedPartUrl(initialized.r2UploadId, initialized.storageKey, index + 1, 300);
    return c.json({ ok: true, url });
  }

  let updated;
  if (phase === 'record') {
    const etag = c.req.header('X-RelayBox-Part-ETag') || '';
    if (!task.r2UploadId || !etag || etag.length > 256 || /[^\x21-\x7e]/.test(etag)) {
      return c.json({ ok: false, error: '分片 ETag 无效' }, 400);
    }
    // S3-compatible pools require the original quoted ETag; the native R2 binding uses the raw value.
    const partETag = task.poolId ? etag : etag.replace(/^"|"$/g, '');
    updated = await deps.meta.recordChunkPart(task.uploadId, index, partETag);
  } else if (phase) {
    return c.json({ ok: false, error: '分片操作无效' }, 400);
  } else {
    const reader = c.req.raw.body?.getReader();
    if (!reader) return c.json({ ok: false, error: '没有收到分片' }, 400);
    const buffer = new Uint8Array(expectedSize);
    let length = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (length + value.byteLength > expectedSize) {
          await reader.cancel().catch(() => {});
          return c.json({ ok: false, error: '分片大小超出预期' }, 413);
        }
        buffer.set(value, length);
        length += value.byteLength;
      }
    } catch {
      return c.json({ ok: false, error: '读取分片失败' }, 400);
    } finally {
      reader.releaseLock();
    }
    if (length !== expectedSize) return c.json({ ok: false, error: '分片大小不对' }, 400);
    updated = await deps.meta.writeChunkPart(task.uploadId, index, buffer, driver);
  }

  if (!updated) return c.json({ ok: false, error: '上传任务不存在或已过期' }, 404);
  return c.json({ ok: true, received: index, done: updated.received.length, total: task.total });
}
