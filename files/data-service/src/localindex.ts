/**
 * 本地音乐目录索引：解决「庞大数据盘本地搜索慢」的问题。
 *
 * 设计：
 *   - 目录不写死：roots 存在 meta 表（key = music_roots，JSON 数组），也支持环境变量
 *     ECHOSODA_MUSIC_DIRS（分号分隔）作为启动默认。前端设置页 / API 都能改。
 *   - 只索引、不入库：扫到的文件只写 local_index 表（路径/曲名/艺人/专辑/时长/大小/mtime），
 *     不往 tracks 塞几千条，避免污染曲库与歌单。
 *   - 搜索时 local_index 与 tracks 一起查（SQL 毫秒级），保证「本地先」；点击播放才按路径入库。
 *   - 增量：路径相同且 mtime 未变就跳过读标签；roots 之外的历史行会被清掉。
 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import type { Db } from './db.ts';
import { tx } from './db.ts';
import { AUDIO_EXT, attachLocalToTrack, readLocalMeta, scanFolder } from './localfiles.ts';
import { normLocalArtist, normLocalTitle } from './localmatch.ts';
import { detectInstrumental } from './instrumental.ts';
import { buildMetaIndex, findMergeTarget } from './trackmerge.ts';
import { cleanMetaOf } from './clean.ts';
import { echoHue } from './repo.ts';

const ROOTS_KEY = 'music_roots';
const INDEX_STATE_KEY = 'music_index_state';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface IndexState {
  indexing: boolean;
  total: number;
  done: number;
  updated: number;
  added: number;
  removed: number;
  skipped: number;
  error: string;
  startedAt: string;
  finishedAt: string;
}

let indexing = false;

export function roots(db: Db): string[] {
  const raw = (db.prepare(`SELECT value FROM meta WHERE key = ?`).get(ROOTS_KEY) as { value?: string } | undefined)?.value;
  try {
    const arr = JSON.parse(raw || '[]');
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string' && !!x.trim()) : [];
  } catch {
    return [];
  }
}

export function setRoots(db: Db, list: string[]): { roots: string[]; invalid: string[] } {
  const clean = [...new Set((list || []).map((s) => String(s).trim()).filter(Boolean))];
  const invalid: string[] = [];
  const valid: string[] = [];
  for (const p of clean) {
    if (/^[a-zA-Z]:[\\/]|^[\\/]{2}|^[\\/]/.test(p)) valid.push(p);
    else invalid.push(p);
  }
  db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
    ROOTS_KEY,
    JSON.stringify(valid)
  );
  return { roots: valid, invalid };
}

export function indexState(db: Db): IndexState {
  const raw = (db.prepare(`SELECT value FROM meta WHERE key = ?`).get(INDEX_STATE_KEY) as { value?: string } | undefined)?.value;
  const base: IndexState = {
    indexing,
    total: 0,
    done: 0,
    updated: 0,
    added: 0,
    removed: 0,
    skipped: 0,
    error: '',
    startedAt: '',
    finishedAt: '',
  };
  try {
    return { ...base, ...(JSON.parse(raw || '{}') as Partial<IndexState>), indexing };
  } catch {
    return base;
  }
}

function saveState(db: Db, st: Partial<IndexState>): void {
  const merged = { ...indexState(db), ...st, indexing };
  db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
    INDEX_STATE_KEY,
    JSON.stringify(merged)
  );
}

/** 后台建索引：真正增量扫描（不先清空 live 表，mtime 未变不重写，200 条一批事务落盘，末尾只清已移除路径） */
export async function buildIndex(db: Db): Promise<IndexState> {
  if (indexing) return indexState(db);
  indexing = true;
  const st: IndexState = {
    indexing: true,
    total: 0,
    done: 0,
    updated: 0,
    added: 0,
    removed: 0,
    skipped: 0,
    error: '',
    startedAt: new Date().toISOString(),
    finishedAt: '',
  };
  saveState(db, st);
  try {
    const list = roots(db);
    // 先把现存索引路径与 mtime 载入内存：扫描期间旧搜索完全不断流，且 mtime 一致直接跳过写库
    const existingRows = db.prepare(`SELECT path, mtime_ms FROM local_index`).all() as Array<{ path: string; mtime_ms: number }>;
    const existing = new Map<string, { path: string; mtime: number }>();
    for (const r of existingRows) existing.set(r.path.toLowerCase(), { path: r.path, mtime: r.mtime_ms });
    const seen = new Set<string>();
    const upsertStmt = db.prepare(
      `INSERT INTO local_index (path, title, artist, album, duration, size, mtime_ms, norm_title, norm_artist)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET title = excluded.title, artist = excluded.artist,
         album = excluded.album, duration = excluded.duration, size = excluded.size, mtime_ms = excluded.mtime_ms,
         norm_title = excluded.norm_title, norm_artist = excluded.norm_artist`
    );

    for (const dir of list) {
      let scan;
      try {
        scan = await scanFolder(dir, 100_000, 60_000, 200_000);
      } catch (err) {
        st.error = err instanceof Error ? err.message : String(err);
        continue;
      }
      st.total += scan.files.length;
      for (let i = 0; i < scan.files.length; i += 200) {
        const chunk = scan.files.slice(i, i + 200);
        tx(db, () => {
          for (const f of chunk) {
            const key = f.path.toLowerCase();
            seen.add(key);
            const mtime = f.mtimeMs ?? 0;
            const prev = existing.get(key);
            if (prev && prev.mtime === mtime) {
              st.done++;
              continue;
            }
            try {
              upsertStmt.run(
                f.path,
                f.title,
                f.artist,
                f.album || '',
                Math.max(0, Math.round(f.duration || 0)),
                f.size || 0,
                mtime,
                normLocalTitle(f.title),
                normLocalArtist(f.artist)
              );
              if (!prev) st.added++;
              else st.updated++;
            } catch {
              st.skipped++;
            }
            st.done++;
          }
        });
        saveState(db, st);
        await sleep(0);
      }
    }

    // 末尾一次性清理已不存在或移出 roots 的旧索引行
    const stalePaths: string[] = [];
    for (const [key, entry] of existing.entries()) {
      if (!seen.has(key)) stalePaths.push(entry.path);
    }
    if (stalePaths.length) {
      tx(db, () => {
        const del = db.prepare(`DELETE FROM local_index WHERE path = ?`);
        for (const p of stalePaths) del.run(p);
      });
      st.removed = stalePaths.length;
    }
  } finally {
    indexing = false;
    st.indexing = false;
    st.finishedAt = new Date().toISOString();
    saveState(db, st);
  }
  return st;
}

