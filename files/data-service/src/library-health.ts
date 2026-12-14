/**
 * 曲库健康检查、备份恢复与歌单导出（Phase 2/5 后端支撑）。
 *
 * 1) `libraryHealth(db)`：一次本地 SQL 扫描汇总重复曲目、失效本地路径、待确认艺人、失败音源与校对账本统计。
 * 2) `createManualBackup(db)` / `restoreBackupLive(db, name)`：
 *    基于 SQLite `ATTACH DATABASE` 在单事务内热恢复全部用户表（无需杀进程、不碰 Windows 文件句柄锁，
 *    恢复前自动先留一份安全快照，失败整批回滚）。
 * 3) `exportPlaylistM3u8` / `exportPlaylistJson`：标准 M3U8 / JSON 歌单导出。
 */
import { existsSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Db } from './db.ts';
import { tx } from './db.ts';
import { backupBeforeReset, backupRoot, listBackups } from './backup.ts';
import { ledgerStats } from './calibration-ledger.ts';
import { readPlaylist, readTrack, readTracks } from './repo.ts';
import { rebuildTags } from './tagdim.ts';
import { HttpError } from './http.ts';

export interface DuplicateGroup {
  key: string;
  title: string;
  artist: string;
  tracks: Array<{ ti: number; t: string; a: string; dur: number; hasLocal: boolean; locked: boolean }>;
}

export interface LibraryHealthReport {
  totalTracks: number;
  localTracks: number;
  brokenLocalFiles: Array<{ ti: number; t: string; a: string; path: string }>;
  suspectArtists: Array<{ ti: number; t: string; a: string; artSrc: string }>;
  suspectTotal: number;
  duplicateGroups: DuplicateGroup[];
  duplicateTrackCount: number;
  failedAudio: Array<{ ti: number; t: string; a: string; source: string; reason: string; updatedAt: string }>;
  calibration: ReturnType<typeof ledgerStats>;
  conflictItems: Array<{ ti: number | null; keyKind: string; idKey: string; status: string; title: string; artist: string; tier: string; tries: number }>;
}

