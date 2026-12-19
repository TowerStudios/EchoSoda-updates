/**
 * 重复曲目清理：同一首歌被两次导入（网易云歌单 + B 站收藏夹 + 平台目录批量入库）
 * 会在 tracks 里留下两行，歌单各指一行，元数据还不一样（一边有专辑/时长、一边没有）。
 *
 * 判「同一首」只用两件事：**归一化后的清洗曲名 + 清洗艺人相同**，且**时长差 ≤ 8 秒**
 * （差太多的多半是不同版本：Album Edit / Live / Acoustic —— 不能并）。
 * 不确定的（艺人未知、时长缺）一律不并。
 *
 * 合并 = 选一行当 keeper（本地文件 > 有 bvid/locked > 元数据更全 > ti 更小），
 * 把歌单 / 喜欢 / 历史 / 日推 / 源锁 全部指到 keeper，缺的字段从被并那行补齐，最后删掉多余行。
 * 只改库内引用，不删用户内容。
 */
import type { Db } from './db.ts';
import { tx } from './db.ts';
import { duplicateSongGroups, ensureSongCatalog } from './catalog.ts';

export interface DupGroup {
  key: string;
  title: string;
  artist: string;
  /** 同一首的 ti 列表（第一位是 keeper） */
  tis: number[];
}

export interface DedupeResult {
  groups: number;
  merged: number;
  removed: number;
  detail: Array<{ keeper: number; removed: number[]; title: string; artist: string }>;
}

interface Row {
  ti: number;
  title: string;
  artist: string;
  clean_title: string;
  clean_artist: string;
  album: string;
  duration: number;
  cover: string;
  id: string;
  local_path: string | null;
  artist_src: string;
  language?: string;
}

function rowsOf(db: Db): Row[] {
  return db
    .prepare(
      `SELECT ti, title, artist, clean_title, clean_artist, album, duration, cover, id, local_path, artist_src, language
         FROM tracks ORDER BY ti`
    )
    .all() as unknown as Row[];
}

/**
 * 库里「同一首」的分组 —— 直接读 **songs 表**：`tracks.song_id` 相同的就是同一首
 * （catalog.ts 建表时已按 清洗曲名 + 主艺人 且 时长差 ≤8s 聚类，Album Edit / Live 会分到不同 song）。
 * 每组第一项是建议的 keeper。整组都是「未知艺人」的不列（同名不同歌的风险太高）。
 */
export function findDuplicateGroups(db: Db): DupGroup[] {
  ensureSongCatalog(db);
  const byTi = new Map(rowsOf(db).map((r) => [r.ti, r]));
  const out: DupGroup[] = [];
  for (const g of duplicateSongGroups(db)) {
    const list = g.tis.map((ti) => byTi.get(ti)).filter((x): x is Row => Boolean(x));
    if (list.length < 2) continue;
    if (list.every((r) => r.artist_src === 'unknown')) continue;
    const keeper = pickKeeper(list);
    const tis = [keeper.ti, ...list.filter((x) => x.ti !== keeper.ti).map((x) => x.ti)];
    out.push({
      key: `song:${g.songId}`,
      title: keeper.clean_title || keeper.title,
      artist: keeper.clean_artist || keeper.artist,
      tis,
    });
  }
  return out.sort((a, b) => b.tis.length - a.tis.length || a.tis[0] - b.tis[0]);
}

/** keeper 打分：本地文件 > 有 bvid/锁 > 元数据更全 > ti 更小（老行） */
function score(r: Row): number {
  let s = 0;
  if (r.local_path) s += 8;
  if (String(r.id || '').startsWith('bili_')) s += 4;
  if (r.album) s += 2;
  if (r.cover) s += 1;
  if (r.artist_src === 'user' || r.artist_src === 'platform') s += 1;
  return s;
}

function pickKeeper(list: Row[]): Row {
  return [...list].sort((a, b) => score(b) - score(a) || a.ti - b.ti)[0];
}

/**
 * 把 `dupTi` 这一行并进 `keeper`：歌单 / 喜欢 / 历史 / 日推 / 源锁 改指向，缺的字段补齐，删行。
 * 返回是否真的删了一行。
 */