/** 异步触发建索引（不阻塞调用方） */
export function startBuildIndex(db: Db): IndexState {
  if (indexing) return indexState(db);
  void buildIndex(db).catch((err) => {
    indexing = false;
    saveState(db, { error: err instanceof Error ? err.message : String(err), finishedAt: new Date().toISOString() });
  });
  return indexState(db);
}

/* ------------------------------ 搜索 ------------------------------ */

export interface LocalFileHit {
  path: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
}

function fold(s: string): string {
  return String(s || '').toLowerCase();
}

/** 在 local_index 上做子串匹配；SQL 的 lower() 只折 ASCII，所以补一趟 JS Unicode 折叠 */
export function searchIndex(db: Db, q: string, limit = 20): LocalFileHit[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return [];
  const like = `%${needle}%`;
  const rows = db
    .prepare(
      `SELECT path, title, artist, album, duration FROM local_index
        WHERE lower(title) LIKE ? OR lower(artist) LIKE ? OR lower(album) LIKE ?
        ORDER BY (lower(title) = ?) DESC, title LIMIT ?`
    )
    .all(like, like, like, needle, limit * 3) as unknown as LocalFileHit[];
  const out: LocalFileHit[] = [];
  for (const r of rows) {
    const ok =
      fold(r.title).includes(needle) || fold(r.artist).includes(needle) || fold(r.album).includes(needle);
    if (ok && out.length < limit) out.push({ path: r.path, title: r.title, artist: r.artist, album: r.album, duration: r.duration });
    if (out.length >= limit) break;
  }
  return out;
}

