/**
 * 本地音乐命中（规格书增量补丁 · P0「歌单内本地音乐绝对优先」）。
 *
 * 规则（照抄补丁，不许放宽）：
 *   · 用归一化后的 `cleanTitle + primaryArtist` **双命中**才认；
 *   · 严禁仅按歌名匹配（同名不同曲 / 同名 Live 版会把本地文件错配给别的歌）；
 *   · 本地文件缺 ID3 标签时，索引层已回退解析 `歌手 - 歌名` 文件名（localfiles.fromFileName），
 *     这里吃到的就是那套结果。
 *
 * 索引表 local_index 的 norm_title / norm_artist 是新增列：老库第一次查询时按需补算。
 */
import type { Db } from './db.ts';
import { normArtist, normForMatch, primaryArtist, stripTrailingTranslationParen } from './match.ts';
import { stripNoise } from './clean.ts';

export interface LocalHit {
  path: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  /** dual = 曲名+艺人双命中；artist-fuzzy = 曲名精确 + 艺人包含 */
  how: 'dual' | 'artist-fuzzy';
}

export function normLocalTitle(s: string): string {
  return normForMatch(stripNoise(String(s || '')));
}

export function normLocalArtist(s: string): string {
  return normArtist(stripTrailingTranslationParen(primaryArtist(String(s || ''))));
}

/** 把老索引行缺的归一列补上（一次最多补 limit 行，避免卡住请求）
 *
 * 注意：有些曲名/艺人归一后就是空串（纯符号 / emoji），这类行会被写成哨兵 '\u0000'，
 * 从此不再被选中 —— 否则「补算完还是空」会让调用方反复补算（曾因此把接口挂死）。
 */
export function hydrateNorms(db: Db, limit = 5000): number {
  const rows = db
    .prepare(`SELECT path, title, artist FROM local_index WHERE norm_title IS NULL OR norm_title = '' LIMIT ?`)
    .all(limit) as Array<{ path: string; title: string; artist: string }>;
  if (!rows.length) return 0;
  const upd = db.prepare(`UPDATE local_index SET norm_title = ?, norm_artist = ? WHERE path = ?`);
  // 一个事务里批量补：不然几千条索引要几千次隐式提交，接口能慢到秒级
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const nt = normLocalTitle(r.title) || '\u0000';
      const na = normLocalArtist(r.artist) || '\u0000';
      upd.run(nt, na, r.path);
    }
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  }
  return rows.length;
}

interface Row {
  path: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  norm_title: string | null;
  norm_artist: string | null;
}

function pick(rows: Row[], wantDur: number): LocalHit | null {
  let best: LocalHit | null = null;
  let bestScore = -1;
  for (const r of rows) {
    const how: LocalHit['how'] = r.norm_title && r.norm_artist ? 'dual' : 'artist-fuzzy';
    // 时长差越小越可信（有就用来排序，没算出来不扣分）
    const d = wantDur && r.duration ? Math.abs(r.duration - wantDur) : 30;
    const score = (how === 'dual' ? 100 : 60) - Math.min(29, d);
    if (score > bestScore) {
      bestScore = score;
      best = { path: r.path, title: r.title, artist: r.artist, album: r.album, duration: r.duration, how };
    }
  }
  return best;
}

/**
 * 在本地索引里按清洗后的「曲名 + 艺人」找文件。
 * 曲名和艺人必须都给出来（缺一个直接返回 null —— 这就是「防误撞」）。
 */
export function findLocalByMeta(db: Db, cleanTitle: string, cleanArtist: string, wantDur = 0): LocalHit | null {
  const t = normLocalTitle(cleanTitle);
  const a = normLocalArtist(cleanArtist);
  if (!t || !a) return null;

  const hit = searchOnce(db, t, a, wantDur);
  if (hit) return hit;
  // 老库兜底：先把归一列补齐（最多一轮），再查一次。**不做递归**，免得补不出值的行把接口挂死。
  if (hydrateNorms(db) > 0) return searchOnce(db, t, a, wantDur);
  return null;
}

function searchOnce(db: Db, t: string, a: string, wantDur: number): LocalHit | null {
  const exact = db
    .prepare(`SELECT path, title, artist, album, duration, norm_title, norm_artist FROM local_index WHERE norm_title = ? AND norm_artist = ? LIMIT 20`)
    .all(t, a) as unknown as Row[];
  if (exact.length) return pick(exact, wantDur);

  // 艺人写法差异（A / A feat. B / A & C）：曲名仍要求精确相等，只放宽艺人；严禁空 norm_artist 退化成 '%%' 乱命中
  const fuzzy = db
    .prepare(
      `SELECT path, title, artist, album, duration, norm_title, norm_artist FROM local_index
        WHERE norm_title = ? AND norm_artist <> '' AND (norm_artist LIKE ? OR ? LIKE '%' || norm_artist || '%') LIMIT 20`
    )
    .all(t, `%${a}%`, a) as unknown as Row[];
  if (fuzzy.length) return pick(fuzzy, wantDur);
  return null;
}

/** 某个本地文件路径是否已在索引里（不再重复命中同一路径） */
export function indexedPath(db: Db, path: string): boolean {
  return !!db.prepare(`SELECT 1 FROM local_index WHERE path = ?`).get(path);
}