function mergeInto(db: Db, keeper: Row, dupTi: number): boolean {
  const dup = db.prepare(`SELECT * FROM tracks WHERE ti = ?`).get(dupTi) as unknown as Row | undefined;
  if (!dup) return false;

  // 1) 歌单：目标歌单里已经有 keeper → 删掉这条；没有 → 改指向 keeper（位置不动）
  const pt = db.prepare(`SELECT playlist_id, position FROM playlist_tracks WHERE ti = ?`).all(dupTi) as unknown as Array<{
    playlist_id: number;
    position: number;
  }>;
  const compacted = new Set<number>();
  for (const row of pt) {
    const hasKeeper = db.prepare(`SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND ti = ?`).get(row.playlist_id, keeper.ti);
    if (hasKeeper) {
      db.prepare(`DELETE FROM playlist_tracks WHERE playlist_id = ? AND position = ?`).run(row.playlist_id, row.position);
      compacted.add(row.playlist_id);
    } else {
      db.prepare(`UPDATE playlist_tracks SET ti = ? WHERE playlist_id = ? AND position = ?`).run(keeper.ti, row.playlist_id, row.position);
    }
  }
  for (const pid of compacted) {
    const rem = db.prepare(`SELECT ti FROM playlist_tracks WHERE playlist_id = ? ORDER BY position`).all(pid) as unknown as Array<{
      ti: number;
    }>;
    db.prepare(`DELETE FROM playlist_tracks WHERE playlist_id = ?`).run(pid);
    const ins = db.prepare(`INSERT INTO playlist_tracks (playlist_id, position, ti) VALUES (?, ?, ?)`);
    rem.forEach((r, i) => ins.run(pid, i, r.ti));
  }

  // 2) 喜欢 / 历史
  db.prepare(`INSERT OR IGNORE INTO likes (ti, created_at) SELECT ?, created_at FROM likes WHERE ti = ?`).run(keeper.ti, dupTi);
  db.prepare(`DELETE FROM likes WHERE ti = ?`).run(dupTi);
  db.prepare(`UPDATE play_history SET ti = ? WHERE ti = ?`).run(keeper.ti, dupTi);

  // 3) 日推 tracks_json 里引用到 dupTi 的也换成 keeper（顺手去重）
  const dailyRows = db.prepare(`SELECT date, tracks_json FROM daily`).all() as unknown as Array<{ date: string; tracks_json: string }>;
  for (const d of dailyRows) {
    let arr: Array<{ ti: number; why: string }> = [];
    try {
      arr = JSON.parse(d.tracks_json || '[]') as Array<{ ti: number; why: string }>;
    } catch {
      continue;
    }
    if (!Array.isArray(arr) || !arr.some((x) => x.ti === dupTi)) continue;
    const seen = new Set<number>();
    const next = arr
      .map((x) => ({ ti: x.ti === dupTi ? keeper.ti : x.ti, why: x.why }))
      .filter((x) => (seen.has(x.ti) ? false : (seen.add(x.ti), true)));
    db.prepare(`UPDATE daily SET tracks_json = ? WHERE date = ?`).run(JSON.stringify(next), d.date);
  }

  // 3b) 听歌模式混排（mode_mixes）里引用到 dupTi 的也换成 keeper
  try {
    const modeRows = db.prepare(`SELECT key, date, tracks_json FROM mode_mixes`).all() as unknown as Array<{
      key: string;
      date: string;
      tracks_json: string;
    }>;
    for (const m of modeRows) {
      let arr: Array<{ ti: number; why: string }> = [];
      try {
        arr = JSON.parse(m.tracks_json || '[]') as Array<{ ti: number; why: string }>;
      } catch {
        continue;
      }
      if (!Array.isArray(arr) || !arr.some((x) => x.ti === dupTi)) continue;
      const seenM = new Set<number>();
      const next = arr
        .map((x) => ({ ti: x.ti === dupTi ? keeper.ti : x.ti, why: x.why }))
        .filter((x) => (seenM.has(x.ti) ? false : (seenM.add(x.ti), true)));
      db.prepare(`UPDATE mode_mixes SET tracks_json = ? WHERE key = ? AND date = ?`).run(JSON.stringify(next), m.key, m.date);
    }
  } catch {
    /* mode_mixes 表可能不存在（老库） */
  }

  // 4) 源锁 / 解码缓存 / 标签 / 校对账本
  const keeperLock = db.prepare(`SELECT 1 FROM source_lock WHERE ti = ?`).get(keeper.ti);
  if (keeperLock) db.prepare(`DELETE FROM source_lock WHERE ti = ?`).run(dupTi);
  else db.prepare(`UPDATE source_lock SET ti = ? WHERE ti = ?`).run(keeper.ti, dupTi);
  db.prepare(`DELETE FROM audio_cache WHERE ti = ?`).run(dupTi);
  db.prepare(`DELETE FROM audio_blobs WHERE ti = ?`).run(dupTi);
  db.prepare(`DELETE FROM track_tags WHERE ti = ?`).run(dupTi);
  try {
    const keeperCal = db.prepare(`SELECT 1 FROM track_calibration WHERE ti = ?`).get(keeper.ti);
    if (keeperCal) db.prepare(`DELETE FROM track_calibration WHERE ti = ?`).run(dupTi);
    else db.prepare(`UPDATE track_calibration SET ti = ? WHERE ti = ?`).run(keeper.ti, dupTi);
  } catch {
    /* 账本表可能不存在（老库） */
  }
  try {
    db.prepare(`UPDATE playlist_removals SET ti = ? WHERE ti = ?`).run(keeper.ti, dupTi);
  } catch {
    /* ignore */
  }

  // 5) keeper 缺的字段从被并那行补（只补空，不覆盖已有值）
  db.prepare(
    `UPDATE tracks SET
       album = CASE WHEN trim(coalesce(album,'')) = '' THEN ? ELSE album END,
       cover = CASE WHEN trim(coalesce(cover,'')) = '' THEN ? ELSE cover END,
       duration = CASE WHEN coalesce(duration,0) = 0 THEN ? ELSE duration END,
       language = CASE WHEN trim(coalesce(language,'')) = '' THEN ? ELSE language END
     WHERE ti = ?`
  ).run(dup.album || '', dup.cover || '', dup.duration || 0, dup.language || '', keeper.ti);

  db.prepare(`DELETE FROM tracks WHERE ti = ?`).run(dupTi);
  return true;
}

