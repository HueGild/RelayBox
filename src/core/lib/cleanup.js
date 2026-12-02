// RelayBox core lib — expiry + 7-day trash + stale-chunk + expired-user-session cleanup (v3.8.0).

import { log, CHUNK_TTL_MS } from './util.js';
import { resolveStorageForFile, buildPoolSummaries } from '../routes/pools.js';
import { trashTtlMsOf, purgeFilePermanently } from '../routes/trash.js';
import { maybeSendDailyReport } from './notify.js';
import { runScheduledGithubWatches } from '../routes/github.js';

export async function cleanupExpired(deps) {
  const ttlMs = trashTtlMsOf(deps);
  const now = Date.now();
  const [expired, trashExpired] = await Promise.all([
    deps.meta.listExpiredFiles(now),
    deps.meta.listTrashExpiredFiles(now - ttlMs),
  ]);

  for (const file of [...expired, ...trashExpired]) {
    if (await purgeFilePermanently(deps, file)) log('expired file removed:', file.name);
  }

  await deps.meta.deleteExpiredSessions(now);
  if (typeof deps.meta.deleteExpiredUserSessions === 'function') {
    await deps.meta.deleteExpiredUserSessions(now);
  }
  if (typeof deps.meta.deleteExpiredShares === 'function') {
    await deps.meta.deleteExpiredShares(now);
  }
  if (typeof deps.meta.deleteExpiredDropLinks === 'function') {
    await deps.meta.deleteExpiredDropLinks(now);
  }
  if (typeof deps.meta.deleteOldAuditLogs === 'function') {
    await deps.meta.deleteOldAuditLogs(now - 30 * 24 * 3600 * 1000);
  }
  await cleanupChunks(deps);
  await runScheduledGithubWatches(deps);
  await maybeSendDailyReport(deps, async () => (
    buildPoolSummaries(deps, null, { authed: true, includeAdminMeta: false })
  ));
}

export async function cleanupChunks(deps) {
  try {
    const now = Date.now();
    const cutoff = now - CHUNK_TTL_MS;
    const retryBefore = now - 5 * 60 * 1000;
    const stale = await deps.meta.listStaleChunkUploads(cutoff, retryBefore);
    for (const uploadId of stale) {
      try {
        const task = await deps.meta.claimStaleChunkUpload(uploadId, cutoff, retryBefore);
        if (!task) continue;
        if (!task.completedAt && task.r2UploadId && task.storageKey) {
          const resolved = await resolveStorageForFile(deps, task);
          if (!resolved.ok) throw new Error(resolved.error);
          await resolved.driver.abortMultipartUpload(task.r2UploadId, task.storageKey);
          await resolved.driver.delete(task.storageKey);
        }
        await deps.meta.deleteChunkUpload(uploadId);
      } catch (error) {
        log('stale upload cleanup failed:', uploadId, error?.message);
      }
    }
  } catch (error) {
    log('cleanupChunks error:', error?.message);
  }
}