export function libraryHealth(db: Db): LibraryHealthReport {
  const tracks = readTracks(db);
  const byTi = new Map(tracks.map((t) => [t.ti, t]));

  // 1) 本地文件完整性检查
  const localRows = db
    .prepare(`SELECT ti, title, artist, local_path FROM tracks WHERE local_path IS NOT NULL AND local_path <> ''`)
    .all() as Array<{ ti: number; title: string; artist: string; local_path: string }>;
  const brokenLocalFiles: LibraryHealthReport['brokenLocalFiles'] = [];
  for (const r of localRows) {
    let ok = false;
    try {
      ok = existsSync(r.local_path) && statSync(r.local_path).isFile();
    } catch {
      ok = false;
    }
    if (!ok) brokenLocalFiles.push({ ti: r.ti, t: r.title, a: r.artist, path: r.local_path });
  }

  // 2) 待确认艺人（unknown / uploader）
  const suspectAll = tracks.filter((t) => t.artSrc === 'unknown' || t.artSrc === 'uploader');
  const suspectArtists = suspectAll.slice(0, 50).map((t) => ({ ti: t.ti, t: t.t, a: t.a, artSrc: t.artSrc }));

  // 3) 重复曲目检测（按清洗后 ct + ak 归组）
  const localSet = new Set(localRows.map((r) => r.ti));
  const groups = new Map<string, DuplicateGroup>();
  for (const t of tracks) {
    const ct = (t.ct || t.t).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
    const ak = (t.ak || t.a).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
    if (!ct || !ak || t.artSrc === 'unknown') continue;
    const key = `${ct}|${ak}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, title: t.ct || t.t, artist: t.ca || t.a, tracks: [] };
      groups.set(key, g);
    }
    g.tracks.push({ ti: t.ti, t: t.t, a: t.a, dur: t.dur, hasLocal: localSet.has(t.ti), locked: Boolean(t.locked) });
  }
  const duplicateGroups = [...groups.values()].filter((g) => g.tracks.length > 1).sort((a, b) => b.tracks.length - a.tracks.length);
  const duplicateTrackCount = duplicateGroups.reduce((sum, g) => sum + g.tracks.length - 1, 0);

  // 4) 失败音源缓存
  const failedRows = db
    .prepare(
      `SELECT ac.ti, ac.source, ac.failed_reason, ac.updated_at
         FROM audio_cache ac
        WHERE ac.failed_reason IS NOT NULL AND ac.failed_reason <> ''
        ORDER BY ac.updated_at DESC LIMIT 50`
    )
    .all() as Array<{ ti: number; source: string | null; failed_reason: string; updated_at: string }>;
  const failedAudio = failedRows.map((r) => {
    const t = byTi.get(r.ti);
    return {
      ti: r.ti,
      t: t?.t || `#${r.ti}`,
      a: t?.a || '',
      source: r.source || 'unknown',
      reason: r.failed_reason,
      updatedAt: r.updated_at,
    };
  });

  // 5) 校对账本冲突/未匹配列表
  const calRows = db
    .prepare(
      `SELECT key_kind, id_key, ti, status, tier, tries
         FROM track_calibration
        WHERE status IN ('conflict', 'unmatched')
        ORDER BY CASE status WHEN 'conflict' THEN 0 ELSE 1 END, updated_at DESC LIMIT 50`
    )
    .all() as Array<{ key_kind: string; id_key: string; ti: number | null; status: string; tier: string; tries: number }>;
  const conflictItems = calRows.map((r) => {
    const t = r.ti != null ? byTi.get(r.ti) : undefined;
    return {
      ti: r.ti,
      keyKind: r.key_kind,
      idKey: r.id_key,
      status: r.status,
      title: t?.t || r.id_key,
      artist: t?.a || '',
      tier: r.tier,
      tries: r.tries,
    };
  });

  return {
    totalTracks: tracks.length,
    localTracks: localRows.length,
    brokenLocalFiles: brokenLocalFiles.slice(0, 50),
    suspectArtists,
    suspectTotal: suspectAll.length,
    duplicateGroups: duplicateGroups.slice(0, 40),
    duplicateTrackCount,
    failedAudio,
    calibration: ledgerStats(db),
    conflictItems,
  };
}

/* ------------------------------ 备份与热恢复 ------------------------------ */

const RESTORE_TABLES = [
  'tracks',
  'playlists',
  'playlist_tracks',
  'playlist_origin',
  'playlist_removals',
  'likes',
  'play_history',
  'daily',
  'profile',
  'source_lock',
  'local_index',
  'audio_cache',
  'audio_blobs',
  'track_tags',
  'track_calibration',
  'meta',
] as const;

export function listAllBackups() {
  return { dir: backupRoot(), items: listBackups() };
}

export function createManualBackup(db: Db) {
  return backupBeforeReset(db, 'manual', 8);
}

/**
 * 在线热恢复一份备份快照（不替换正在打开的 library.db 句柄，避免 Windows 文件锁 EBUSY）：
 *   1) 先对当前库做一次安全快照 `pre-restore`；
 *   2) `ATTACH DATABASE` 挂载目标备份库；
 *   3) 在单事务内按列交集恢复所有存在的业务表（兼容老备份缺列的情况）；
 *   4) 恢复完毕重建五维标签索引。
 */