/**
 * 合并重复曲目。
 * @param opts.tis 指定要合的 ti 列表（如 `[46,707]`）；不给就按 findDuplicateGroups 全量扫
 * @param opts.dryRun 只报告，不落库
 */
export function dedupeLibrary(db: Db, opts: { tis?: number[][]; dryRun?: boolean } = {}): DedupeResult {
  const rows = rowsOf(db);
  const byTi = new Map(rows.map((r) => [r.ti, r]));
  const groups: number[][] = [];
  if (opts.tis?.length) {
    for (const g of opts.tis) {
      const list = g.filter((ti) => byTi.has(ti));
      if (list.length > 1) groups.push(list);
    }
  } else {
    groups.push(...findDuplicateGroups(db).map((g) => g.tis));
  }

  const result: DedupeResult = { groups: groups.length, merged: 0, removed: 0, detail: [] };
  if (opts.dryRun || !groups.length) return result;

  for (const g of groups) {
    const list = g.map((ti) => byTi.get(ti)).filter((x): x is Row => Boolean(x));
    if (list.length < 2) continue;
    const keeper = pickKeeper(list);
    const removed: number[] = [];
    tx(db, () => {
      for (const r of list) {
        if (r.ti === keeper.ti) continue;
        if (mergeInto(db, keeper, r.ti)) removed.push(r.ti);
      }
    });
    if (removed.length) {
      result.merged += 1;
      result.removed += removed.length;
      result.detail.push({ keeper: keeper.ti, removed, title: keeper.clean_title || keeper.title, artist: keeper.clean_artist || keeper.artist });
    }
  }
  if (result.merged) ensureSongCatalog(db); // tracks 变了 → 歌曲表 / 歌手表重算
  return result;
}
