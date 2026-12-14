/**
 * 「同一首」合并 + 本地优先（用户口径 2026-12-12）
 *
 * 现象：先外部导入（B 站收藏夹 / 在线搜索 / 分享链接），再导入本地文件夹 → 同一首歌在库里
 * 变成两行：外部那行有 bvid / 在线封面，本地那行有 local_path，列表里一首歌两张封面、
 * 点哪个播哪个。反过来先本地后外部也一样会再插一行。
 *
 * 口径：**只要本地有这首歌，就优先用本地的音源和封面**（封面见 covers.pickCover 的内嵌优先）。
 *   · 本地导入（文件夹 / 单文件）时：按 cleanTitle + 主艺人（与播放判定 P0-b 同一套归一，
 *     双命中才算）在库里找已有的那行，找到就把 local_path 补上去 —— 不新增行，
 *     也不动 bvid / 歌单位置 / 喜欢 / 历史（那些是用户已经积累的东西）。
 *   · 外部导入时：同样双命中，但**只在「那行本来就有本地文件」时才复用** ——
 *     否则会把两首同名不同版本的在线曲目硬合成一首（B 站同名翻唱 / 不同编曲很常见）。
 *   · 严禁只按歌名匹配：同名 Live / 伴奏版会把本地文件错配给别的歌（与 localmatch 同一条红线）。
 */
import type { Db } from './db.ts';
import { cleanMetaOf } from './clean.ts';
import { normLocalArtist, normLocalTitle } from './localmatch.ts';

export interface TrackRef {
  ti: number;
  id: string;
  local_path: string | null;
  duration: number;
}

/** 归一化键：清洗后的曲名 + 主艺人。空串（纯符号 / emoji）不参与匹配 */
export function metaKeyOf(title: string, artist: string): string {
  const m = cleanMetaOf(title, artist);
  const t = normLocalTitle(m.cleanTitle);
  const a = normLocalArtist(m.cleanArtist);
  if (!t || !a) return '';
  return `${t}\u0001${a}`;
}

/** 一次导入建一次索引（几千首的库也只查一遍，别在循环里逐条查库） */
export function buildMetaIndex(db: Db): Map<string, TrackRef[]> {
  const rows = db
    .prepare(`SELECT ti, id, title, artist, clean_title, clean_artist, local_path, duration FROM tracks`)
    .all() as Array<{
    ti: number;
    id: string;
    title: string;
    artist: string;
    clean_title: string | null;
    clean_artist: string | null;
    local_path: string | null;
    duration: number;
  }>;
  const index = new Map<string, TrackRef[]>();
  for (const r of rows) {
    // 库里 clean 列可能空着（老数据 / 本地导入不写）→ 现算，不写库（免得导入过程重写几百行）
    const title = r.clean_title || cleanMetaOf(r.title, r.artist).cleanTitle;
    const artist = r.clean_artist || cleanMetaOf(r.title, r.artist).cleanArtist;
    const key = metaKeyOf(title, artist);
    if (!key) continue;
    const ref: TrackRef = { ti: r.ti, id: r.id, local_path: r.local_path || null, duration: Number(r.duration) || 0 };
    const list = index.get(key);
    if (list) list.push(ref);
    else index.set(key, [ref]);
  }
  return index;
}

function closest(rows: TrackRef[], wantDur: number): TrackRef {
  if (!wantDur) return rows[0];
  let best = rows[0];
  let bestD = Number.POSITIVE_INFINITY;
  for (const r of rows) {
    const d = r.duration ? Math.abs(r.duration - wantDur) : 30;
    if (d < bestD) {
      bestD = d;
      best = r;
    }
  }
  return best;
}

/**
 * 找「同一首」应该并到哪一行。
 *   mode='local-import'    本地导入：优先并进**还没有本地文件**的那行（把 local_path 补上）；
 *                          都对不上就随便挑一行（同一首歌不重复建行）
 *   mode='external-import' 外部导入：只在**已有本地文件**的行里挑（保本地音源优先）
 * 找不到返回 null（调用方按原逻辑插新行）。
 */
export function findMergeTarget(
  index: Map<string, TrackRef[]>,
  title: string,
  artist: string,
  wantDur = 0,
  mode: 'local-import' | 'external-import' = 'local-import'
): TrackRef | null {
  const key = metaKeyOf(title, artist);
  if (!key) return null;
  const rows = index.get(key);
  if (!rows || !rows.length) return null;
  if (mode === 'external-import') {
    const local = rows.filter((r) => r.local_path);
    return local.length ? closest(local, wantDur) : null;
  }
  const empty = rows.filter((r) => !r.local_path);
  return closest(empty.length ? empty : rows, wantDur);
}

/** 把本地文件挂到已有曲目上（只在它还没有本地文件时写，绝不覆盖用户已有的绑定） */
export function attachLocalPath(db: Db, ti: number, path: string): boolean {
  const r = db.prepare(`SELECT local_path FROM tracks WHERE ti = ?`).get(ti) as { local_path?: string } | undefined;
  if (!r) return false;
  if (r.local_path && r.local_path.length) return false;
  db.prepare(`UPDATE tracks SET local_path = ? WHERE ti = ?`).run(path, ti);
  return true;
}

/** 外部导入复用本地那行时，把 B 站身份写上去（后续按 bvid 去重 / 锁定 / 取流都靠它） */
export function adoptExternalId(db: Db, ti: number, externalId: string): boolean {
  const r = db.prepare(`SELECT id FROM tracks WHERE ti = ?`).get(ti) as { id?: string } | undefined;
  if (!r) return false;
  if (r.id && r.id.length) return false;
  db.prepare(`UPDATE tracks SET id = ? WHERE ti = ?`).run(externalId, ti);
  return true;
}