export function restoreBackupLive(db: Db, backupName: string): { ok: true; restored: string; safetyBackup: string; tables: number } {
  const clean = basename(String(backupName || '').trim());
  if (!clean || clean !== backupName || clean.includes('..')) {
    throw new HttpError(400, '备份名不合法');
  }
  const srcDb = join(backupRoot(), clean, 'library.db');
  if (!existsSync(srcDb)) throw new HttpError(404, `找不到备份快照：${clean}`);

  const safety = backupBeforeReset(db, 'pre-restore', 8);
  const escaped = srcDb.replace(/'/g, "''");
  db.exec(`ATTACH DATABASE '${escaped}' AS bak`);
  let restoredTables = 0;
  try {
    const bakTables = new Set(
      (db.prepare(`SELECT name FROM bak.sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>).map((r) => r.name)
    );
    tx(db, () => {
      db.exec('PRAGMA foreign_keys = OFF');
      for (const tbl of RESTORE_TABLES) {
        db.exec(`DELETE FROM main.${tbl}`);
        if (!bakTables.has(tbl)) continue;
        const mainCols = (db.prepare(`PRAGMA main.table_info(${tbl})`).all() as Array<{ name: string }>).map((c) => c.name);
        const bakCols = new Set(
          (db.prepare(`PRAGMA bak.table_info(${tbl})`).all() as Array<{ name: string }>).map((c) => c.name)
        );
        const common = mainCols.filter((c) => bakCols.has(c));
        if (!common.length) continue;
        const colsSql = common.map((c) => `"${c}"`).join(', ');
        db.exec(`INSERT INTO main.${tbl} (${colsSql}) SELECT ${colsSql} FROM bak.${tbl}`);
        restoredTables += 1;
      }
      db.exec('PRAGMA foreign_keys = ON');
    });
  } finally {
    try {
      db.exec('DETACH DATABASE bak');
    } catch {
      /* ignore */
    }
  }
  try {
    rebuildTags(db);
  } catch {
    /* ignore */
  }
  return { ok: true, restored: clean, safetyBackup: basename(safety.dir), tables: restoredTables };
}

/* ------------------------------ 歌单导出 ------------------------------ */

export function exportPlaylistM3u8(db: Db, playlistId: number): { filename: string; content: string } {
  const pl = readPlaylist(db, playlistId);
  if (!pl) throw new HttpError(404, `没有 id=${playlistId} 的歌单`);
  const localMap = new Map<number, string>();
  for (const r of db
    .prepare(`SELECT ti, local_path FROM tracks WHERE local_path IS NOT NULL AND local_path <> ''`)
    .all() as Array<{ ti: number; local_path: string }>) {
    localMap.set(r.ti, r.local_path);
  }
  const lines: string[] = ['#EXTM3U', `#PLAYLIST:${pl.name}`];
  for (const ti of pl.list) {
    const t = readTrack(db, ti);
    if (!t) continue;
    const dur = Math.round(t.dur || -1);
    const label = `${t.a} - ${t.t}`.replace(/[\r\n]+/g, ' ');
    lines.push(`#EXTINF:${dur},${label}`);
    lines.push(localMap.get(ti) || `echosoda://track/${ti}`);
  }
  const safe = pl.name.replace(/[\\/:*?"<>|]+/g, '_').trim() || `playlist-${playlistId}`;
  return { filename: `${safe}.m3u8`, content: `${lines.join('\n')}\n` };
}

export function exportPlaylistJson(db: Db, playlistId: number): { filename: string; data: Record<string, unknown> } {
  const pl = readPlaylist(db, playlistId);
  if (!pl) throw new HttpError(404, `没有 id=${playlistId} 的歌单`);
  const tracks = pl.list
    .map((ti) => readTrack(db, ti))
    .filter((t): t is NonNullable<typeof t> => Boolean(t))
    .map((t) => ({ ti: t.ti, id: t.id, title: t.t, artist: t.a, album: t.al, duration: t.dur, lang: t.lang, inst: t.inst }));
  const safe = pl.name.replace(/[\\/:*?"<>|]+/g, '_').trim() || `playlist-${playlistId}`;
  return {
    filename: `${safe}.json`,
    data: {
      schema: 'echosoda.playlist/1',
      exportedAt: new Date().toISOString(),
      playlist: { id: pl.id, name: pl.name, desc: pl.desc, source: pl.source, tags: pl.tags, count: tracks.length },
      tracks,
    },
  };
}