function isPathInside(base: string, target: string): boolean {
  const a = process.platform === 'win32' ? base.toLowerCase() : base;
  const b = process.platform === 'win32' ? target.toLowerCase() : target;
  const rel = relative(a, b);
  return rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel);
}

/** 校验待导入文件路径：必须是已授权 roots（或已进 local_index）内的真实音频文件，杜绝借 /api/local-audio 任意读盘 */
function assertAuthorizedAudioFile(db: Db, rawPath: string): string {
  const abs = resolve(rawPath);
  if (!existsSync(abs)) throw new Error(`文件不存在：${rawPath}`);
  const real = realpathSync(abs);
  const st = statSync(real);
  if (!st.isFile()) throw new Error('路径不是普通文件');
  const ext = extname(real).toLowerCase();
  if (!AUDIO_EXT.has(ext)) throw new Error(`不支持的音频格式：${ext || '(无后缀)'}`);
  const inIndex = Boolean(
    db.prepare(`SELECT 1 FROM local_index WHERE lower(path) = ? LIMIT 1`).get(real.toLowerCase()) ||
      db.prepare(`SELECT 1 FROM local_index WHERE lower(path) = ? LIMIT 1`).get(abs.toLowerCase())
  );
  if (inIndex) return real;
  const allowedRoots = roots(db)
    .map((r) => {
      try {
        return realpathSync(resolve(r));
      } catch {
        return resolve(r);
      }
    });
  if (allowedRoots.some((r) => isPathInside(r, real))) return real;
  throw new Error('该文件不在已授权的本地音乐目录（music_roots）或本地索引内');
}

/** 单文件入库（搜索点击播放时用）：安全校验 + 按 local_path 去重 + 「同一首」合并，返回 ti */
export function importFile(db: Db, path: string): { ti: number; existed: boolean; merged: boolean } {
  const safePath = assertAuthorizedAudioFile(db, path);
  const meta = readLocalMeta(safePath);
  return tx(db, () => {
    const key = safePath.toLowerCase();
    const dup = db.prepare(`SELECT ti FROM tracks WHERE lower(local_path) = ? LIMIT 1`).get(key) as { ti?: number } | undefined;
    if (dup?.ti !== undefined) return { ti: dup.ti, existed: true, merged: false };
    // 先外部导入过的同一首：把 local_path 补到那一行（本地优先，见 trackmerge.ts）
    const target = findMergeTarget(buildMetaIndex(db), meta.title, meta.artist, meta.duration, 'local-import');
    if (target && attachLocalToTrack(db, target.ti, safePath)) return { ti: target.ti, existed: true, merged: true };
    if (target && target.local_path) return { ti: target.ti, existed: true, merged: false };
    const next = Number((db.prepare(`SELECT COALESCE(MAX(ti), -1) + 1 AS n FROM tracks`).get() as { n: number }).n ?? 0);
    const clean = cleanMetaOf(meta.title, meta.artist);
    db.prepare(
      `INSERT INTO tracks (ti, id, title, artist, album, duration, cover, hue, tags_json, hist_only, stream_url, local_path, clean_title, clean_artist, is_instrumental)
       VALUES (?, '', ?, ?, ?, ?, '', ?, '[]', 0, NULL, ?, ?, ?, ?)`
    ).run(
      next,
      meta.title,
      meta.artist,
      meta.album || '',
      Math.max(0, Math.round(meta.duration || 0)),
      echoHue(meta.title + meta.artist),
      safePath,
      clean.cleanTitle,
      clean.cleanArtist,
      detectInstrumental({ title: meta.title, genre: meta.album }) ? 1 : 0
    );
    return { ti: next, existed: false, merged: false };
  });
}

