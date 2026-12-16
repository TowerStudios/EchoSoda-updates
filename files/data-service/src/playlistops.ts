/**
 * 歌单口径层：**转移（移动/复制）+ 移出墓碑 + 重复导入认领 + 锚点自愈**。
 *
 * 三件事在这里收口，别的模块不要再各自拼一遍：
 *
 * 1) 转移 = 往目标歌单加一行（可选：从源歌单删掉那一行）。
 *    锚点（`source_lock`，键是 ti）跟歌单无关，转移只动 `playlist_tracks`，
 *    所以「移到别的歌单」永远不会让 bvid 锚点消失。反过来，如果这条 ti 是
 *    `bili_<bvid>` 但老库里没锁（从 EchoRadio 迁库进来的那批就是这样），
 *    转移时会顺手补锁（`ensureAnchor`），不会越搬越没锚点。
 *
 * 2) 从歌单移出一首 → 同时写一条墓碑（`playlist_removals`）。
 *    上游歌单（网易云 / QQ / B 站收藏夹 / 本地文件夹）日后重新导入时，
 *    墓碑里的歌**不加回来**；要恢复就走 restoreRemovals。
 *
 * 3) 上游歌单的身份记在 `playlist_origin(source, ext_id)`：重复导入认领同一张
 *    歌单、按「已在就跳过」追加，既不会新建重名歌单，也不会把已有部分重复一遍。
 *
 * 「同一首歌」的判定：归一化 曲名+艺人（`song_key`）。查重时优先认「带锚点」的那条
 * ——目标歌单里如果已经躺着一条同名的无锚点曲目，转移会把那一行换成带 bvid 的 ti，
 * 而不是判「已存在」把锚点丢掉。
 */
import type { Db } from './db.ts';
import { tx } from './db.ts';
import { addTrackToPlaylist, nowLocal, removeTrackAt } from './repo.ts';
import { readLockRow, setLock } from './locks.ts';
import { cleanMetaOf } from './clean.ts';
import { metaKeyOf } from './trackmerge.ts';

