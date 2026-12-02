// RelayBox Cloudflare adapter — D1MetaStore (Workers target).
// Implements the MetaStore contract on D1 (SQLite) + the chunk-part bytes
// via the R2 multipart API (through the injected R2Storage).

import { FAIL_WINDOW_MS, FAIL_LIMIT, CHUNK_SIZE, MIME, extOf, parseDim, newId, keyOf } from '../../core/lib/util.js';

const BATCH_SIZE_DUP_NAMES = 40;
const BATCH_SIZE_IDS = 50;
const MIN_MS_TIMESTAMP = 1_000_000_000_000; // 2001-09-09 in ms; guards against seconds vs ms

/** ISO string -> ms (null stays null). */
function isoToMs(v) {
  if (v === null || v === undefined) return null;
  const n = new Date(v).getTime();
  return Number.isFinite(n) ? n : null;
}
/** ms -> ISO string (null stays null). */
function msToIso(v) {
  if (v === null || v === undefined) return null;
  return new Date(v).toISOString();
}

export class D1MetaStore {
  constructor(db, r2storage) {
    if (!db) throw new Error('D1MetaStore requires a D1 database binding');
    this.db = db;
    this.r2 = r2storage || null;
  }

  // ---- row mapping ----
  _rowToFile(r) {
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      size: r.size,
      ext: r.ext || '',
      kind: r.kind || 'file',
      storage: r.storage === 'r2' ? 'r2' : 'local',
      storageKey: r.storage_key || `${r.id}_${r.name}`,
      folderId: (typeof r.folder_id === 'string' && r.folder_id) ? r.folder_id : null,
      visibility: r.visibility === 'private' ? 'private' : 'public',
      expiresAt: msToIso(r.expires_at),
      downloads: typeof r.downloads === 'number' ? r.downloads : 0,
      uploadedAt: msToIso(r.uploaded_at),
      uploadIp: (typeof r.upload_ip === 'string' && r.upload_ip) ? r.upload_ip : null,
      uploadGeo: (typeof r.upload_geo === 'string' && r.upload_geo) ? r.upload_geo : null,
      width: parseDim(r.width),
      height: parseDim(r.height),
      poolId: (typeof r.pool_id === 'string' && r.pool_id) ? r.pool_id : null,
      deletedAt: msToIso(r.deleted_at),
      contentRevision: r.content_revision || '',
      pinned: r.pinned === 1,
      note: typeof r.note === 'string' ? r.note : '',
      ownerId: (typeof r.owner_id === 'string' && r.owner_id) ? r.owner_id : null,
    };
  }
  _rowToFolder(r) {
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      parentId: (typeof r.parent_id === 'string' && r.parent_id) ? r.parent_id : null,
      createdAt: msToIso(r.created_at),
    };
  }
  _rowToShare(r) {
    if (!r) return null;
    return {
      token: r.token,
      fileId: r.file_id || null,
      folderId: r.folder_id || null,
      code: typeof r.code === 'string' ? r.code : '',
      burn: r.burn === 1,
      maxDownloads: typeof r.max_downloads === 'number' ? r.max_downloads : 0,
      usedDownloads: typeof r.used_downloads === 'number' ? r.used_downloads : 0,
      pickupCode: (typeof r.pickup_code === 'string' && r.pickup_code) ? r.pickup_code : null,
      expiresAt: msToIso(r.expires_at),
      createdAt: msToIso(r.created_at),
    };
  }
  _rowToChunk(r) {
    if (!r) return null;
    let received = [];
    try {
      const v = JSON.parse(r.received || '[]');
      if (Array.isArray(v)) received = v;
    } catch { received = []; }
    received = received
      .map((x) => (typeof x === 'number' ? { partNumber: x, etag: null } : x))
      .filter((x) => x && Number.isInteger(x.partNumber))
      .sort((a, b) => a.partNumber - b.partNumber);
    return {
      uploadId: r.upload_id,
      r2UploadId: r.r2_upload_id || null,
      storageKey: r.storage_key || null,
      name: r.name,
      size: r.size,
      total: r.total,
      received,
      storage: r.storage === 'r2' ? 'r2' : 'local',
      folderId: (typeof r.folder_id === 'string' && r.folder_id) ? r.folder_id : null,
      visibility: r.visibility === 'private' ? 'private' : 'public',
      expiresHours: typeof r.expires_hours === 'number' ? r.expires_hours : 0,
      createdAt: r.created_at,
      fileId: r.file_id || null,
      completedAt: r.completed_at || null,
      transferKind: r.transfer_kind || 'proxy',
      touchedAt: r.touched_at ?? r.created_at,
      ownerId: r.owner_id || null,
      chunkSize: CHUNK_SIZE,
      poolId: (typeof r.pool_id === 'string' && r.pool_id) ? r.pool_id : null,
    };
  }

  // ---- files ----
  async getFile(id) {
    const r = await this.db.prepare('SELECT * FROM files WHERE id = ?').bind(id).first();
    return this._rowToFile(r);
  }

  _orderByForSort(sort) {
    switch (sort) {
      case 'time-asc': return 'pinned DESC, uploaded_at ASC';
      case 'name-asc': return 'pinned DESC, lower(name) ASC, uploaded_at DESC';
      case 'name-desc': return 'pinned DESC, lower(name) DESC, uploaded_at DESC';
      case 'size-desc': return 'pinned DESC, size DESC, uploaded_at DESC';
      case 'size-asc': return 'pinned DESC, size ASC, uploaded_at DESC';
      case 'time-desc':
      default: return 'pinned DESC, uploaded_at DESC';
    }
  }

  async listFiles(folderId, { authed, limit = 0, offset = 0, sort = 'time-desc' } = {}) {
    const now = Date.now();
    const orderBy = this._orderByForSort(sort);
    const baseSql = `SELECT * FROM files WHERE folder_id IS ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND (? OR visibility = ?) ORDER BY ${orderBy}`;
    if (Number.isInteger(limit) && limit > 0) {
      const safeOffset = (Number.isInteger(offset) && offset > 0) ? offset : 0;
      const { results } = await this.db.prepare(`${baseSql} LIMIT ? OFFSET ?`)
        .bind(folderId || null, now, authed ? 1 : 0, 'public', limit, safeOffset).all();
      return (results || []).map((r) => this._rowToFile(r));
    }
    const { results } = await this.db.prepare(baseSql)
      .bind(folderId || null, now, authed ? 1 : 0, 'public').all();
    return (results || []).map((r) => this._rowToFile(r));
  }

  async getDirectoryPage(folderId, { authed, limit, offset, sort }) {
    const [files, stats] = await Promise.all([
      this.listFiles(folderId, { authed, limit, offset, sort }),
      this.getFolderFileStats(folderId, { authed }),
    ]);
    return { files, totalFiles: stats.count, hasMore: offset + files.length < stats.count };
  }

  async listFileSharesForPage(ids) {
    const shares = [];
    for (let offset = 0; offset < ids.length; offset += BATCH_SIZE_IDS) {
      const batch = ids.slice(offset, offset + BATCH_SIZE_IDS);
      const { results } = await this.db.prepare(
        `SELECT * FROM shares WHERE file_id IN (${batch.map(() => '?').join(',')})`,
      ).bind(...batch).all();
      shares.push(...(results || []).map(row => this._rowToShare(row)));
    }
    return shares;
  }

  async getDirListingBundle(folderId, { authed, limit = 0, offset = 0, sort = 'time-desc', includeGlobalStats = true } = {}) {
    const now = Date.now();
    const orderBy = this._orderByForSort(sort);
    const authedFlag = authed ? 1 : 0;
    const fid = folderId || null;

    const folderCountsStmt = includeGlobalStats
      ? this.db.prepare(
        'SELECT folder_id, COUNT(*) AS cnt FROM files WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND (? OR visibility = ?) AND folder_id IS NOT NULL GROUP BY folder_id',
      ).bind(now, authedFlag, 'public')
      : authed
        ? this.db.prepare(
          'SELECT d.id AS folder_id, COUNT(f.id) AS cnt FROM folders AS d LEFT JOIN files AS f ON f.folder_id = d.id AND f.deleted_at IS NULL AND (f.expires_at IS NULL OR f.expires_at > ?) WHERE d.parent_id IS ? GROUP BY d.id',
        ).bind(now, fid)
        : this.db.prepare(
          `WITH RECURSIVE subtree(id) AS (
             SELECT id FROM folders WHERE parent_id IS ?
             UNION SELECT d.id FROM folders d JOIN subtree s ON d.parent_id = s.id
           )
           SELECT f.folder_id, COUNT(*) AS cnt FROM subtree s JOIN files f ON f.folder_id = s.id
           WHERE f.deleted_at IS NULL AND (f.expires_at IS NULL OR f.expires_at > ?) AND f.visibility = 'public'
           GROUP BY f.folder_id`,
        ).bind(fid, now);

    const baseFilesSql = `SELECT * FROM files WHERE folder_id IS ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND (? OR visibility = ?) ORDER BY ${orderBy}`;
    const filesStmt = (Number.isInteger(limit) && limit > 0)
      ? this.db.prepare(`${baseFilesSql} LIMIT ? OFFSET ?`).bind(fid, now, authedFlag, 'public', limit, (Number.isInteger(offset) && offset > 0) ? offset : 0)
      : this.db.prepare(baseFilesSql).bind(fid, now, authedFlag, 'public');

    const stmts = [
      this.db.prepare('SELECT * FROM folders'),
      filesStmt,
      this.db.prepare(
        "SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS total_bytes, COALESCE(SUM(CASE WHEN storage = 'r2' THEN size ELSE 0 END), 0) AS r2_bytes, COALESCE(SUM(CASE WHEN storage != 'r2' THEN size ELSE 0 END), 0) AS local_bytes FROM files WHERE folder_id IS ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND (? OR visibility = ?)",
      ).bind(fid, now, authedFlag, 'public'),
      folderCountsStmt,
    ];
    if (includeGlobalStats) {
      stmts.push(this.db.prepare(
        "SELECT CASE WHEN pool_id IS NOT NULL AND pool_id != '' THEN pool_id WHEN storage = 'r2' THEN 'builtin-r2' ELSE 'builtin-local' END AS effective_pool_id, COUNT(*) AS file_count, COALESCE(SUM(size), 0) AS used_bytes, SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END) AS active_count, SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS trash_count FROM files WHERE (deleted_at IS NOT NULL OR expires_at IS NULL OR expires_at > ?) GROUP BY effective_pool_id",
      ).bind(now));
    }
    if (includeGlobalStats && authed) {
      stmts.push(this.db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS total_bytes FROM files WHERE deleted_at IS NOT NULL'));
    }

    const res = typeof this.db.batch === 'function'
      ? await this.db.batch(stmts)
      : await Promise.all(stmts.map(stmt => stmt.all()));
    const folders = ((res[0] && res[0].results) || []).map((r) => this._rowToFolder(r));
    const files = ((res[1] && res[1].results) || []).map((r) => this._rowToFile(r));
    const fsRow = (res[2] && res[2].results && res[2].results[0]) || null;
    const folderStats = {
      count: Number((fsRow && fsRow.count) || 0),
      totalBytes: Number((fsRow && fsRow.total_bytes) || 0),
      r2Bytes: Number((fsRow && fsRow.r2_bytes) || 0),
      localBytes: Number((fsRow && fsRow.local_bytes) || 0),
    };
    const fileCountByFolder = new Map();
    for (const r of ((res[3] && res[3].results) || [])) {
      if (r && r.folder_id) fileCountByFolder.set(r.folder_id, Number(r.cnt || 0));
    }
    const poolUsageMap = new Map();
    for (const r of ((res[4] && res[4].results) || [])) {
      if (!r || !r.effective_pool_id) continue;
      poolUsageMap.set(r.effective_pool_id, {
        fileCount: Number(r.file_count || 0),
        usedBytes: Number(r.used_bytes || 0),
        activeCount: Number(r.active_count || 0),
        trashCount: Number(r.trash_count || 0),
      });
    }
    const trRow = authed ? ((res[5] && res[5].results && res[5].results[0]) || null) : null;
    const trashStats = {
      count: Number((trRow && trRow.count) || 0),
      totalBytes: Number((trRow && trRow.total_bytes) || 0),
    };
    return { folders, files, folderStats, fileCountByFolder, poolUsageMap, trashStats };
  }

  /**
   * Batch duplicate detection for pre-upload check across one or more folders.
   * Returns a Set of matched keys `${folderId || ''}::${name}::${size}`.
   */
  async findDuplicatesInFolders(items) {
    const matched = new Set();
    if (!Array.isArray(items) || !items.length) return matched;
    const now = Date.now();
    // Group unique names per folderId to keep SQL compact
    const byFolder = new Map();
    for (const it of items) {
      if (!it || typeof it.name !== 'string' || !it.name) continue;
      const fk = it.folderId ? String(it.folderId) : '';
      let names = byFolder.get(fk);
      if (!names) { names = new Set(); byFolder.set(fk, names); }
      names.add(it.name);
    }
    const BATCH = BATCH_SIZE_DUP_NAMES;
    for (const [fk, nameSet] of byFolder.entries()) {
      const fid = fk || null;
      const nameList = [...nameSet];
      for (let i = 0; i < nameList.length; i += BATCH) {
        const slice = nameList.slice(i, i + BATCH);
        const ph = slice.map(() => '?').join(', ');
        const { results } = await this.db.prepare(
          `SELECT name, size FROM files WHERE folder_id IS ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND name IN (${ph})`,
        ).bind(fid, now, ...slice).all();
        for (const r of (results || [])) {
          matched.add(`${fk}::${r.name}::${Number(r.size || 0)}`);
        }
      }
    }
    return matched;
  }

  async getFolderFileStats(folderId, { authed } = {}) {
    const now = Date.now();
    const r = await this.db.prepare(
      "SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS total_bytes, COALESCE(SUM(CASE WHEN storage = 'r2' THEN size ELSE 0 END), 0) AS r2_bytes, COALESCE(SUM(CASE WHEN storage != 'r2' THEN size ELSE 0 END), 0) AS local_bytes FROM files WHERE folder_id IS ? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND (? OR visibility = ?)",
    ).bind(folderId || null, now, authed ? 1 : 0, 'public').first();
    return {
      count: Number((r && r.count) || 0),
      totalBytes: Number((r && r.total_bytes) || 0),
      r2Bytes: Number((r && r.r2_bytes) || 0),
      localBytes: Number((r && r.local_bytes) || 0),
    };
  }

  async getFolderFileCounts({ authed } = {}) {
    const now = Date.now();
    const { results } = await this.db.prepare(
      'SELECT folder_id, COUNT(*) AS cnt FROM files WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND (? OR visibility = ?) AND folder_id IS NOT NULL GROUP BY folder_id',
    ).bind(now, authed ? 1 : 0, 'public').all();
    const map = new Map();
    for (const r of (results || [])) {
      if (r && r.folder_id) map.set(r.folder_id, Number(r.cnt || 0));
    }
    return map;
  }

  async getTrashStats() {
    const r = await this.db.prepare(
      'SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS total_bytes FROM files WHERE deleted_at IS NOT NULL',
    ).first();
    return {
      count: Number((r && r.count) || 0),
      totalBytes: Number((r && r.total_bytes) || 0),
    };
  }

  async getPoolUsageStats({ includeTrashed = true } = {}) {
    const now = Date.now();
    const sql = includeTrashed
      ? `SELECT CASE WHEN pool_id IS NOT NULL AND pool_id != '' THEN pool_id WHEN storage = 'r2' THEN 'builtin-r2' ELSE 'builtin-local' END AS effective_pool_id, COUNT(*) AS file_count, COALESCE(SUM(size), 0) AS used_bytes, SUM(CASE WHEN deleted_at IS NULL THEN 1 ELSE 0 END) AS active_count, SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END) AS trash_count FROM files WHERE (deleted_at IS NOT NULL OR expires_at IS NULL OR expires_at > ?) GROUP BY effective_pool_id`
      : `SELECT CASE WHEN pool_id IS NOT NULL AND pool_id != '' THEN pool_id WHEN storage = 'r2' THEN 'builtin-r2' ELSE 'builtin-local' END AS effective_pool_id, COUNT(*) AS file_count, COALESCE(SUM(size), 0) AS used_bytes, COUNT(*) AS active_count, 0 AS trash_count FROM files WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) GROUP BY effective_pool_id`;
    const { results } = await this.db.prepare(sql).bind(now).all();
    const map = new Map();
    for (const r of (results || [])) {
      if (!r || !r.effective_pool_id) continue;
      map.set(r.effective_pool_id, {
        fileCount: Number(r.file_count || 0),
        usedBytes: Number(r.used_bytes || 0),
        activeCount: Number(r.active_count || 0),
        trashCount: Number(r.trash_count || 0),
      });
    }
    return map;
  }

  async getActiveFileSummary() {
    const now = Date.now();
    const r = await this.db.prepare(
      'SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS total_bytes FROM files WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)',
    ).bind(now).first();
    return {
      count: Number((r && r.count) || 0),
      totalBytes: Number((r && r.total_bytes) || 0),
    };
  }

  async hasFileWithName(folderId, name, excludeId = null) {
    const r = await this.db.prepare(
      'SELECT 1 FROM files WHERE folder_id IS ? AND name = ? AND deleted_at IS NULL AND (? IS NULL OR id != ?) LIMIT 1',
    ).bind(folderId || null, name, excludeId || null, excludeId || null).first();
    return !!r;
  }

  async hasFilesInFolder(folderId) {
    const r = await this.db.prepare(
      'SELECT 1 FROM files WHERE folder_id IS ? AND deleted_at IS NULL LIMIT 1',
    ).bind(folderId || null).first();
    return !!r;
  }

  _poolWhereClause(poolId) {
    if (poolId === 'builtin-r2') {
      return { sql: "(pool_id IS NULL OR pool_id = '') AND storage = 'r2'", binds: [] };
    }
    if (poolId === 'builtin-local') {
      return { sql: "(pool_id IS NULL OR pool_id = '') AND storage != 'r2'", binds: [] };
    }
    return { sql: 'pool_id = ?', binds: [poolId] };
  }

  async listFilesByPool(poolId, { includeTrashed = false, limit = 0 } = {}) {
    const now = Date.now();
    const pw = this._poolWhereClause(poolId);
    const trashClause = includeTrashed
      ? '(deleted_at IS NOT NULL OR expires_at IS NULL OR expires_at > ?)'
      : 'deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)';
    let sql = `SELECT * FROM files WHERE ${pw.sql} AND ${trashClause} ORDER BY uploaded_at DESC`;
    const binds = [...pw.binds, now];
    if (Number.isInteger(limit) && limit > 0) {
      sql += ' LIMIT ?';
      binds.push(limit);
    }
    const { results } = await this.db.prepare(sql).bind(...binds).all();
    return (results || []).map((r) => this._rowToFile(r));
  }

  async countFilesByPool(poolId, { includeTrashed = false } = {}) {
    const now = Date.now();
    const pw = this._poolWhereClause(poolId);
    const trashClause = includeTrashed
      ? '(deleted_at IS NOT NULL OR expires_at IS NULL OR expires_at > ?)'
      : 'deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?)';
    const r = await this.db.prepare(
      `SELECT COUNT(*) AS count FROM files WHERE ${pw.sql} AND ${trashClause}`,
    ).bind(...pw.binds, now).first();
    return Number((r && r.count) || 0);
  }

  async listPurgeCandidates(now, trashCutoff, limit = 4) {
    const { results } = await this.db.prepare(`
      SELECT * FROM files WHERE purge_after <= ?
        OR (purge_after IS NULL AND (
          (deleted_at IS NULL AND expires_at <= ?) OR deleted_at <= ?
        ))
      ORDER BY COALESCE(purge_after, deleted_at, expires_at), id
      LIMIT ?`).bind(now, now, trashCutoff, limit).all();
    return (results || []).map(row => this._rowToFile(row));
  }

  async claimFilePurge(file, now, until) {
    const row = await this.db.prepare(`
      UPDATE files SET purge_after = ?, purge_attempts = purge_attempts + 1
      WHERE id = ? AND (purge_after IS NULL OR purge_after <= ?)
        AND deleted_at IS ? AND expires_at IS ? AND storage_key = ? AND pool_id IS ?
      RETURNING purge_attempts
    `).bind(until, file.id, now, isoToMs(file.deletedAt), isoToMs(file.expiresAt), file.storageKey, file.poolId).first();
    return row?.purge_attempts || 0;
  }

  async deferFilePurge(id, attempt, retryAt) {
    await this.db.prepare('UPDATE files SET purge_after = ? WHERE id = ? AND purge_attempts = ? AND purge_after IS NOT NULL')
      .bind(retryAt, id, attempt).run();
  }

  async restoreTrashedFile(file, name, folderId) {
    const row = await this.db.prepare(`
      UPDATE files SET deleted_at = NULL, name = ?, folder_id = ?
      WHERE id = ? AND deleted_at = ? AND purge_after IS NULL RETURNING *
    `).bind(name, folderId, file.id, isoToMs(file.deletedAt)).first();
    return this._rowToFile(row);
  }

  async getFilesByIds(ids, { includeTrashed = false } = {}) {
    const uniq = [...new Set((ids || []).filter((x) => typeof x === 'string' && x))];
    if (!uniq.length) return [];
    const out = [];
    const BATCH = BATCH_SIZE_IDS;
    for (let i = 0; i < uniq.length; i += BATCH) {
      const slice = uniq.slice(i, i + BATCH);
      const ph = slice.map(() => '?').join(', ');
      const sql = includeTrashed
        ? `SELECT * FROM files WHERE id IN (${ph})`
        : `SELECT * FROM files WHERE deleted_at IS NULL AND id IN (${ph})`;
      const { results } = await this.db.prepare(sql).bind(...slice).all();
      for (const r of (results || [])) out.push(this._rowToFile(r));
    }
    return out;
  }

  async listFilesInFolders(folderIds) {
    const list = Array.isArray(folderIds) ? folderIds : [];
    const hasRoot = list.some((x) => x === null || x === '' || x === undefined);
    const nonNull = [...new Set(list.filter((x) => typeof x === 'string' && x))];
    const out = [];
    if (hasRoot) {
      const { results } = await this.db.prepare(
        'SELECT * FROM files WHERE deleted_at IS NULL AND folder_id IS NULL',
      ).all();
      for (const r of (results || [])) out.push(this._rowToFile(r));
    }
    const BATCH = BATCH_SIZE_IDS;
    for (let i = 0; i < nonNull.length; i += BATCH) {
      const slice = nonNull.slice(i, i + BATCH);
      const ph = slice.map(() => '?').join(', ');
      const { results } = await this.db.prepare(
        `SELECT * FROM files WHERE deleted_at IS NULL AND folder_id IN (${ph})`,
      ).bind(...slice).all();
      for (const r of (results || [])) out.push(this._rowToFile(r));
    }
    return out;
  }

  async getDashboardStats(now = Date.now()) {
    const CST_OFFSET_MS = 8 * 3600 * 1000;
    const cstNow = new Date(now + CST_OFFSET_MS);
    const todayCstStartUtc = Date.UTC(cstNow.getUTCFullYear(), cstNow.getUTCMonth(), cstNow.getUTCDate()) - CST_OFFSET_MS;
    const sevenDaysStartMs = todayCstStartUtc - 6 * 24 * 3600 * 1000;

    // Single GROUP BY kind scan feeds both byKind and overview totals (SQLite/D1 compatible).
    const stmts = [
      this.db.prepare(
        'SELECT kind, COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes, COALESCE(SUM(downloads), 0) AS downloads FROM files WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) GROUP BY kind ORDER BY bytes DESC',
      ).bind(now),
      this.db.prepare(
        'SELECT COUNT(*) AS count, COALESCE(SUM(size), 0) AS total_bytes FROM files WHERE deleted_at IS NOT NULL',
      ),
      this.db.prepare('SELECT COUNT(*) AS count FROM folders'),
      this.db.prepare(
        'SELECT COUNT(*) AS count FROM shares WHERE (expires_at IS NULL OR expires_at > ?) AND (max_downloads = 0 OR used_downloads < max_downloads)',
      ).bind(now),
      this.db.prepare(
        'SELECT id, name, kind, size, downloads, folder_id, visibility, uploaded_at FROM files WHERE deleted_at IS NULL AND (expires_at IS NULL OR expires_at > ?) AND downloads > 0 ORDER BY downloads DESC, uploaded_at DESC LIMIT 10',
      ).bind(now),
      this.db.prepare(
        "SELECT strftime('%Y-%m-%d', (uploaded_at + 28800000) / 1000, 'unixepoch') AS day, COUNT(*) AS count, COALESCE(SUM(size), 0) AS bytes FROM files WHERE deleted_at IS NULL AND uploaded_at >= ? GROUP BY day ORDER BY day ASC",
      ).bind(sevenDaysStartMs),
    ];
    let kindRows, trashRow, folderRow, shareRow, topRows, trendRows;
    if (typeof this.db.batch === 'function') {
      const b = await this.db.batch(stmts);
      kindRows = b[0] || { results: [] };
      trashRow = (b[1] && b[1].results && b[1].results[0]) || null;
      folderRow = (b[2] && b[2].results && b[2].results[0]) || null;
      shareRow = (b[3] && b[3].results && b[3].results[0]) || null;
      topRows = b[4] || { results: [] };
      trendRows = b[5] || { results: [] };
    } else {
      [kindRows, trashRow, folderRow, shareRow, topRows, trendRows] = await Promise.all([
        stmts[0].all(), stmts[1].first(), stmts[2].first(), stmts[3].first(),
        stmts[4].all(), stmts[5].all(),
      ]);
    }

    const rawKinds = (kindRows && kindRows.results) ? kindRows.results : [];
    let totalFiles = 0;
    let totalBytes = 0;
    let totalDownloads = 0;
    for (const r of rawKinds) {
      totalFiles += Number(r.count || 0);
      totalBytes += Number(r.bytes || 0);
      totalDownloads += Number(r.downloads || 0);
    }
    const overviewRow = { total_downloads: totalDownloads };
    const byKind = rawKinds.map((r) => {
      const bytes = Number(r.bytes || 0);
      const count = Number(r.count || 0);
      return {
        kind: r.kind || 'file',
        count,
        bytes,
        pctBytes: totalBytes > 0 ? Number(((bytes / totalBytes) * 100).toFixed(1)) : 0,
        pctCount: totalFiles > 0 ? Number(((count / totalFiles) * 100).toFixed(1)) : 0,
      };
    });

    const topDownloads = (topRows && topRows.results ? topRows.results : []).map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind || 'file',
      size: Number(r.size || 0),
      downloads: Number(r.downloads || 0),
      folderId: (typeof r.folder_id === 'string' && r.folder_id) ? r.folder_id : null,
      visibility: r.visibility === 'private' ? 'private' : 'public',
      uploadedAt: msToIso(r.uploaded_at),
    }));

    const trendMap = new Map();
    for (const r of (trendRows && trendRows.results ? trendRows.results : [])) {
      if (r && r.day) trendMap.set(r.day, { count: Number(r.count || 0), bytes: Number(r.bytes || 0) });
    }
    const uploadTrend7d = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(sevenDaysStartMs + i * 24 * 3600 * 1000 + CST_OFFSET_MS);
      const day = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
      const hit = trendMap.get(day) || { count: 0, bytes: 0 };
      uploadTrend7d.push({ day, count: hit.count, bytes: hit.bytes });
    }

    return {
      overview: {
        totalFiles,
        totalBytes,
        totalDownloads: Number((overviewRow && overviewRow.total_downloads) || 0),
        trashFiles: Number((trashRow && trashRow.count) || 0),
        trashBytes: Number((trashRow && trashRow.total_bytes) || 0),
        totalFolders: Number((folderRow && folderRow.count) || 0),
        activeShares: Number((shareRow && shareRow.count) || 0),
      },
      byKind,
      topDownloads,
      uploadTrend7d,
    };
  }

  async listAllFiles({ authed, includeTrashed = false } = {}) {
    const sql = includeTrashed
      ? 'SELECT * FROM files WHERE (? OR visibility = ?)'
      : 'SELECT * FROM files WHERE deleted_at IS NULL AND (? OR visibility = ?)';
    const { results } = await this.db.prepare(sql).bind(authed ? 1 : 0, 'public').all();
    return (results || []).map((r) => this._rowToFile(r));
  }

  async listTrashedFiles() {
    const { results } = await this.db.prepare(
      'SELECT * FROM files WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC',
    ).all();
    return (results || []).map((r) => this._rowToFile(r));
  }

  async searchFiles(q, { authed, folderIds = null, folderId, kind, minBytes, poolId } = {}) {
    const needle = String(q || '').toLowerCase();
    if (!needle) return [];
    const now = Date.now();
    const esc = needle.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
    const clauses = [];
    const args = [];
    if (folderId !== undefined) {
      clauses.push('folder_id IS ?');
      args.push(folderId);
    }
    if (kind) {
      clauses.push('kind = ?');
      args.push(kind);
    }
    if (minBytes) {
      clauses.push('size >= ?');
      args.push(minBytes);
    }
    if (poolId) {
      const pool = this._poolWhereClause(poolId);
      clauses.push(pool.sql);
      args.push(...pool.binds);
    }
    const filters = clauses.length ? ' AND ' + clauses.join(' AND ') : '';
    if (Array.isArray(folderIds)) {
      const uniq = [...new Set(folderIds.filter((x) => typeof x === 'string' && x))];
      if (!uniq.length) return [];
      const out = [];
      for (let i = 0; i < uniq.length; i += BATCH_SIZE_IDS) {
        const slice = uniq.slice(i, i + BATCH_SIZE_IDS);
        const ph = slice.map(() => '?').join(', ');
        const { results } = await this.db.prepare(
          `SELECT * FROM files WHERE deleted_at IS NULL AND folder_id IN (${ph}) AND (lower(name) LIKE ? ESCAPE '\\' OR lower(note) LIKE ? ESCAPE '\\') AND (expires_at IS NULL OR expires_at > ?) AND (? OR visibility = ?)${filters} ORDER BY pinned DESC, uploaded_at DESC, id`,
        ).bind(...slice, `%${esc}%`, `%${esc}%`, now, authed ? 1 : 0, 'public', ...args).all();
        for (const r of (results || [])) out.push(this._rowToFile(r));
      }
      out.sort((a, b) => (Number(!!b.pinned) - Number(!!a.pinned)) || (new Date(b.uploadedAt || 0).getTime() - new Date(a.uploadedAt || 0).getTime()));
      return out;
    }
    const { results } = await this.db.prepare(
      `SELECT * FROM files WHERE deleted_at IS NULL AND (lower(name) LIKE ? ESCAPE '\\' OR lower(note) LIKE ? ESCAPE '\\') AND (expires_at IS NULL OR expires_at > ?) AND (? OR visibility = ?)${filters} ORDER BY pinned DESC, uploaded_at DESC, id`,
    ).bind(`%${esc}%`, `%${esc}%`, now, authed ? 1 : 0, 'public', ...args).all();
    return (results || []).map((r) => this._rowToFile(r));
  }

  async createFile(file, { dropToken, uploadId } = {}) {
    const item = this._rowToFile({
      id: file.id, name: file.name, size: file.size, ext: file.ext || '',
      kind: file.kind || 'file', storage: file.storage, storage_key: file.storageKey,
      folder_id: file.folderId, visibility: file.visibility,
      expires_at: isoToMs(file.expiresAt), downloads: file.downloads || 0,
      uploaded_at: isoToMs(file.uploadedAt),
      upload_ip: file.uploadIp || null,
      upload_geo: file.uploadGeo || null,
      width: parseDim(file.width),
      height: parseDim(file.height),
      pool_id: (typeof file.poolId === 'string' && file.poolId) ? file.poolId : null,
      deleted_at: isoToMs(file.deletedAt),
      pinned: file.pinned ? 1 : 0,
      note: typeof file.note === 'string' ? file.note.slice(0, 200) : '',
      owner_id: (typeof file.ownerId === 'string' && file.ownerId) ? file.ownerId : null,
    });
    const checks = [];
    const checkParams = [];
    const now = Date.now();
    if (dropToken) {
      checks.push('EXISTS (SELECT 1 FROM drop_links WHERE token = ? AND (expires_at IS NULL OR expires_at > ?) AND (max_files = 0 OR used_files < max_files) AND max_file_size >= ?)');
      checkParams.push(dropToken, now, item.size);
    }
    if (uploadId) {
      checks.push('EXISTS (SELECT 1 FROM chunk_uploads WHERE upload_id = ? AND file_id = ? AND completed_at IS NULL AND touched_at >= 0)');
      checkParams.push(uploadId, item.id);
    }
    const values = '?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?';
    const source = checks.length
      ? `SELECT ${values} WHERE ${checks.join(' AND ')} ON CONFLICT(id) DO NOTHING`
      : `VALUES (${values})`;
    const insert = this.db.prepare(
      `INSERT INTO files (id, name, size, ext, kind, storage, storage_key, folder_id, visibility, expires_at, downloads, uploaded_at, upload_ip, upload_geo, width, height, pool_id, deleted_at, pinned, note, owner_id) ${source}`,
    ).bind(
      item.id, item.name, item.size, item.ext, item.kind, item.storage, item.storageKey,
      item.folderId, item.visibility, isoToMs(item.expiresAt), item.downloads, isoToMs(item.uploadedAt),
      item.uploadIp, item.uploadGeo, item.width, item.height, item.poolId, isoToMs(item.deletedAt), item.pinned ? 1 : 0, item.note || '', item.ownerId,
      ...checkParams,
    );
    if (!checks.length) {
      await insert.run();
      return item;
    }

    // D1 batch is transactional. changes() observes the immediately preceding INSERT.
    const statements = [insert];
    if (dropToken) {
      statements.push(this.db.prepare(
        'UPDATE drop_links SET used_files = used_files + 1 WHERE token = ? AND changes() = 1 RETURNING used_files',
      ).bind(dropToken));
    }
    if (uploadId) {
      statements.push(this.db.prepare(
        'UPDATE chunk_uploads SET completed_at = ?, touched_at = ? WHERE upload_id = ? AND file_id = ? AND changes() = 1',
      ).bind(now, now, uploadId, item.id));
    }
    const [inserted, dropUpdate] = await this.db.batch(statements);
    if (!inserted.meta.changes) return null;
    return { file: item, usedFiles: dropToken ? dropUpdate.results[0].used_files : undefined };
  }

  async updateFile(id, patch) {
    if (!patch || typeof patch !== 'object') return this.getFile(id);
    const sets = [];
    const binds = [];
    const push = (col, val) => { sets.push(`${col} = ?`); binds.push(val); };
    if (patch.name !== undefined) push('name', patch.name);
    if (patch.size !== undefined) push('size', patch.size);
    if (patch.ext !== undefined) push('ext', patch.ext || '');
    if (patch.kind !== undefined) push('kind', patch.kind || 'file');
    if (patch.storage !== undefined) push('storage', patch.storage === 'r2' ? 'r2' : 'local');
    if (patch.storageKey !== undefined) push('storage_key', patch.storageKey);
    if (patch.folderId !== undefined) push('folder_id', (typeof patch.folderId === 'string' && patch.folderId) ? patch.folderId : null);
    if (patch.visibility !== undefined) push('visibility', patch.visibility === 'private' ? 'private' : 'public');
    if (patch.expiresAt !== undefined) push('expires_at', isoToMs(patch.expiresAt));
    if (patch.downloads !== undefined) push('downloads', Number(patch.downloads) || 0);
    if (patch.uploadedAt !== undefined) push('uploaded_at', isoToMs(patch.uploadedAt));
    if (patch.uploadIp !== undefined) push('upload_ip', (typeof patch.uploadIp === 'string' && patch.uploadIp) ? patch.uploadIp : null);
    if (patch.uploadGeo !== undefined) push('upload_geo', (typeof patch.uploadGeo === 'string' && patch.uploadGeo) ? patch.uploadGeo : null);
    if (patch.width !== undefined) push('width', parseDim(patch.width));
    if (patch.height !== undefined) push('height', parseDim(patch.height));
    if (patch.poolId !== undefined) push('pool_id', (typeof patch.poolId === 'string' && patch.poolId) ? patch.poolId : null);
    if (patch.deletedAt !== undefined) push('deleted_at', isoToMs(patch.deletedAt));
    if (patch.pinned !== undefined) push('pinned', patch.pinned ? 1 : 0);
    if (patch.contentRevision !== undefined) push('content_revision', patch.contentRevision);
    if (patch.note !== undefined) push('note', typeof patch.note === 'string' ? patch.note.slice(0, 200) : '');
    if (patch.ownerId !== undefined) push('owner_id', (typeof patch.ownerId === 'string' && patch.ownerId) ? patch.ownerId : null);
    if (!sets.length) return this.getFile(id);
    binds.push(id);
    const out = await this.db.prepare(`UPDATE files SET ${sets.join(', ')} WHERE id = ? AND purge_after IS NULL`).bind(...binds).run();
    if (out && out.meta && out.meta.changes === 0) return null;
    return this.getFile(id);
  }

  async batchUpdateFiles(ids, patch) {
    const uniq = [...new Set((ids || []).filter((x) => typeof x === 'string' && x))];
    if (!uniq.length) return { updatedIds: [], notFoundIds: [] };
    const sets = [];
    const vals = [];
    if (Object.prototype.hasOwnProperty.call(patch, 'folderId')) {
      sets.push('folder_id = ?');
      vals.push((typeof patch.folderId === 'string' && patch.folderId) ? patch.folderId : null);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'visibility')) {
      sets.push('visibility = ?');
      vals.push(patch.visibility === 'private' ? 'private' : 'public');
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'expiresAt')) {
      sets.push('expires_at = ?');
      vals.push(isoToMs(patch.expiresAt));
    }
    if (!sets.length) return { updatedIds: [], notFoundIds: uniq };
    const CHUNK = 80;
    const found = new Set();
    const updateStmts = [];
    for (let i = 0; i < uniq.length; i += CHUNK) {
      const part = uniq.slice(i, i + CHUNK);
      const ph = part.map(() => '?').join(',');
      const { results } = await this.db
        .prepare(`SELECT id FROM files WHERE id IN (${ph}) AND deleted_at IS NULL AND purge_after IS NULL`)
        .bind(...part)
        .all();
      const activeIds = (results || []).map((r) => r.id);
      for (const id of activeIds) found.add(id);
      if (activeIds.length) {
        const upPh = activeIds.map(() => '?').join(',');
        updateStmts.push(
          this.db
            .prepare(`UPDATE files SET ${sets.join(', ')} WHERE id IN (${upPh}) AND deleted_at IS NULL AND purge_after IS NULL`)
            .bind(...vals, ...activeIds),
        );
      }
    }
    if (updateStmts.length) {
      if (typeof this.db.batch === 'function') await this.db.batch(updateStmts);
      else for (const st of updateStmts) await st.run();
    }
    const updatedIds = uniq.filter((id) => found.has(id));
    const notFoundIds = uniq.filter((id) => !found.has(id));
    return { updatedIds, notFoundIds };
  }

  async batchTrashFiles(ids, deletedAt) {
    const uniq = [...new Set((ids || []).filter((x) => typeof x === 'string' && x))];
    if (!uniq.length) return { trashedIds: [], alreadyTrashedIds: [], notFoundIds: [] };
    const delMs = isoToMs(deletedAt) || Date.now();
    const CHUNK = 80;
    const trashedIds = [];
    const alreadyTrashedIds = [];
    const found = new Set();
    const stmts = [];
    for (let i = 0; i < uniq.length; i += CHUNK) {
      const part = uniq.slice(i, i + CHUNK);
      const ph = part.map(() => '?').join(',');
      const { results } = await this.db
        .prepare(`SELECT id, deleted_at FROM files WHERE id IN (${ph})`)
        .bind(...part)
        .all();
      const toTrash = [];
      for (const r of (results || [])) {
        found.add(r.id);
        if (r.deleted_at) alreadyTrashedIds.push(r.id);
        else {
          toTrash.push(r.id);
          trashedIds.push(r.id);
        }
      }
      if (toTrash.length) {
        const tPh = toTrash.map(() => '?').join(',');
        stmts.push(
          this.db.prepare(`UPDATE files SET deleted_at = ? WHERE id IN (${tPh}) AND deleted_at IS NULL`).bind(delMs, ...toTrash),
          this.db.prepare(`DELETE FROM shares WHERE file_id IN (${tPh})`).bind(...toTrash),
        );
      }
    }
    if (stmts.length) {
      if (typeof this.db.batch === 'function') await this.db.batch(stmts);
      else for (const st of stmts) await st.run();
    }
    const notFoundIds = uniq.filter((id) => !found.has(id));
    return { trashedIds, alreadyTrashedIds, notFoundIds };
  }

  async deleteFile(id) {
    const out = await this.db.prepare('DELETE FROM files WHERE id = ?').bind(id).run();
    return (out.meta && out.meta.changes > 0) || false;
  }

  async deleteFileAndShares(id, attempt) {
    const [deleted] = await this.db.batch([
      this.db.prepare('DELETE FROM files WHERE id = ? AND purge_attempts = ? AND purge_after IS NOT NULL').bind(id, attempt),
      this.db.prepare('DELETE FROM shares WHERE file_id = ? AND changes() = 1').bind(id),
    ]);
    return deleted.meta.changes > 0;
  }

  async incrementDownloads(id) {
    const out = await this.db.prepare('UPDATE files SET downloads = downloads + 1 WHERE id = ?').bind(id).run();
    return (out && out.meta && out.meta.changes > 0) || false;
  }

  // ---- folders ----
  async listFolders() {
    const { results } = await this.db.prepare('SELECT * FROM folders').all();
    return (results || []).map((r) => this._rowToFolder(r));
  }

  async getFolder(id) {
    const r = await this.db.prepare('SELECT * FROM folders WHERE id = ?').bind(id).first();
    return this._rowToFolder(r);
  }

  async createFolder(folder) {
    const item = this._rowToFolder({
      id: folder.id, name: folder.name, parent_id: folder.parentId,
      created_at: isoToMs(folder.createdAt),
    });
    await this.db.prepare(
      'INSERT INTO folders (id, name, parent_id, created_at) VALUES (?, ?, ?, ?)',
    ).bind(item.id, item.name, item.parentId, isoToMs(item.createdAt)).run();
    return item;
  }

  async updateFolder(id, patch) {
    const cur = await this.getFolder(id);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    await this.db.prepare(
      'UPDATE folders SET name = ?, parent_id = ? WHERE id = ?',
    ).bind(next.name, next.parentId || null, id).run();
    return next;
  }

  async deleteFolder(id) {
    const cur = await this.getFolder(id);
    if (!cur) return false;
    const hasFiles = await this.db.prepare('SELECT 1 FROM files WHERE folder_id = ? AND deleted_at IS NULL LIMIT 1').bind(id).first();
    if (hasFiles) return false;
    const hasSubs = await this.db.prepare('SELECT 1 FROM folders WHERE parent_id = ? LIMIT 1').bind(id).first();
    if (hasSubs) return false;
    const out = await this.db.prepare('DELETE FROM folders WHERE id = ?').bind(id).run();
    return (out.meta && out.meta.changes > 0) || false;
  }

  async getFolderSubtreeIds(rootFolderId) {
    if (!rootFolderId) return [];
    const { results } = await this.db.prepare(
      'WITH RECURSIVE subtree(id, depth) AS (SELECT id, 0 FROM folders WHERE id = ? UNION ALL SELECT f.id, s.depth + 1 FROM folders f JOIN subtree s ON f.parent_id = s.id WHERE s.depth < 16) SELECT id FROM subtree',
    ).bind(rootFolderId).all();
    return (results || []).map((r) => r.id).filter(Boolean);
  }

  // ---- shares ----
  async listShares() {
    const { results } = await this.db.prepare('SELECT * FROM shares').all();
    return (results || []).map((r) => this._rowToShare(r));
  }
  async getShareByToken(token) {
    const r = await this.db.prepare('SELECT * FROM shares WHERE token = ?').bind(token).first();
    return this._rowToShare(r);
  }
  async getShareByFileId(fileId) {
    const r = await this.db.prepare('SELECT * FROM shares WHERE file_id = ?').bind(fileId).first();
    return this._rowToShare(r);
  }
  async getShareByFolderId(folderId) {
    const r = await this.db.prepare('SELECT * FROM shares WHERE folder_id = ?').bind(folderId).first();
    return this._rowToShare(r);
  }
  async getShareByPickupCode(code) {
    const c = (typeof code === 'string' && code) ? code.trim().toUpperCase() : '';
    if (!c) return null;
    const r = await this.db.prepare('SELECT * FROM shares WHERE pickup_code = ?').bind(c).first();
    return this._rowToShare(r);
  }
  async createShare(share) {
    const item = this._rowToShare({
      token: share.token, file_id: share.fileId || null, folder_id: share.folderId || null,
      code: share.code || '', burn: share.burn ? 1 : 0,
      max_downloads: typeof share.maxDownloads === 'number' ? share.maxDownloads : 0,
      used_downloads: typeof share.usedDownloads === 'number' ? share.usedDownloads : 0,
      pickup_code: (typeof share.pickupCode === 'string' && share.pickupCode) ? share.pickupCode : null,
      expires_at: isoToMs(share.expiresAt),
      created_at: isoToMs(share.createdAt),
    });
    await this.db.prepare(
      'INSERT INTO shares (token, file_id, folder_id, code, burn, max_downloads, used_downloads, pickup_code, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(
      item.token, item.fileId, item.folderId, item.code, item.burn ? 1 : 0,
      item.maxDownloads, item.usedDownloads, item.pickupCode, isoToMs(item.expiresAt), isoToMs(item.createdAt),
    ).run();
    return item;
  }
  async updateShare(token, patch) {
    if (!patch || typeof patch !== 'object') return this.getShareByToken(token);
    const sets = [];
    const binds = [];
    const push = (col, val) => { sets.push(`${col} = ?`); binds.push(val); };
    if (patch.code !== undefined) push('code', patch.code ? patch.code : '');
    if (patch.burn !== undefined) push('burn', patch.burn ? 1 : 0);
    if (patch.maxDownloads !== undefined) push('max_downloads', Math.max(0, Math.floor(Number(patch.maxDownloads)) || 0));
    if (patch.usedDownloads !== undefined) push('used_downloads', Math.max(0, Math.floor(Number(patch.usedDownloads)) || 0));
    if (patch.pickupCode !== undefined) push('pickup_code', (typeof patch.pickupCode === 'string' && patch.pickupCode) ? patch.pickupCode : null);
    if (patch.expiresAt !== undefined) push('expires_at', patch.expiresAt ? isoToMs(patch.expiresAt) : null);
    if (!sets.length) return this.getShareByToken(token);
    binds.push(token);
    const out = await this.db.prepare(`UPDATE shares SET ${sets.join(', ')} WHERE token = ?`).bind(...binds).run();
    if (out && out.meta && out.meta.changes === 0) return null;
    return this.getShareByToken(token);
  }
  async incrementShareDownloads(token) {
    const out = await this.db.prepare(
      'UPDATE shares SET used_downloads = used_downloads + 1 WHERE token = ? AND (max_downloads = 0 OR used_downloads < max_downloads)',
    ).bind(token).run();
    return (out.meta && typeof out.meta.changes === 'number') ? out.meta.changes : 0;
  }
  async deleteShare(token) {
    const out = await this.db.prepare('DELETE FROM shares WHERE token = ?').bind(token).run();
    return (out.meta && out.meta.changes > 0) || false;
  }
  async deleteExpiredShares(now = Date.now()) {
    const out = await this.db.prepare('DELETE FROM shares WHERE expires_at IS NOT NULL AND expires_at <= ?').bind(now).run();
    return (out.meta && typeof out.meta.changes === 'number') ? out.meta.changes : 0;
  }

  // ---- API tokens (v3.1 + v3.9.1 encrypted reveal) ----
  _rowToApiToken(r) {
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      prefix: r.prefix,
      scope: r.scope || 'upload',
      hasReveal: typeof r.token_enc === 'string' && r.token_enc.length > 0,
      lastUsedAt: (typeof r.last_used_at === 'number') ? r.last_used_at : null,
      createdAt: r.created_at,
    };
  }
  async createApiToken(t) {
    const tokenEnc = typeof t.tokenEnc === 'string' ? t.tokenEnc : '';
    const item = {
      id: t.id, name: t.name, prefix: t.prefix, scope: t.scope || 'upload',
      hasReveal: tokenEnc.length > 0,
      lastUsedAt: null, createdAt: t.createdAt,
    };
    await this.db.prepare(
      'INSERT INTO api_tokens (id, name, token_hash, token_enc, prefix, scope, last_used_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(item.id, item.name, t.tokenHash, tokenEnc, item.prefix, item.scope, null, item.createdAt).run();
    return item;
  }
  async getApiTokenById(id) {
    if (!id) return null;
    const r = await this.db.prepare('SELECT * FROM api_tokens WHERE id = ?').bind(id).first();
    if (!r) return null;
    return {
      ...this._rowToApiToken(r),
      tokenEnc: typeof r.token_enc === 'string' ? r.token_enc : '',
    };
  }
  async getApiTokenByHash(tokenHash) {
    const r = await this.db.prepare('SELECT * FROM api_tokens WHERE token_hash = ?').bind(tokenHash).first();
    return this._rowToApiToken(r);
  }
  async listApiTokens() {
    const { results } = await this.db.prepare('SELECT * FROM api_tokens ORDER BY created_at DESC').all();
    return (results || []).map((r) => this._rowToApiToken(r));
  }
  async deleteApiToken(id) {
    const out = await this.db.prepare('DELETE FROM api_tokens WHERE id = ?').bind(id).run();
    return (out.meta && out.meta.changes > 0) || false;
  }
  async touchApiToken(id) {
    await this.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').bind(Date.now(), id).run();
  }

  // ---- sessions ----
  async getSession(token) {
    const r = await this.db.prepare('SELECT * FROM sessions WHERE token = ? AND expires_at > ?')
      .bind(token, Date.now()).first();
    if (!r) return null;
    const userId = (typeof r.user_id === 'string' && r.user_id) ? r.user_id : null;
    return { token, username: userId ? '' : 'admin', userId, expiresAt: r.expires_at };
  }
  async createSession(token, expiresAt, userId = null) {
    await this.db.prepare(
      'INSERT OR REPLACE INTO sessions (token, expires_at, user_id) VALUES (?, ?, ?)',
    ).bind(token, expiresAt, userId || null).run();
  }
  async deleteSession(token) {
    await this.db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
  }
  async deleteUserSessions(userId) {
    if (!userId) return 0;
    const out = await this.db.prepare('DELETE FROM sessions WHERE user_id = ?').bind(userId).run();
    return (out && out.meta && typeof out.meta.changes === 'number') ? out.meta.changes : 0;
  }
  async deleteExpiredUserSessions(now = Date.now()) {
    const out = await this.db.prepare(
      'DELETE FROM sessions WHERE user_id IS NOT NULL AND (user_id IN (SELECT id FROM users WHERE enabled = 0 OR (expires_at IS NOT NULL AND expires_at <= ?)) OR user_id NOT IN (SELECT id FROM users))',
    ).bind(now).run();
    return (out && out.meta && typeof out.meta.changes === 'number') ? out.meta.changes : 0;
  }
  async deleteExpiredSessions(now) {
    await this.db.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now).run();
    await this.db.prepare('DELETE FROM login_attempts WHERE at < ?').bind(now - FAIL_WINDOW_MS).run();
  }

  // ---- announcement ----
  async getAnnouncement() {
    const r = await this.db.prepare('SELECT text FROM announcement WHERE id = 1').first();
    return (r && typeof r.text === 'string') ? r.text : '';
  }
  async setAnnouncement(text) {
    await this.db.prepare(
      'INSERT OR REPLACE INTO announcement (id, text) VALUES (1, ?)',
    ).bind(text).run();
  }

  // ---- settings (v3.1.6) ----
  async getSetting(key) {
    try {
      const r = await this.db.prepare('SELECT value FROM settings WHERE key = ?').bind(String(key)).first();
      return (r && typeof r.value === 'string') ? r.value : null;
    } catch {
      return null;
    }
  }
  async setSetting(key, value) {
    await this.db.prepare(
      'INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)',
    ).bind(String(key), String(value ?? ''), Date.now()).run();
  }

  async listCredentialsForMigration(prefix, limit) {
    const query = `
      WITH credentials AS (
        SELECT 'pool' AS kind, id, secret_key_enc AS value FROM storage_pools
        UNION ALL
        SELECT 'token', id, token_enc FROM api_tokens
        UNION ALL
        SELECT 'github', key, value FROM settings WHERE key = 'github_token_enc'
        UNION ALL
        SELECT 'telegram', key, CASE WHEN json_valid(value) THEN json_extract(value, '$.botTokenEnc') END
          FROM settings WHERE key = 'tg_notify'
        UNION ALL
        SELECT 'media', key, CASE WHEN json_valid(value) THEN json_extract(value, '$.apiKeyEnc') END
          FROM settings WHERE key = 'media_parser'
      )
      SELECT kind, id, value FROM credentials
      WHERE typeof(value) = 'text' AND value != '' AND substr(value, 1, ?) != ?
      ORDER BY kind, id LIMIT ?`;
    const { results } = await this.db.prepare(query).bind(prefix.length, prefix, limit).all();
    return results || [];
  }

  async migrateCredential({ kind, id, value }, encrypted) {
    const updates = {
      pool: 'UPDATE storage_pools SET secret_key_enc = ? WHERE id = ? AND secret_key_enc = ?',
      token: 'UPDATE api_tokens SET token_enc = ? WHERE id = ? AND token_enc = ?',
      github: 'UPDATE settings SET value = ? WHERE key = ? AND value = ?',
      telegram: "UPDATE settings SET value = json_set(value, '$.botTokenEnc', ?) WHERE key = ? AND json_extract(value, '$.botTokenEnc') = ?",
      media: "UPDATE settings SET value = json_set(value, '$.apiKeyEnc', ?) WHERE key = ? AND json_extract(value, '$.apiKeyEnc') = ?",
    };
    const result = await this.db.prepare(updates[kind]).bind(encrypted, id, value).run();
    return result.meta.changes > 0;
  }

  // ---- storage pools (v3.2) ----
  _rowToPool(r) {
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      type: r.type || 's3',
      endpoint: r.endpoint,
      bucket: r.bucket,
      region: r.region || 'auto',
      accessKeyId: r.access_key_id,
      secretKeyEnc: r.secret_key_enc,
      publicDomain: r.public_domain || '',
      transferMode: r.transfer_mode === 'proxy' ? 'proxy' : 'presign',
      quotaBytes: typeof r.quota_bytes === 'number' && r.quota_bytes > 0 ? r.quota_bytes : 10737418240,
      enabled: r.enabled !== 0,
      isDefault: r.is_default === 1,
      sortOrder: typeof r.sort_order === 'number' ? r.sort_order : 0,
      createdAt: r.created_at,
    };
  }
  async listStoragePools() {
    try {
      const { results } = await this.db.prepare(
        'SELECT * FROM storage_pools ORDER BY sort_order ASC, created_at ASC',
      ).all();
      return (results || []).map((r) => this._rowToPool(r));
    } catch {
      return [];
    }
  }
  async getStoragePool(id) {
    if (!id) return null;
    try {
      const r = await this.db.prepare('SELECT * FROM storage_pools WHERE id = ?').bind(String(id)).first();
      return this._rowToPool(r);
    } catch {
      return null;
    }
  }
  async createStoragePool(p) {
    const item = {
      id: p.id,
      name: p.name,
      type: p.type || 's3',
      endpoint: p.endpoint,
      bucket: p.bucket,
      region: p.region || 'auto',
      accessKeyId: p.accessKeyId,
      secretKeyEnc: p.secretKeyEnc,
      publicDomain: p.publicDomain || '',
      transferMode: p.transferMode === 'proxy' ? 'proxy' : 'presign',
      quotaBytes: Number(p.quotaBytes) > 0 ? Math.floor(Number(p.quotaBytes)) : 10737418240,
      enabled: p.enabled !== false,
      isDefault: !!p.isDefault,
      sortOrder: Number.isFinite(Number(p.sortOrder)) ? Math.floor(Number(p.sortOrder)) : 0,
      createdAt: p.createdAt || Date.now(),
    };
    if (item.isDefault) {
      await this.db.prepare('UPDATE storage_pools SET is_default = 0').run();
    }
    await this.db.prepare(
      'INSERT INTO storage_pools (id, name, type, endpoint, bucket, region, access_key_id, secret_key_enc, public_domain, transfer_mode, quota_bytes, enabled, is_default, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(
      item.id, item.name, item.type, item.endpoint, item.bucket, item.region,
      item.accessKeyId, item.secretKeyEnc, item.publicDomain, item.transferMode,
      item.quotaBytes, item.enabled ? 1 : 0, item.isDefault ? 1 : 0, item.sortOrder, item.createdAt,
    ).run();
    return item;
  }
  async updateStoragePool(id, patch) {
    const cur = await this.getStoragePool(id);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    next.transferMode = next.transferMode === 'proxy' ? 'proxy' : 'presign';
    next.quotaBytes = Number(next.quotaBytes) > 0 ? Math.floor(Number(next.quotaBytes)) : 10737418240;
    next.enabled = next.enabled !== false;
    next.isDefault = !!next.isDefault;
    next.sortOrder = Number.isFinite(Number(next.sortOrder)) ? Math.floor(Number(next.sortOrder)) : 0;
    if (patch.isDefault === true) {
      await this.db.prepare('UPDATE storage_pools SET is_default = 0 WHERE id != ?').bind(id).run();
    }
    await this.db.prepare(
      'UPDATE storage_pools SET name = ?, type = ?, endpoint = ?, bucket = ?, region = ?, access_key_id = ?, secret_key_enc = ?, public_domain = ?, transfer_mode = ?, quota_bytes = ?, enabled = ?, is_default = ?, sort_order = ? WHERE id = ?',
    ).bind(
      next.name, next.type || 's3', next.endpoint, next.bucket, next.region || 'auto',
      next.accessKeyId, next.secretKeyEnc, next.publicDomain || '', next.transferMode,
      next.quotaBytes, next.enabled ? 1 : 0, next.isDefault ? 1 : 0, next.sortOrder, id,
    ).run();
    return next;
  }
  async deleteStoragePool(id) {
    const out = await this.db.prepare("DELETE FROM storage_pools WHERE id = ? AND NOT EXISTS (SELECT 1 FROM files WHERE pool_id = ?) AND NOT EXISTS (SELECT 1 FROM chunk_uploads WHERE pool_id = ? AND (completed_at IS NULL OR transfer_kind = 'single'))").bind(String(id)).run();
    return (out.meta && out.meta.changes > 0) || false;
  }

  // ---- drop links / file collection boxes (v3.3.1) ----
  _rowToDropLink(r) {
    if (!r) return null;
    return {
      token: r.token,
      folderId: (typeof r.folder_id === 'string' && r.folder_id) ? r.folder_id : null,
      title: r.title || '文件收集',
      passwordHash: typeof r.password_hash === 'string' ? r.password_hash : '',
      maxFiles: typeof r.max_files === 'number' ? r.max_files : 0,
      usedFiles: typeof r.used_files === 'number' ? r.used_files : 0,
      maxFileSize: typeof r.max_file_size === 'number' && r.max_file_size > 0 ? r.max_file_size : 104857600,
      visibility: r.visibility === 'public' ? 'public' : 'private',
      expiresAt: msToIso(r.expires_at),
      createdAt: msToIso(r.created_at),
    };
  }
  async listDropLinks() {
    try {
      const { results } = await this.db.prepare(
        'SELECT * FROM drop_links ORDER BY created_at DESC',
      ).all();
      return (results || []).map((r) => this._rowToDropLink(r));
    } catch {
      return [];
    }
  }
  async getDropLink(token) {
    if (!token) return null;
    try {
      const r = await this.db.prepare('SELECT * FROM drop_links WHERE token = ?').bind(String(token)).first();
      return this._rowToDropLink(r);
    } catch {
      return null;
    }
  }
  async createDropLink(d) {
    const item = this._rowToDropLink({
      token: d.token,
      folder_id: d.folderId || null,
      title: d.title || '文件收集',
      password_hash: d.passwordHash || '',
      max_files: typeof d.maxFiles === 'number' && d.maxFiles >= 0 ? Math.floor(d.maxFiles) : 0,
      used_files: typeof d.usedFiles === 'number' && d.usedFiles >= 0 ? Math.floor(d.usedFiles) : 0,
      max_file_size: typeof d.maxFileSize === 'number' && d.maxFileSize > 0 ? Math.floor(d.maxFileSize) : 104857600,
      visibility: d.visibility === 'public' ? 'public' : 'private',
      expires_at: isoToMs(d.expiresAt),
      created_at: isoToMs(d.createdAt) || Date.now(),
    });
    await this.db.prepare(
      'INSERT INTO drop_links (token, folder_id, title, password_hash, max_files, used_files, max_file_size, visibility, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(
      item.token, item.folderId, item.title, item.passwordHash,
      item.maxFiles, item.usedFiles, item.maxFileSize, item.visibility,
      isoToMs(item.expiresAt), isoToMs(item.createdAt),
    ).run();
    return item;
  }
  async deleteDropLink(token) {
    const out = await this.db.prepare('DELETE FROM drop_links WHERE token = ?').bind(String(token)).run();
    return (out.meta && out.meta.changes > 0) || false;
  }
  async deleteExpiredDropLinks(now = Date.now()) {
    const out = await this.db.prepare('DELETE FROM drop_links WHERE expires_at IS NOT NULL AND expires_at <= ?').bind(now).run();
    return (out.meta && typeof out.meta.changes === 'number') ? out.meta.changes : 0;
  }
  // ---- login brute-force ----
  async recordFailure(ip, at) {
    await this.db.prepare('INSERT INTO login_attempts (ip, at) VALUES (?, ?)').bind(ip, at || Date.now()).run();
  }
  async clearFailures(ip) {
    await this.db.prepare('DELETE FROM login_attempts WHERE ip = ?').bind(ip).run();
  }
  async countFailuresSince(ip, since) {
    const r = await this.db.prepare(
      'SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND at >= ?',
    ).bind(ip, since).first();
    return (r && r.n) || 0;
  }
  async isBlocked(ip) {
    const n = await this.countFailuresSince(ip, Date.now() - FAIL_WINDOW_MS);
    return n >= FAIL_LIMIT;
  }

  // ---- chunk uploads ----
  async getChunkUpload(uploadId) {
    const r = await this.db.prepare('SELECT * FROM chunk_uploads WHERE upload_id = ?').bind(uploadId).first();
    return this._rowToChunk(r);
  }

  async createChunkUpload(u) {
    const storage = 'r2';
    const item = this._rowToChunk({
      upload_id: u.uploadId, r2_upload_id: u.r2UploadId || null,
      storage_key: u.storageKey || null, name: u.name, size: u.size, total: u.total,
      received: JSON.stringify(u.received || []), storage,
      folder_id: u.folderId || null, visibility: u.visibility || 'public',
      expires_hours: u.expiresHours || 0, created_at: u.createdAt || Date.now(),
      owner_id: u.ownerId || null,
      file_id: u.fileId || null,
      transfer_kind: u.transferKind || 'proxy',
      pool_id: (typeof u.poolId === 'string' && u.poolId) ? u.poolId : null,
    });
    const row = await this.db.prepare(
      'INSERT INTO chunk_uploads (upload_id, r2_upload_id, storage_key, name, size, total, received, storage, folder_id, visibility, expires_hours, created_at, pool_id, owner_id, file_id, transfer_kind) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(upload_id) DO NOTHING RETURNING *',
    ).bind(
      item.uploadId, item.r2UploadId, item.storageKey, item.name, item.size, item.total,
      JSON.stringify(item.received), item.storage, item.folderId, item.visibility,
      item.expiresHours, item.createdAt, item.poolId, item.ownerId, item.fileId, item.transferKind,
    ).first();
    return row ? this._rowToChunk(row) : this.getChunkUpload(item.uploadId);
  }

  async touchChunkUpload(uploadId) {
    const row = await this.db.prepare(
      'UPDATE chunk_uploads SET file_id = COALESCE(file_id, ?), touched_at = ? WHERE upload_id = ? AND COALESCE(touched_at, 0) >= 0 RETURNING *',
    ).bind(newId(), Date.now(), uploadId).first();
    return this._rowToChunk(row);
  }

  async cancelChunkUpload(uploadId) {
    const result = await this.db.prepare(
      'UPDATE chunk_uploads SET touched_at = ? WHERE upload_id = ? AND completed_at IS NULL AND COALESCE(touched_at, 0) >= 0',
    ).bind(-(Date.now() - 5 * 60 * 1000 - 1), uploadId).run();
    return result.meta.changes > 0;
  }

  async poolHasStoredOrPendingFiles(poolId) {
    const row = await this.db.prepare(
      "SELECT 1 AS busy WHERE EXISTS (SELECT 1 FROM files WHERE pool_id = ?) OR EXISTS (SELECT 1 FROM chunk_uploads WHERE pool_id = ? AND (completed_at IS NULL OR transfer_kind = 'single'))",
    ).bind(poolId, poolId).first();
    return !!row;
  }

  async claimStaleChunkUpload(uploadId, cutoff, retryBefore) {
    const row = await this.db.prepare(
      'UPDATE chunk_uploads SET touched_at = ? WHERE upload_id = ? AND (COALESCE(touched_at, created_at) BETWEEN 0 AND ? OR touched_at BETWEEN ? AND -1) RETURNING *',
    ).bind(-Date.now(), uploadId, cutoff, -retryBefore).first();
    return this._rowToChunk(row);
  }

  async deleteChunkUpload(uploadId) {
    await this.db.prepare('DELETE FROM chunk_uploads WHERE upload_id = ? AND touched_at < 0').bind(uploadId).run();
  }

  async listStaleChunkUploads(before, retryBefore) {
    if (!Number.isFinite(before) || before < MIN_MS_TIMESTAMP || before > Date.now() + 86400000) {
      throw new Error(`listStaleChunkUploads: invalid ms timestamp (${before})`);
    }
    const { results } = await this.db.prepare(
      'SELECT upload_id FROM chunk_uploads WHERE (COALESCE(touched_at, created_at) BETWEEN 0 AND ? OR touched_at BETWEEN ? AND -1) ORDER BY ABS(COALESCE(touched_at, created_at)) LIMIT 10',
    ).bind(before, -retryBefore).all();
    return (results || []).map((row) => row.upload_id);
  }

  async prepareChunkObject(uploadId, drv) {
    let meta = await this.touchChunkUpload(uploadId);
    if (!meta || meta.completedAt) return meta;
    if (!meta.r2UploadId) {
      const key = keyOf(meta.fileId, meta.name);
      const contentType = MIME[extOf(meta.name)] || 'application/octet-stream';
      const multipartId = await drv.createMultipartUpload(key, contentType);
      const row = await this.db.prepare(
        'UPDATE chunk_uploads SET r2_upload_id = ?, storage_key = ? WHERE upload_id = ? AND r2_upload_id IS NULL AND touched_at >= 0 RETURNING *',
      ).bind(multipartId, key, uploadId).first();
      if (!row) await drv.abortMultipartUpload(multipartId, key);
      meta = row ? this._rowToChunk(row) : await this.getChunkUpload(uploadId);
      if (!meta || meta.touchedAt < 0) return null;
      if (meta.completedAt) return meta;
    }
    return meta;
  }

  async writeChunkPart(uploadId, index, buf, storageOverride) {
    const drv = storageOverride || this.r2;
    const meta = await this.prepareChunkObject(uploadId, drv);
    if (!meta || meta.completedAt) return meta;
    const { etag } = await drv.uploadPart(meta.r2UploadId, meta.storageKey, index + 1, buf);
    return this.recordChunkPart(uploadId, index, etag);
  }

  async recordChunkPart(uploadId, index, etag) {
    // Keep parts written by other requests. Older rows can contain bare numeric indices.
    const row = await this.db.prepare(
      `UPDATE chunk_uploads
        SET received = json_insert(
          (SELECT json_group_array(json(value)) FROM json_each(chunk_uploads.received)
           WHERE CASE WHEN type = 'integer' THEN value ELSE json_extract(value, '$.partNumber') END != ?),
          '$[#]', json(?)
        ), touched_at = ?
        WHERE upload_id = ? AND completed_at IS NULL AND touched_at >= 0 RETURNING *`,
    ).bind(index, JSON.stringify({ partNumber: index, etag }), Date.now(), uploadId).first();
    return this._rowToChunk(row);
  }

  async assembleChunks(meta, drv) {
    // Completing twice can fail at the object store if the first call already succeeded.
    const existing = await drv.head(meta.storageKey);
    if (existing) return existing.size;
    const parts = meta.received.map((part) => ({ partNumber: part.partNumber + 1, etag: part.etag }));
    try {
      await drv.completeMultipartUpload(meta.r2UploadId, meta.storageKey, parts);
    } catch (error) {
      const completed = await drv.head(meta.storageKey);
      if (completed) return completed.size;
      throw error;
    }
    const completed = await drv.head(meta.storageKey);
    if (!completed) throw new Error('assembled object missing after complete');
    return completed.size;
  }

  // ---- audit logs (v3.6.0) ----
  async addAuditLog(entry) {
    await this.db.prepare(
      'INSERT INTO audit_logs (id, action, target, detail, ip, geo, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).bind(
      entry.id, entry.action, entry.target || '', entry.detail || '',
      entry.ip || '', entry.geo || '', entry.createdAt || Date.now(),
    ).run();
    return entry;
  }
  async listAuditLogs({ limit = 100, action = '' } = {}) {
    const lim = Math.min(200, Math.max(1, Math.floor(Number(limit) || 100)));
    const { results } = action
      ? await this.db.prepare('SELECT * FROM audit_logs WHERE action = ? ORDER BY created_at DESC LIMIT ?').bind(action, lim).all()
      : await this.db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?').bind(lim).all();
    return (results || []).map((r) => ({
      id: r.id,
      action: r.action,
      target: r.target || '',
      detail: r.detail || '',
      ip: r.ip || '',
      geo: r.geo || '',
      createdAt: msToIso(r.created_at),
    }));
  }
  async deleteOldAuditLogs(cutoffMs) {
    const out = await this.db.prepare('DELETE FROM audit_logs WHERE created_at < ?').bind(cutoffMs).run();
    return (out.meta && typeof out.meta.changes === 'number') ? out.meta.changes : 0;
  }

  // ---- GitHub Release watches (v3.7.0) ----
  _rowToGithubWatch(r) {
    if (!r) return null;
    let lastFileIds = [];
    try {
      const parsed = JSON.parse(r.last_file_ids || '[]');
      if (Array.isArray(parsed)) lastFileIds = parsed.filter((x) => typeof x === 'string' && x);
    } catch { lastFileIds = []; }
    let pendingAssets = {};
    try { pendingAssets = JSON.parse(r.pending_assets || '{}') || {}; } catch {}
    return {
      id: r.id,
      repo: r.repo,
      assetPattern: r.asset_pattern || '*',
      folderId: (typeof r.folder_id === 'string' && r.folder_id) ? r.folder_id : null,
      poolId: (typeof r.pool_id === 'string' && r.pool_id) ? r.pool_id : null,
      visibility: r.visibility === 'private' ? 'private' : 'public',
      replaceOld: r.replace_old === 1,
      enabled: r.enabled !== 0,
      lastTag: r.last_tag || '',
      pendingAssets,
      lastFileIds,
      lastCheckedAt: msToIso(r.last_checked_at),
      lastError: r.last_error || '',
      createdAt: msToIso(r.created_at),
    };
  }
  async listGithubWatches() {
    const { results } = await this.db.prepare('SELECT * FROM github_watches ORDER BY created_at DESC').all();
    return (results || []).map((r) => this._rowToGithubWatch(r));
  }
  async getGithubWatch(id) {
    const r = await this.db.prepare('SELECT * FROM github_watches WHERE id = ?').bind(id).first();
    return this._rowToGithubWatch(r);
  }
  async createGithubWatch(w) {
    const now = typeof w.createdAt === 'number' ? w.createdAt : Date.now();
    await this.db.prepare(
      'INSERT INTO github_watches (id, repo, asset_pattern, folder_id, pool_id, visibility, replace_old, enabled, last_tag, last_file_ids, last_checked_at, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(
      w.id,
      w.repo,
      w.assetPattern || '*',
      w.folderId || null,
      w.poolId || null,
      w.visibility === 'private' ? 'private' : 'public',
      w.replaceOld ? 1 : 0,
      w.enabled !== false ? 1 : 0,
      w.lastTag || '',
      JSON.stringify(Array.isArray(w.lastFileIds) ? w.lastFileIds : []),
      null,
      '',
      now,
    ).run();
    return this.getGithubWatch(w.id);
  }
  async claimGithubWatch(id, now, until) {
    const row = await this.db.prepare(
      'UPDATE github_watches SET checking_until = ? WHERE id = ? AND (checking_until IS NULL OR checking_until <= ?) RETURNING *',
    ).bind(until, id, now).first();
    return this._rowToGithubWatch(row);
  }

  async releaseGithubWatch(id, until) {
    await this.db.prepare('UPDATE github_watches SET checking_until = NULL WHERE id = ? AND checking_until = ?')
      .bind(id, until).run();
  }

  async updateGithubWatch(id, patch) {
    if (!patch || typeof patch !== 'object') return this.getGithubWatch(id);
    const sets = [];
    const binds = [];
    const push = (col, val) => { sets.push(`${col} = ?`); binds.push(val); };
    if (patch.repo !== undefined) push('repo', patch.repo);
    if (patch.assetPattern !== undefined) push('asset_pattern', patch.assetPattern || '*');
    if (patch.folderId !== undefined) push('folder_id', patch.folderId || null);
    if (patch.poolId !== undefined) push('pool_id', patch.poolId || null);
    if (patch.visibility !== undefined) push('visibility', patch.visibility === 'private' ? 'private' : 'public');
    if (patch.replaceOld !== undefined) push('replace_old', patch.replaceOld ? 1 : 0);
    if (patch.enabled !== undefined) push('enabled', patch.enabled ? 1 : 0);
    if (patch.pendingAssets !== undefined) push('pending_assets', JSON.stringify(patch.pendingAssets));
    if (patch.lastTag !== undefined) push('last_tag', String(patch.lastTag || ''));
    if (patch.lastFileIds !== undefined) push('last_file_ids', JSON.stringify(Array.isArray(patch.lastFileIds) ? patch.lastFileIds : []));
    if (patch.lastCheckedAt !== undefined) push('last_checked_at', typeof patch.lastCheckedAt === 'number' ? patch.lastCheckedAt : isoToMs(patch.lastCheckedAt));
    if (patch.lastError !== undefined) push('last_error', String(patch.lastError || '').slice(0, 240));
    if (!sets.length) return this.getGithubWatch(id);
    binds.push(id);
    const out = await this.db.prepare(`UPDATE github_watches SET ${sets.join(', ')} WHERE id = ?`).bind(...binds).run();
    if (out && out.meta && out.meta.changes === 0) return null;
    return this.getGithubWatch(id);
  }
  async deleteGithubWatch(id) {
    const out = await this.db.prepare('DELETE FROM github_watches WHERE id = ?').bind(id).run();
    return (out && out.meta && out.meta.changes > 0) || false;
  }

  // ---- Sub-accounts & temporary test accounts (v3.8.0) ----
  _rowToUser(r) {
    if (!r) return null;
    return {
      id: r.id,
      username: r.username,
      displayName: typeof r.display_name === 'string' ? r.display_name : '',
      passwordHash: r.password_hash,
      role: r.role === 'guest' ? 'guest' : 'user',
      rootFolderId: r.root_folder_id,
      quotaBytes: typeof r.quota_bytes === 'number' && r.quota_bytes > 0 ? r.quota_bytes : 0,
      canUpload: r.can_upload === 1,
      canDelete: r.can_delete === 1,
      canShare: r.can_share === 1,
      enabled: r.enabled !== 0,
      expiresAt: typeof r.expires_at === 'number' ? r.expires_at : null,
      note: typeof r.note === 'string' ? r.note : '',
      createdAt: typeof r.created_at === 'number' ? r.created_at : 0,
      lastLoginAt: typeof r.last_login_at === 'number' ? r.last_login_at : null,
    };
  }
  async listUsers() {
    const { results } = await this.db.prepare('SELECT * FROM users ORDER BY created_at DESC').all();
    return (results || []).map((r) => this._rowToUser(r));
  }
  async getUser(id) {
    if (!id) return null;
    const r = await this.db.prepare('SELECT * FROM users WHERE id = ?').bind(id).first();
    return this._rowToUser(r);
  }
  async getUserByUsername(username) {
    if (!username) return null;
    const r = await this.db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE').bind(String(username).trim()).first();
    return this._rowToUser(r);
  }
  async createUser(u) {
    const now = typeof u.createdAt === 'number' ? u.createdAt : Date.now();
    await this.db.prepare(
      'INSERT INTO users (id, username, display_name, password_hash, role, root_folder_id, quota_bytes, can_upload, can_delete, can_share, enabled, expires_at, note, created_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).bind(
      u.id,
      u.username,
      u.displayName || '',
      u.passwordHash,
      u.role === 'guest' ? 'guest' : 'user',
      u.rootFolderId,
      Number(u.quotaBytes) > 0 ? Math.floor(Number(u.quotaBytes)) : 0,
      u.canUpload !== false ? 1 : 0,
      u.canDelete !== false ? 1 : 0,
      u.canShare !== false ? 1 : 0,
      u.enabled !== false ? 1 : 0,
      typeof u.expiresAt === 'number' && u.expiresAt > 0 ? Math.floor(u.expiresAt) : null,
      u.note || '',
      now,
      null,
    ).run();
    return this.getUser(u.id);
  }
  async updateUser(id, patch) {
    if (!patch || typeof patch !== 'object') return this.getUser(id);
    const sets = [];
    const binds = [];
    const push = (col, val) => { sets.push(`${col} = ?`); binds.push(val); };
    if (patch.displayName !== undefined) push('display_name', String(patch.displayName || '').slice(0, 64));
    if (patch.passwordHash !== undefined) push('password_hash', String(patch.passwordHash || ''));
    if (patch.role !== undefined) push('role', patch.role === 'guest' ? 'guest' : 'user');
    if (patch.rootFolderId !== undefined) push('root_folder_id', String(patch.rootFolderId || ''));
    if (patch.quotaBytes !== undefined) push('quota_bytes', Number(patch.quotaBytes) > 0 ? Math.floor(Number(patch.quotaBytes)) : 0);
    if (patch.canUpload !== undefined) push('can_upload', patch.canUpload ? 1 : 0);
    if (patch.canDelete !== undefined) push('can_delete', patch.canDelete ? 1 : 0);
    if (patch.canShare !== undefined) push('can_share', patch.canShare ? 1 : 0);
    if (patch.enabled !== undefined) push('enabled', patch.enabled ? 1 : 0);
    if (patch.expiresAt !== undefined) push('expires_at', (typeof patch.expiresAt === 'number' && patch.expiresAt > 0) ? Math.floor(patch.expiresAt) : null);
    if (patch.note !== undefined) push('note', String(patch.note || '').slice(0, 200));
    if (patch.lastLoginAt !== undefined) push('last_login_at', (typeof patch.lastLoginAt === 'number' && patch.lastLoginAt > 0) ? Math.floor(patch.lastLoginAt) : null);
    if (!sets.length) return this.getUser(id);
    binds.push(id);
    const out = await this.db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...binds).run();
    if (out && out.meta && out.meta.changes === 0) return null;
    return this.getUser(id);
  }
  async deleteUser(id) {
    const out = await this.db.prepare('DELETE FROM users WHERE id = ?').bind(id).run();
    return (out && out.meta && out.meta.changes > 0) || false;
  }
  async touchUserLogin(id, at = Date.now()) {
    await this.db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').bind(at, id).run();
  }
  async getUserUsageMap() {
    const { results } = await this.db.prepare(
      'SELECT owner_id, COALESCE(SUM(size), 0) AS used FROM files WHERE deleted_at IS NULL AND owner_id IS NOT NULL GROUP BY owner_id',
    ).all();
    const map = new Map();
    for (const r of (results || [])) {
      if (r && r.owner_id) map.set(r.owner_id, Number(r.used || 0));
    }
    return map;
  }
  async getUserUsedBytes(userId) {
    if (!userId) return 0;
    const r = await this.db.prepare(
      'SELECT COALESCE(SUM(size), 0) AS used FROM files WHERE deleted_at IS NULL AND owner_id = ?',
    ).bind(userId).first();
    return Number((r && r.used) || 0);
  }
  async trashFilesByOwner(userId, deletedAt = Date.now()) {
    if (!userId) return 0;
    const out = await this.db.prepare(
      'UPDATE files SET deleted_at = ? WHERE owner_id = ? AND deleted_at IS NULL',
    ).bind(deletedAt, userId).run();
    await this.db.prepare(
      'DELETE FROM shares WHERE file_id IN (SELECT id FROM files WHERE owner_id = ?)',
    ).bind(userId).run();
    return (out && out.meta && typeof out.meta.changes === 'number') ? out.meta.changes : 0;
  }
}