/** 归一化的「同一首歌」键：曲名 + 艺人，空白折叠、转小写 */
export function songKeyOf(title: string, artist: string): string {
  const norm = (v: string) => String(v ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  return `${norm(title)}\u0001${norm(artist)}`;
}

/** `tracks.id` 里带 bvid 的形如 `bili_BV1xx411c7mD` */
export function bvidOfTrackId(id: string | null | undefined): string | null {
  const m = /^bili_(BV[0-9A-Za-z]{10})$/.exec(String(id ?? '').trim());
  return m ? m[1] : null;
}

export interface TrackRow {
  ti: number;
  id: string;
  title: string;
  artist: string;
  local_path: string | null;
}

function readTrack(db: Db, ti: number): TrackRow | undefined {
  return db
    .prepare(`SELECT ti, id, title, artist, local_path FROM tracks WHERE ti = ?`)
    .get(ti) as TrackRow | undefined;
}

/** 曲目的「外部身份」：本地文件用路径，B 站用 bvid，其它为空（只能靠 song_key 认） */
export function extIdOfTrack(row: Pick<TrackRow, 'id' | 'local_path'> | null | undefined): string {
  if (!row) return '';
  if (row.local_path) return `path:${String(row.local_path).toLowerCase().replace(/\\/g, '/')}`;
  const bv = bvidOfTrackId(row.id);
  return bv ? `bili:${bv}` : '';
}

/* ───────────────────────────── 锚点自愈 ───────────────────────────── */

/**
 * 这条 ti 现在有没有锚点。
 * `source_lock` 里有行就以它为准 —— **locked=0 表示用户主动「搜索其他版本」过，那个意图要尊重**，
 * 不能因为 `tracks.id` 里还留着 `bili_<bvid>` 就当成还锁着。只有锁表里压根没行时，
 * 才按 `tracks.id` 里带 bvid 推断「它天生该锁在某个视频上」。
 */
export function anchorOf(db: Db, ti: number): { locked: boolean; bvid: string | null } {
  const row = readLockRow(db, ti);
  if (row) return { locked: Boolean(row.locked && row.bvid), bvid: row.bvid ?? null };
  const bv = bvidOfTrackId(readTrack(db, ti)?.id);
  return { locked: Boolean(bv), bvid: bv };
}

/**
 * 锚点自愈：`bili_<bvid>` 的曲目如果**锁表里没有记录**就补一条。
 * 锁表里有 locked=0 的行说明用户主动换源过 —— 保持不锁，绝不硬塞回来。
 * 返回：现在是否有锚点。
 */
export function ensureAnchor(db: Db, ti: number): boolean {
  try {
    const row = readTrack(db, ti);
    if (!row) return false;
    const existing = readLockRow(db, ti);
    if (existing) return Boolean(existing.locked && existing.bvid);
    const bv = bvidOfTrackId(row.id);
    if (!bv) return false;
    setLock(db, { ti, bvid: bv });
    return true;
  } catch {
    return false;
  }
}

/** 一次性校准：库里所有 `bili_<bvid>` 但锁表没记录的曲目补上锁 */
export function healAnchors(db: Db): { scanned: number; locked: number; skipped: number } {
  const rows = db.prepare(`SELECT ti FROM tracks WHERE id LIKE 'bili_BV%'`).all() as Array<{ ti: number }>;
  let locked = 0;
  let skipped = 0;
  for (const r of rows) {
    const had = readLockRow(db, r.ti);
    if (had) {
      // 已经有锁行：锁着的算「本来就有」，locked=0 的是用户主动换源过，尊重它
      skipped += 1;
      continue;
    }
    if (ensureAnchor(db, r.ti)) locked += 1;
  }
  return { scanned: rows.length, locked, skipped };
}

/* ──────────────────────── 查重用的两个索引 ──────────────────────── */

const UNKNOWN_ARTIST_RE = /^(?:未知艺人|未知歌手|未知作者|unknown(?:\s*artist)?|various\s*artists?|v\.?a\.?)$/i;

/** 音源优先级：本地文件（3）> 显式锁定/B站锚点（2）> 普通在线曲目（1） */
export function sourceRankOf(db: Db, ti: number): number {
  const row = db
    .prepare(`SELECT local_path FROM tracks WHERE ti = ?`)
    .get(ti) as { local_path?: string | null } | undefined;
  if (row?.local_path && String(row.local_path).trim()) return 3;
  if (anchorOf(db, ti).locked) return 2;
  return 1;
}

/**
 * 曲库里「归一化 key → ti」，同键多条时按音源优先级选取（本地文件 > 显式锁定 > 普通在线），
 * 确保重新导入/查重时本地文件永远不被无本地音源版本覆盖。
 */
export function libraryTiIndex(db: Db): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT t.ti AS ti, t.title AS title, t.artist AS artist, t.id AS id, t.local_path AS local_path,
              (SELECT 1 FROM source_lock sl WHERE sl.ti = t.ti AND sl.locked = 1) AS locked
       FROM tracks t`
    )
    .all() as Array<{
    ti: number;
    title: string;
    artist: string;
    id: string;
    local_path: string | null;
    locked: number | null;
  }>;
  const map = new Map<string, number>();
  const rankMap = new Map<number, number>();
  const rankOfRow = (r: { id: string; local_path: string | null; locked: number | null }) => {
    if (r.local_path && String(r.local_path).trim()) return 3;
    if (r.locked || bvidOfTrackId(r.id)) return 2;
    return 1;
  };
  for (const r of rows) {
    const key = songKeyOf(r.title, r.artist);
    const rank = rankOfRow(r);
    const cur = map.get(key);
    if (cur === undefined) {
      map.set(key, r.ti);
      rankMap.set(r.ti, rank);
      continue;
    }
    if (rank > (rankMap.get(cur) ?? 1)) {
      map.set(key, r.ti);
      rankMap.set(r.ti, rank);
    }
  }
  return map;
}

/** 某个歌单里「归一化 key → 那条 ti」 */
export function playlistKeyIndex(db: Db, playlistId: number): Map<string, number> {
  const rows = db
    .prepare(
      `SELECT t.ti AS ti, t.title AS title, t.artist AS artist
       FROM playlist_tracks pt JOIN tracks t ON t.ti = pt.ti
       WHERE pt.playlist_id = ? ORDER BY pt.position`
    )
    .all(playlistId) as Array<{ ti: number; title: string; artist: string }>;
  const map = new Map<string, number>();
  for (const r of rows) if (!map.has(songKeyOf(r.title, r.artist))) map.set(songKeyOf(r.title, r.artist), r.ti);
  return map;
}

/* ───────────────────── 上游身份（重复导入认领） ───────────────────── */

export interface Origin {
  playlistId: number;
  source: string;
  extId: string;
  title: string;
  lastImportAt: string;
}

export function getOrigin(db: Db, playlistId: number): Origin | null {
  const r = db
    .prepare(`SELECT playlist_id, source, ext_id, title, last_import_at FROM playlist_origin WHERE playlist_id = ?`)
    .get(playlistId) as { playlist_id: number; source: string; ext_id: string; title: string; last_import_at: string } | undefined;
  return r ? { playlistId: r.playlist_id, source: r.source, extId: r.ext_id, title: r.title, lastImportAt: r.last_import_at } : null;
}

export function findPlaylistByOrigin(db: Db, source: string, extId: string): number | null {
  const r = db
    .prepare(
      `SELECT o.playlist_id AS id FROM playlist_origin o JOIN playlists p ON p.id = o.playlist_id
       WHERE o.source = ? AND o.ext_id = ? LIMIT 1`
    )
    .get(source, extId) as { id: number } | undefined;
  return r ? r.id : null;
}

export function setOrigin(db: Db, playlistId: number, source: string, extId: string, title: string): void {
  // 同一上游歌单只能挂一张本地歌单：先把指向别处的旧记录摘掉
  db.prepare(`DELETE FROM playlist_origin WHERE source = ? AND ext_id = ? AND playlist_id <> ?`).run(source, extId, playlistId);
  db.prepare(
    `INSERT INTO playlist_origin (playlist_id, source, ext_id, title, last_import_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(playlist_id) DO UPDATE SET source = excluded.source, ext_id = excluded.ext_id,
       title = excluded.title, last_import_at = excluded.last_import_at`
  ).run(playlistId, source, extId, title, nowLocal());
}

export interface ClaimResult {
  playlistId: number;
  /** 这次新建了歌单 */
  created: boolean;
  /** 认领了库里已有、但还没有 origin 记录的老歌单（内容重合度认领） */
  adopted: boolean;
  title: string;
  /** 认领方式：origin = 上游身份精确命中；content = 内容重合；new = 新建 */
  how: 'origin' | 'content' | 'new';
}

/** 歌单里有多少行 */
function playlistSize(db: Db, playlistId: number): number {
  return Number(
    (db.prepare(`SELECT COUNT(*) AS n FROM playlist_tracks WHERE playlist_id = ?`).get(playlistId) as { n: number }).n ?? 0
  );
}

/**
 * 按内容重合度认领老歌单（升级前导入的那几张没有上游身份记录）：
 * 只挑**同 source、还没有 origin 记录**的歌单，重合比例 ≥ 60% 且重合数 ≥ min(3, 上游首数) 才算。
 * 这样「英.」这种改过名的老歌单也能被同一个上游歌单认领，不会重新建一张重名又部分重复的。
 */
function pickByOverlap(
  db: Db,
  opts: { source: string; probe?: (playlistId: number) => number; probeSize?: number }
): number | null {
  if (!opts.probe || !opts.probeSize) return null;
  const cands = db
    .prepare(
      `SELECT p.id AS id FROM playlists p LEFT JOIN playlist_origin o ON o.playlist_id = p.id
       WHERE p.source = ? AND o.playlist_id IS NULL ORDER BY p.id`
    )
    .all(opts.source) as Array<{ id: number }>;
  let best: { id: number; ratio: number; hit: number } | null = null;
  for (const c of cands) {
    const size = playlistSize(db, c.id);
    if (!size) continue;
    let hit = 0;
    try {
      hit = Number(opts.probe(c.id)) || 0;
    } catch {
      hit = 0;
    }
    if (!hit) continue;
    const denom = Math.max(1, Math.min(opts.probeSize, size));
    const ratio = hit / denom;
    const need = Math.min(3, opts.probeSize);
    if (ratio < 0.6 || hit < need) continue;
    if (!best || ratio > best.ratio || (ratio === best.ratio && hit > best.hit)) best = { id: c.id, ratio, hit };
  }
  return best ? best.id : null;
}

/**
 * 认领 / 新建导入歌单（重复导入不再新建重名歌单）：
 *   1) (source, ext_id) 命中 → 并进这张
 *   2) 传了 probe 时，按**内容重合度**认领改过名 / 升级前导入的老歌单
 *   3) 都没有 → 新建一张
 *
 * 刻意**不按歌单名认领**：B 站的「默认收藏夹」、文件夹的 Music/Disc1、网易云的同名歌单人人都有，
 * 按名字认会把别人的内容并进来。名字只在「新建」时用。
 * 调用方负责事务；这里只发单条语句。
 */
export function claimImportedPlaylist(
  db: Db,
  opts: {
    source: string;
    extId: string;
    title: string;
    description?: string;
    sortIndex?: number;
    owner?: string;
    /** 上游这次要导的曲目数 / 文件数（算重合比例用） */
    probeSize?: number;
    /** 数一下「这个已有歌单命中了几首上游曲目」 */
    probe?: (playlistId: number) => number;
  }
): ClaimResult {
  const hit = findPlaylistByOrigin(db, opts.source, opts.extId);
  if (hit != null) {
    const row = db.prepare(`SELECT title FROM playlists WHERE id = ?`).get(hit) as { title: string } | undefined;
    if (row) return { playlistId: hit, created: false, adopted: false, title: row.title, how: 'origin' };
  }
  const byContent = pickByOverlap(db, { source: opts.source, probe: opts.probe, probeSize: opts.probeSize });
  if (byContent != null) {
    const row = db.prepare(`SELECT title FROM playlists WHERE id = ?`).get(byContent) as { title: string } | undefined;
    setOrigin(db, byContent, opts.source, opts.extId, row?.title ?? opts.title);
    return { playlistId: byContent, created: false, adopted: true, title: row?.title ?? opts.title, how: 'content' };
  }
  const maxSort = Number(
    (db.prepare(`SELECT COALESCE(MAX(sort_index), 0) AS n FROM playlists`).get() as { n: number }).n ?? 0
  );
  const info = db
    .prepare(
      `INSERT INTO playlists (title, source, description, tags_json, plays, owner, sort_index, updated_at)
       VALUES (?, ?, ?, '[]', 0, ?, ?, ?)`
    )
    .run(opts.title, opts.source, opts.description ?? '', opts.owner ?? 'Mark', opts.sortIndex ?? maxSort + 1, nowLocal());
  const pid = Number(info.lastInsertRowid);
  setOrigin(db, pid, opts.source, opts.extId, opts.title);
  return { playlistId: pid, created: true, adopted: false, title: opts.title, how: 'new' };
}

/* ─────────────────────── 移出墓碑（removals） ─────────────────────── */

/**
 * 老库补登记上游身份：从歌单描述 / `meta.fav_import:*` 里已有的线索反推，
 * 让「升级前就存在的那几张导入歌单」也能被下一次导入认领，不会因为认不出而多建一张重名歌单。
 * 只填空缺（没有 origin 行的才动），可反复跑。
 */
export function backfillOrigins(db: Db): { filled: number; skipped: number } {
  const rows = db
    .prepare(
      `SELECT p.id AS id, p.title AS title, p.source AS source, p.description AS description
       FROM playlists p LEFT JOIN playlist_origin o ON o.playlist_id = p.id
       WHERE o.playlist_id IS NULL AND p.source IN ('netease','qq','folder','bilibili_fav','youtube')`
    )
    .all() as Array<{ id: number; title: string; source: string; description: string }>;
  let filled = 0;
  let skipped = 0;
  for (const r of rows) {
    let extId = '';
    if (r.source === 'bilibili_fav') {
      const m = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(`fav_import:${r.id}`) as { value: string } | undefined;
      try {
        const mediaId = m ? JSON.parse(m.value)?.mediaId : '';
        if (mediaId) extId = `bili:${mediaId}`;
      } catch {
        /* meta 坏了就走描述兜底 */
      }
    }
    if (!extId && r.description) {
      const d = String(r.description);
      const shared = /歌单\s*([0-9]+)\s*[（(]/.exec(d);
      if (shared) extId = `${r.source}:${shared[1]}`;
      else {
        const folder = /本地文件夹\s*[·]\s*(.+)/.exec(d);
        if (folder) extId = `path:${folder[1].trim().toLowerCase().replace(/\\/g, '/').replace(/\/+$/, '')}`;
      }
    }
    if (!extId) {
      skipped += 1;
      continue;
    }
    setOrigin(db, r.id, r.source, extId, r.title);
    filled += 1;
  }
  return { filled, skipped };
}

export interface Removal {
  key: string;
  extId: string;
  ti: number | null;
  title: string;
  artist: string;
  removedAt: string;
}

export function recordRemoval(
  db: Db,
  playlistId: number,
  info: { ti?: number | null; title: string; artist: string; extId?: string }
): void {
  const key = songKeyOf(info.title, info.artist);
  db.prepare(
    `INSERT INTO playlist_removals (playlist_id, song_key, ext_id, ti, title, artist, removed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(playlist_id, song_key) DO UPDATE SET ext_id = excluded.ext_id, ti = excluded.ti,
       title = excluded.title, artist = excluded.artist, removed_at = excluded.removed_at`
  ).run(playlistId, key, info.extId ?? '', info.ti ?? null, info.title, info.artist, nowLocal());
}

export function listRemovals(db: Db, playlistId: number): Removal[] {
  return (
    db
      .prepare(
        `SELECT song_key, ext_id, ti, title, artist, removed_at FROM playlist_removals
         WHERE playlist_id = ? ORDER BY removed_at DESC`
      )
      .all(playlistId) as Array<{ song_key: string; ext_id: string; ti: number | null; title: string; artist: string; removed_at: string }>
  ).map((r) => ({ key: r.song_key, extId: r.ext_id, ti: r.ti, title: r.title, artist: r.artist, removedAt: r.removed_at }));
}

export function removalCount(db: Db, playlistId: number): number {
  return Number(
    (db.prepare(`SELECT COUNT(*) AS n FROM playlist_removals WHERE playlist_id = ?`).get(playlistId) as { n: number }).n ?? 0
  );
}

/** 这条曲目是不是「用户从这个歌单里移出过」的（先按外部身份，再按 song_key） */
export function isRemoved(
  db: Db,
  playlistId: number,
  arg: { title: string; artist: string; extId?: string }
): boolean {
  const key = songKeyOf(arg.title, arg.artist);
  const r = db
    .prepare(`SELECT 1 AS x FROM playlist_removals WHERE playlist_id = ? AND (song_key = ? OR (ext_id <> '' AND ext_id = ?)) LIMIT 1`)
    .get(playlistId, key, arg.extId ?? '') as { x: number } | undefined;
  return Boolean(r);
}

export function dropRemoval(db: Db, playlistId: number, key: string): void {
  db.prepare(`DELETE FROM playlist_removals WHERE playlist_id = ? AND song_key = ?`).run(playlistId, key);
}

/** 删掉某个位置的曲目，并记一条墓碑（任何歌单都记；本地歌单的墓碑不影响任何导入） */
export function removeTrackTracked(db: Db, playlistId: number, position: number): TrackRow | null {
  const row = db
    .prepare(
      `SELECT t.ti AS ti, t.id AS id, t.title AS title, t.artist AS artist, t.local_path AS local_path
       FROM playlist_tracks pt JOIN tracks t ON t.ti = pt.ti
       WHERE pt.playlist_id = ? AND pt.position = ?`
    )
    .get(playlistId, position) as TrackRow | undefined;
  removeTrackAt(db, playlistId, position);
  if (row) {
    recordRemoval(db, playlistId, { ti: row.ti, title: row.title, artist: row.artist, extId: extIdOfTrack(row) });
  }
  return row ?? null;
}

/**
 * 恢复墓碑：把用户移出过的曲目按「曲库还在 + 歌单里没有」加回去，成功后清墓碑。
 * 曲库里已经找不到的（文件被删、视频下架后重导入失败）保留墓碑并如实报出来。
 */
export function restoreRemovals(db: Db, playlistId: number): { restored: number; missing: string[] } {
  const rows = listRemovals(db, playlistId);
  const byKey = libraryTiIndex(db);
  const hasTi = db.prepare(`SELECT 1 AS x FROM playlist_tracks WHERE playlist_id = ? AND ti = ? LIMIT 1`);
  let restored = 0;
  const missing: string[] = [];
  tx(db, () => {
    for (const r of rows) {
      let ti: number | undefined;
      if (r.ti != null && (db.prepare(`SELECT 1 AS x FROM tracks WHERE ti = ?`).get(r.ti) as { x: number } | undefined)) {
        ti = r.ti;
      }
      if (ti === undefined && r.extId) {
        const q = r.extId.startsWith('path:')
          ? db.prepare(`SELECT ti FROM tracks WHERE lower(local_path) = ? LIMIT 1`).get(r.extId.slice(5)) as { ti: number } | undefined
          : r.extId.startsWith('bili:')
            ? (db.prepare(`SELECT ti FROM tracks WHERE id = ? LIMIT 1`).get(`bili_${r.extId.slice(5)}`) as { ti: number } | undefined)
            : undefined;
        if (q) ti = q.ti;
      }
      if (ti === undefined) ti = byKey.get(songKeyOf(r.title, r.artist));
      if (ti === undefined) {
        missing.push(r.title || r.key);
        continue;
      }
      if (!hasTi.get(playlistId, ti)) addTrackToPlaylist(db, playlistId, ti);
      ensureAnchor(db, ti);
      dropRemoval(db, playlistId, r.key);
      restored += 1;
    }
  });
  return { restored, missing };
}

/* ───────────────────────────── 转移 ───────────────────────────── */

/** 目标歌单里代表「同一首歌」的那一行（同 ti → 归一化 key → 洁净曲名+已知主艺人双命中；多条时取音源优先级最高者） */
function findEquivalent(db: Db, playlistId: number, ti: number, key: string): { position: number; ti: number } | null {
  const exact = db
    .prepare(`SELECT position, ti FROM playlist_tracks WHERE playlist_id = ? AND ti = ? ORDER BY position LIMIT 1`)
    .get(playlistId, ti) as { position: number; ti: number } | undefined;
  if (exact) return exact;
  const target = db
    .prepare(`SELECT title, artist, duration, is_instrumental FROM tracks WHERE ti = ?`)
    .get(ti) as { title: string; artist: string; duration: number; is_instrumental: number } | undefined;
  const wantMetaKey = target ? metaKeyOf(target.title, target.artist) : '';
  const wantCleanArtist = target ? cleanMetaOf(target.title, target.artist).cleanArtist : '';
  const canMetaMatch = Boolean(wantMetaKey) && Boolean(wantCleanArtist) && !UNKNOWN_ARTIST_RE.test(wantCleanArtist);

  const rows = db
    .prepare(
      `SELECT pt.position AS position, pt.ti AS ti, t.title AS title, t.artist AS artist,
              t.duration AS duration, t.is_instrumental AS is_instrumental
       FROM playlist_tracks pt JOIN tracks t ON t.ti = pt.ti WHERE pt.playlist_id = ? ORDER BY pt.position`
    )
    .all(playlistId) as Array<{
    position: number;
    ti: number;
    title: string;
    artist: string;
    duration: number;
    is_instrumental: number;
  }>;

  const matches: Array<{ position: number; ti: number }> = [];
  for (const r of rows) {
    if (songKeyOf(r.title, r.artist) === key) {
      matches.push({ position: r.position, ti: r.ti });
      continue;
    }
    if (!canMetaMatch || !target) continue;
    if (Boolean(r.is_instrumental) !== Boolean(target.is_instrumental)) continue;
    const rowCleanArtist = cleanMetaOf(r.title, r.artist).cleanArtist;
    if (!rowCleanArtist || UNKNOWN_ARTIST_RE.test(rowCleanArtist)) continue;
    if (metaKeyOf(r.title, r.artist) !== wantMetaKey) continue;
    if (r.duration && target.duration && Math.abs(r.duration - target.duration) > 45) continue;
    matches.push({ position: r.position, ti: r.ti });
  }
  if (!matches.length) return null;
  if (matches.length === 1) return matches[0];
  let best = matches[0];
  let bestRank = sourceRankOf(db, best.ti);
  for (let i = 1; i < matches.length; i++) {
    const rank = sourceRankOf(db, matches[i].ti);
    if (rank > bestRank) {
      best = matches[i];
      bestRank = rank;
    }
  }
  return best;
}

export interface BindPlaylistResult {
  position: number;
  ti: number;
  inserted: boolean;
  deduped: boolean;
  upgraded: boolean;
}

/**
 * 同歌单单音源绑定（所有歌单加歌/导入路径的唯一收口）：
 *   · 歌单里无同一首歌 → 正常加入；
 *   · 已有同一首歌 → 比较音源优先级（本地 3 > 锁定 2 > 在线 1），高优先级原地替换低优先级，
 *     否则保留现有单音源、不重复插行。
 */
export function bindSingleSourceInPlaylist(db: Db, playlistId: number, ti: number): BindPlaylistResult {
  const row = readTrack(db, ti);
  if (!row) throw new Error(`没有 ti=${ti} 的曲目`);
  return tx(db, () => {
    const eq = findEquivalent(db, playlistId, ti, songKeyOf(row.title, row.artist));
    if (!eq) {
      const position = addTrackToPlaylist(db, playlistId, ti);
      return { position, ti, inserted: true, deduped: false, upgraded: false };
    }
    if (eq.ti === ti) {
      return { position: eq.position, ti, inserted: false, deduped: true, upgraded: false };
    }
    if (sourceRankOf(db, ti) > sourceRankOf(db, eq.ti)) {
      db.prepare(`UPDATE playlist_tracks SET ti = ? WHERE playlist_id = ? AND position = ?`).run(ti, playlistId, eq.position);
      db.prepare(`UPDATE playlists SET updated_at = datetime('now','localtime') WHERE id = ?`).run(playlistId);
      return { position: eq.position, ti, inserted: false, deduped: false, upgraded: true };
    }
    return { position: eq.position, ti: eq.ti, inserted: false, deduped: true, upgraded: false };
  });
}

export interface TransferResult {
  ok: true;
  ti: number;
  target: number;
  /** 目标歌单新增了一行 */
  inserted: boolean;
  /** 目标里已经有这首（或已有更好的锚点版本），没重复加 */
  deduped: boolean;
  /** 目标里原来是同名的无锚点曲目，已把那一行换成带锚点的 ti */
  upgraded: boolean;
  /** 从源歌单删掉的行数（copy 模式恒为 0） */
  removed: number;
  sourcePosition: number | null;
  anchor: { locked: boolean; bvid: string | null };
}

/**
 * 转移一首：加进目标歌单（可选从源歌单移出）。
 * - 去重按「完全同 ti → 归一化 key」，并优先保住锚点（无锚点版本会被带锚点的替换）；
 * - `move: true` 时才从源歌单删行，删的同时记墓碑（上游重导入不会加回来）；
 * - 全程只动 `playlist_tracks` / `playlist_removals`，`source_lock` 只增不减。
 */
export function transferTrack(
  db: Db,
  input: { targetId: number; ti: number; fromPlaylistId?: number | null; fromPosition?: number | null; move?: boolean }
): TransferResult {
  const targetId = input.targetId;
  const ti = input.ti;
  const row = readTrack(db, ti);
  if (!row) throw new Error(`没有 ti=${ti} 的曲目`);
  if (db.prepare(`SELECT 1 AS x FROM playlists WHERE id = ?`).get(targetId) === undefined) {
    throw new Error(`没有 id=${targetId} 的歌单`);
  }
  const move = input.move === true;
  const from = input.fromPlaylistId ?? null;

  return tx(db, () => {
    ensureAnchor(db, ti);

    let inserted = false;
    let deduped = false;
    let upgraded = false;
    const eq = findEquivalent(db, targetId, ti, songKeyOf(row.title, row.artist));
    if (!eq) {
      addTrackToPlaylist(db, targetId, ti);
      inserted = true;
    } else if (eq.ti === ti) {
      deduped = true;
    } else {
      if (sourceRankOf(db, ti) > sourceRankOf(db, eq.ti)) {
        db.prepare(`UPDATE playlist_tracks SET ti = ? WHERE playlist_id = ? AND position = ?`).run(ti, targetId, eq.position);
        upgraded = true;
      } else {
        deduped = true;
      }
    }

    let removed = 0;
    let sourcePosition: number | null = null;
    if (move && from != null && from !== targetId) {
      const matches = (pos: number) =>
        Boolean(
          db
            .prepare(`SELECT 1 AS x FROM playlist_tracks WHERE playlist_id = ? AND position = ? AND ti = ? LIMIT 1`)
            .get(from, pos, ti)
        );
      let pos: number | null = input.fromPosition ?? null;
      if (pos == null || !matches(pos)) {
        const r = db
          .prepare(`SELECT position FROM playlist_tracks WHERE playlist_id = ? AND ti = ? ORDER BY position LIMIT 1`)
          .get(from, ti) as { position: number } | undefined;
        pos = r ? r.position : null;
      }
      if (pos != null && matches(pos)) {
        removeTrackTracked(db, from, pos);
        removed = 1;
        sourcePosition = pos;
      }
    }

    return {
      ok: true as const,
      ti,
      target: targetId,
      inserted,
      deduped,
      upgraded,
      removed,
      sourcePosition,
      anchor: anchorOf(db, ti),
    };
  });
}
