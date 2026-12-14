/**
 * B 站收藏夹导入（规格书增量补丁 · P1 的入口）。
 *
 * 只做一件事：把某个公开收藏夹里的每个视频，连**bvid**一起写成锁定音源曲目，
 * 再落成一张 source='bilibili_fav' 的歌单。之后播放这首歌永远按那个 bvid 出音频流，
 * 不会被「同名搜索」换成别的 Live 版。
 *
 * 接口（B 站公开收藏夹，无需登录）：
 *   GET https://api.bilibili.com/x/v3/fav/folder/info?media_id=…      → 收藏夹标题
 *   GET https://api.bilibili.com/x/v3/fav/resource/list?media_id=…&pn=…&ps=20 → 条目
 */
import type { Db } from './db.ts';
import { tx } from './db.ts';
import { directFetch } from './net.ts';
import { echoHue, nowLocal } from './repo.ts';
import { cleanMetaOf } from './clean.ts';
import { cleanBiliTrack, videoLinkHint } from './bilimeta.ts';
import { detectInstrumental } from './instrumental.ts';
import { detectLanguage } from './langdet.ts';
import { getLock, setLock } from './locks.ts';
import { rebuildTrackTags } from './tagdim.ts';
import {
  claimImportedPlaylist,
  isRemoved,
  setOrigin,
} from './playlistops.ts';

const REFERER = 'https://www.bilibili.com/';

export interface FavMedia {
  bvid: string;
  title: string;
  upper: string;
  duration: number;
  cover: string;
  ctime: number;
  /** 视频已失效（下架/私有）时 fav_state 会变 0 */
  available: boolean;
}

export interface FavFolder {
  mediaId: string;
  title: string;
  total: number;
  items: FavMedia[];
}

/** 收藏夹读不到时抛它：`needLogin` 决定前端要不要弹「需要登录 B 站」 */
export class FavError extends Error {
  needLogin: boolean;
  code: number;
  constructor(message: string, opts: { needLogin?: boolean; code?: number } = {}) {
    super(message);
    this.name = 'FavError';
    this.needLogin = opts.needLogin !== false;
    this.code = opts.code ?? 0;
  }
}

async function getJson<T>(url: string, cookie = ''): Promise<T> {
  const res = await directFetch(url, {
    headers: { referer: REFERER, ...(cookie ? { cookie } : {}) },
    timeoutMs: 12_000,
  });
  if (!res.ok) {
    // 401/403/412：没登录或被风控 —— 让前端弹登录提示
    throw new FavError(`B 站接口 HTTP ${res.status}`, { needLogin: res.status !== 404, code: res.status });
  }
  return (await res.json()) as T;
}

/** 用户可能直接粘收藏夹链接（含 fid/media_id/sid、或 /ml123456 形式），统一取数字 id */
export function parseMediaId(input: string): string {
  const raw = String(input || '').trim();
  if (/^\d+$/.test(raw)) return raw;
  const kv = /(?:^|[?&#/])(?:fid|media_id|sid)=(\d+)/i.exec(raw);
  if (kv) return kv[1];
  const ml = /\/(?:ml|sid|fid)(\d+)(?:[/?#]|$)/i.exec(raw);
  if (ml) return ml[1];
  const tail = /\/(\d{3,})(?:[/?#]|$)/.exec(raw);
  return tail ? tail[1] : '';
}

/**
 * 粘贴的文本属于哪种链接。收藏夹「不好找」的根因就在这里：
 * 用户从 UP 主页复制出来的常常是 `space.bilibili.com/<mid>/favlist`（没带 fid），
 * 那不是某一张收藏夹，而是「这个人的收藏夹列表」。这时不该直接报错，
 * 而要把列表查出来让用户自己点一张。
 */
export type FavLinkKind = 'favlist' | 'space' | 'video' | 'unknown';

export interface FavLink {
  kind: FavLinkKind;
  /** 收藏夹 id（media_id） */
  mediaId: string;
  /** UP 主 / 用户 mid（space 链接才有） */
  mid: string;
  /** 给用户看的原始输入 */
  raw: string;
}

export function parseFavLink(input: string): FavLink {
  const raw = String(input || '').trim();
  if (videoLinkHint(raw)) return { kind: 'video', mediaId: '', mid: '', raw };
  if (/^\d+$/.test(raw)) return { kind: 'favlist', mediaId: raw, mid: '', raw };
  if (!/^https?:\/\//i.test(raw)) return { kind: 'unknown', mediaId: '', mid: '', raw };
  // 明确带 fid / media_id / sid 或 /ml<id> 的才是「某一张收藏夹」
  const explicit =
    (/(?:^|[?&#/])(?:fid|media_id|sid)=(\d+)/i.exec(raw)?.[1] || '') || (/\/(?:ml|sid|fid)(\d+)(?:[/?#]|$)/i.exec(raw)?.[1] || '');
  const mid = /space\.bilibili\.com\/(\d+)/i.exec(raw)?.[1] || '';
  if (explicit) return { kind: 'favlist', mediaId: explicit, mid, raw };
  if (mid && /favlist|\/fav\b/i.test(raw)) return { kind: 'space', mediaId: '', mid, raw };
  const tail = parseMediaId(raw);
  if (tail) return { kind: 'favlist', mediaId: tail, mid, raw };
  return { kind: 'unknown', mediaId: '', mid, raw };
}

export interface FavFolderInfo {
  mediaId: string;
  fid: number | null;
  title: string;
  /** 上游声称的总数 */
  total: number;
  /** 归属 UP 主（收藏夹主人） */
  upper: string;
  upperMid: number | null;
  /** attr=1 表示私密 */
  private: boolean;
}

export interface FavFolderBrief {
  mediaId: string;
  fid: number | null;
  title: string;
  total: number;
  private: boolean;
}

/** 收藏夹元信息（「粘贴链接后先校对一下」用的就是它） */
export async function fetchFolderInfo(mediaId: string, cookie = ''): Promise<FavFolderInfo> {
  const id = parseMediaId(mediaId);
  if (!id) throw new FavError('收藏夹 id 无效（贴收藏夹链接或纯数字 id）', { needLogin: false });
  const j = await getJson<{
    code: number;
    message?: string;
    data?: {
      id?: number;
      fid?: number;
      mid?: number;
      attr?: number;
      title?: string;
      media_count?: number;
      upper?: { mid?: number; name?: string };
    } | null;
  }>(`https://api.bilibili.com/x/v3/fav/folder/info?media_id=${id}`, cookie);
  if (j?.code !== 0) throw new FavError(`${j?.message || '收藏夹信息读取失败'}（code=${j?.code}）`, { code: Number(j?.code) });
  if (!j.data) {
    throw new FavError(
      cookie
        ? '收藏夹不可见：它可能是别人的私密收藏夹，或已被删除。登录的是你本人的账号才能读到自己的私密收藏夹。'
        : '收藏夹不可见：私密收藏夹需要先登录 B 站；若不是你本人账号的收藏夹，登录也读不到。',
      { needLogin: true }
    );
  }
  return {
    mediaId: String(j.data.id ?? id),
    fid: j.data.fid ?? null,
    title: String(j.data.title || `B 站收藏夹 ${id}`),
    total: Number(j.data.media_count || 0),
    upper: String(j.data.upper?.name || ''),
    upperMid: j.data.upper?.mid ?? j.data.mid ?? null,
    private: Number(j.data.attr || 0) === 1,
  };
}

/** 某个用户建的全部收藏夹（space 链接没带 fid 时把它列出来让用户选） */
export async function listUserFavFolders(mid: string, cookie = ''): Promise<{ upper: string; folders: FavFolderBrief[] }> {
  const m = String(mid || '').trim();
  if (!/^\d+$/.test(m)) throw new FavError('这个主页链接里没有用户 id', { needLogin: false });
  const j = await getJson<{
    code: number;
    message?: string;
    data?: {
      count?: number;
      list?: Array<{
        id?: number;
        fid?: number;
        attr?: number;
        title?: string;
        media_count?: number;
        upper?: { mid?: number; name?: string };
      }> | null;
    } | null;
  }>(`https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${m}&web_location=333.1387`, cookie);
  if (j?.code !== 0) {
    throw new FavError(
      `${j?.message || '收藏夹列表读取失败'}（code=${j?.code}）。私密收藏夹要登录你本人的账号才看得到。`,
      { code: Number(j?.code) }
    );
  }
  const list = j.data?.list || [];
  const folders: FavFolderBrief[] = list
    .filter((f) => Number(f?.id || 0) > 0)
    .map((f) => ({
      mediaId: String(f.id),
      fid: f.fid ?? null,
      title: String(f.title || `收藏夹 ${f.id}`),
      total: Number(f.media_count || 0),
      private: Number(f.attr || 0) === 1,
    }));
  return { upper: String(list[0]?.upper?.name || ''), folders };
}

export async function fetchFavorites(mediaId: string, maxPages = 5, cookie = ''): Promise<FavFolder> {
  const id = parseMediaId(mediaId);
  if (!id) throw new FavError('收藏夹 id 无效（贴收藏夹链接或纯数字 id）', { needLogin: false });

  const HINT = cookie
    ? '当前 B 站登录态无权读取这个收藏夹（若不是你本人账号的收藏夹，登录也没用）。'
    : '私密收藏夹需要先登录 B 站；若不是你本人账号的收藏夹，登录也读不到。';

  let title = `B 站收藏夹 ${id}`;
  let total = 0;
  try {
    const info = await getJson<{ code: number; message?: string; data?: { title?: string; media_count?: number } | null }>(
      `https://api.bilibili.com/x/v3/fav/folder/info?media_id=${id}`,
      cookie
    );
    if (info?.code !== 0) throw new FavError(`${info?.message || '收藏夹信息读取失败'}（code=${info?.code}）`, { code: Number(info?.code) });
    if (info.data) {
      title = String(info.data.title || title);
      total = Number(info.data.media_count || 0);
    }
    // data === null：不可见（私密且未授权 / 已删除 / id 不对）
    else {
      throw new FavError(`收藏夹不可见。${HINT}`, { needLogin: true });
    }
  } catch (err) {
    if (err instanceof FavError) throw err;
    throw new FavError(`读取收藏夹失败：${err instanceof Error ? err.message : String(err)}。${HINT}`, { needLogin: true });
  }

  const items: FavMedia[] = [];
  for (let pn = 1; pn <= maxPages; pn++) {
    const j = await getJson<{
      code: number;
      message?: string;
      data?: {
        info?: { title?: string; media_count?: number };
        medias?: Array<{
          bvid?: string;
          title?: string;
          cover?: string;
          duration?: number;
          ctime?: number;
          upper?: { name?: string };
          fav_state?: number;
          attr?: number;
        }>;
        has_more?: boolean;
      } | null;
    }>(`https://api.bilibili.com/x/v3/fav/resource/list?media_id=${id}&pn=${pn}&ps=20&order=mtime&type=0&tid=0&platform=web`, cookie);
    if (j?.code !== 0) throw new FavError(`${j?.message || '收藏夹读取失败'}（code=${j?.code}）${HINT}`, { code: Number(j?.code) });
    if (!j?.data) throw new FavError(`收藏夹内容不可见。${HINT}`, { needLogin: true });
    if (j.data.info?.title) title = String(j.data.info.title);
    if (j.data.info?.media_count) total = Number(j.data.info.media_count);
    const list = j.data.medias || [];
    for (const m of list) {
      const bvid = String(m?.bvid || '');
      if (!/^BV[0-9A-Za-z]{10}$/.test(bvid)) continue;
      items.push({
        bvid,
        title: String(m?.title || '').trim() || bvid,
        upper: String(m?.upper?.name || '').trim() || '未知艺人',
        duration: Math.max(0, Math.round(Number(m?.duration || 0))),
        cover: String(m?.cover || ''),
        ctime: Number(m?.ctime || 0),
        available: (Number(m?.attr || 0) & 9) === 0,
      });
    }
    if (!j.data.has_more) break;
  }
  if (!items.length) {
    throw new FavError(`收藏夹「${title}」里没有可导入的视频（空收藏夹，或全部已失效）。`, { needLogin: false });
  }
  return { mediaId: id, title, total: total || items.length, items };
}
export interface FavImportResult {
  playlistId: number;
  name: string;
  tracks: number;
  added: number;
  reused: number;
  locked: number;
  skipped: number;
  /** 并进了已有的那张歌单（同一个收藏夹重复导入），这次没有新建歌单 */
  merged: boolean;
  /** 你之前从这个歌单移出/删掉过、这次按墓碑跳过没加回来的首数 */
  removedSkipped: number;
  /** 已经在歌单里、这次跳过没重复加的首数 */
  existingSkipped: number;
  /** 认领了库里同名但还没登记上游身份的老歌单 */
  adopted: boolean;
  /** 老曲目里就地改成清洗后曲名/艺人的首数 */
  retitled: number;
}

/**
 * 落库：每首一个新曲目（已存在的同 bvid 曲目复用），并写 source_lock。
 *
 * 同一个收藏夹（media_id 相同）再导一次时**不新建歌单**：上游身份记在
 * `playlist_origin(bilibili_fav, media_id)`，这次并进那张歌单、只追加没有的歌；
 * 用户之前从这个歌单里移出的（`playlist_removals`）保持移出，不加回来。
 */
export function importFavorites(db: Db, folder: FavFolder, opts: { name?: string } = {}): FavImportResult {
  const name = (opts.name || folder.title || `B 站收藏夹`).slice(0, 60);
  const extId = `bili:${folder.mediaId}`;
  const incomingBvids = folder.items.filter((m) => m.available).map((m) => `bili_${m.bvid}`);
  const UNKNOWN_ARTIST = /^(未知艺人|未知歌手|unknown artist|unknown)$/i;

  let added = 0;
  let reused = 0;
  let locked = 0;
  let skipped = 0;
  let removedSkipped = 0;
  let existingSkipped = 0;
  /** 老曲目（洗之前入的库）就地改成清洗后的曲名/艺人 */
  let retitled = 0;
  let plId = 0;
  let claimTitle = name;
  let claimCreated = false;
  let claimAdopted = false;
  const touchedTis: number[] = [];

  tx(db, () => {
    const claim = claimImportedPlaylist(db, {
      source: 'bilibili_fav',
      extId,
      title: name,
      description: `来自 B 站收藏夹 · 音源锁定原视频 · 导入于 ${nowLocal()}`,
      sortIndex: 900,
      probeSize: incomingBvids.length,
      // 老库里「音乐」这种改过名的收藏夹歌单没有上游身份记录：按 bvid 重合度认领它
      probe: (pid) => {
        const ids = new Set(
          (
            db
              .prepare(`SELECT t.id AS id FROM playlist_tracks pt JOIN tracks t ON t.ti = pt.ti WHERE pt.playlist_id = ?`)
              .all(pid) as Array<{ id: string }>
          ).map((r) => r.id)
        );
        let hit = 0;
        for (const b of incomingBvids) if (ids.has(b)) hit += 1;
        return hit;
      },
    });
    plId = claim.playlistId;
    claimTitle = claim.title || name;
    claimCreated = claim.created;
    claimAdopted = claim.adopted;

    const maxPos = Number(
      (
        db.prepare(`SELECT COALESCE(MAX(position), -1) AS n FROM playlist_tracks WHERE playlist_id = ?`).get(plId) as {
          n: number;
        }
      ).n ?? -1
    );
    let position = maxPos + 1;
    let nextTi = Number((db.prepare(`SELECT COALESCE(MAX(ti), -1) + 1 AS n FROM tracks`).get() as { n: number }).n ?? 0);

    const findByBvid = db.prepare(`SELECT ti FROM tracks WHERE id = ? LIMIT 1`);
    const currentOf = db.prepare(`SELECT title, artist, raw_title, local_path FROM tracks WHERE ti = ? LIMIT 1`);
    const findSameClean = db.prepare(
      `SELECT ti, duration, local_path FROM tracks WHERE clean_title = ? AND clean_artist = ? ORDER BY ti LIMIT 1`
    );
    const inPlaylist = db.prepare(
      `SELECT 1 AS x FROM playlist_tracks pt JOIN tracks t ON t.ti = pt.ti WHERE pt.playlist_id = ? AND t.id = ? LIMIT 1`
    );
    const inPlaylistTi = db.prepare(`SELECT 1 AS x FROM playlist_tracks WHERE playlist_id = ? AND ti = ? LIMIT 1`);
    const insertTrack = db.prepare(
      `INSERT INTO tracks (ti, id, title, artist, album, duration, cover, hue, tags_json, hist_only, stream_url, local_path, clean_title, clean_artist, is_instrumental, raw_title, artist_src, language, language_src)
       VALUES (?, ?, ?, ?, '', ?, ?, ?, '[]', 0, NULL, NULL, ?, ?, ?, ?, ?, ?, 'auto')`
    );
    /** 老曲目（洗之前入的库）就地改成清洗后的曲名/艺人，只动自己写过的原始标题 */
    const retitleTrack = db.prepare(
      `UPDATE tracks SET title = ?, artist = ?, clean_title = ?, clean_artist = ?, raw_title = ?, artist_src = ? WHERE ti = ?`
    );
    const addTrack = db.prepare(`INSERT INTO playlist_tracks (playlist_id, position, ti) VALUES (?, ?, ?)`);

    for (const m of folder.items) {
      if (!m.available) {
        skipped += 1;
        continue;
      }
      const rid = `bili_${m.bvid}`;
      const cleaned = cleanBiliTrack(m.title, m.upper);
      if (isRemoved(db, plId, { title: cleaned.title, artist: cleaned.artist, extId: `bili:${m.bvid}` })) {
        removedSkipped += 1;
        continue;
      }
      let ti: number | undefined = (findByBvid.get(rid) as { ti?: number } | undefined)?.ti;
      if (ti !== undefined && inPlaylist.get(plId, rid)) {
        existingSkipped += 1;
        continue;
      }
      const meta = cleanMetaOf(cleaned.title, cleaned.artist);
      let existingLocal = false;
      let mergedForeign = false;
      if (ti !== undefined) {
        const cur = currentOf.get(ti) as { title: string; artist: string; raw_title: string; local_path?: string | null } | undefined;
        existingLocal = Boolean(cur?.local_path);
        if (cur && !cur.raw_title && cur.title === m.title) {
          retitleTrack.run(cleaned.title, cleaned.artist || '未知艺人', meta.cleanTitle, meta.cleanArtist, m.title, cleaned.artistFrom, ti);
          retitled += 1;
          touchedTis.push(ti);
        }
        reused += 1;
      } else {
        // 只有「曲名+明确已知艺人」都非空时才做跨来源合并，避免把两首不同曲都标成「未知艺人」误并到一起
        const canMerge =
          Boolean(meta.cleanTitle) &&
          Boolean(meta.cleanArtist) &&
          !UNKNOWN_ARTIST.test(meta.cleanArtist) &&
          cleaned.artistFrom !== 'unknown';
        const same = canMerge
          ? (findSameClean.get(meta.cleanTitle, meta.cleanArtist) as { ti: number; duration: number; local_path?: string | null } | undefined)
          : undefined;
        if (same && (!same.duration || !m.duration || Math.abs(same.duration - m.duration) <= 45)) {
          ti = same.ti;
          existingLocal = Boolean(same.local_path);
          mergedForeign = true;
          if (inPlaylistTi.get(plId, ti)) {
            existingSkipped += 1;
            continue;
          }
          reused += 1;
        } else {
          const isInst = detectInstrumental({ title: cleaned.title }) ? 1 : 0;
          const lang = detectLanguage({ title: cleaned.title, artist: cleaned.artist || '未知艺人', instrumental: Boolean(isInst) }).lang;
          insertTrack.run(
            nextTi,
            rid,
            cleaned.title,
            cleaned.artist || '未知艺人',
            m.duration || 0,
            m.cover || '',
            echoHue(cleaned.title + cleaned.artist),
            meta.cleanTitle,
            meta.cleanArtist,
            isInst,
            m.title,
            cleaned.artistFrom,
            lang
          );
          ti = nextTi++;
          touchedTis.push(ti);
          added += 1;
        }
      }
      // 保护已有本地文件或其他显式锁定的曲目：合并进已有行时若已有其它锁定/本地路径则不强行改锁
      const curLock = getLock(db, ti);
      const shouldLock = !existingLocal && (!mergedForeign || !curLock);
      if (shouldLock) {
        try {
          setLock(db, { ti, bvid: m.bvid });
          locked += 1;
        } catch {
          /* bvid 不合法（理论上不会）就只当普通曲目 */
        }
      }
      addTrack.run(plId, position++, ti);
    }

    db.prepare(`UPDATE playlists SET updated_at = ? WHERE id = ?`).run(nowLocal(), plId);
    setOrigin(db, plId, 'bilibili_fav', extId, claimTitle);
    db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
      `fav_import:${plId}`,
      JSON.stringify({ mediaId: folder.mediaId, at: nowLocal(), tracks: folder.items.length })
    );
  });

  if (touchedTis.length) {
    try {
      rebuildTrackTags(db, touchedTis);
    } catch {
      /* 派生标签重建失败不影响导入 */
    }
  }

  return {
    playlistId: plId,
    name: claimTitle,
    tracks: folder.items.length,
    added,
    reused,
    locked,
    skipped,
    merged: !claimCreated,
    removedSkipped,
    existingSkipped,
    adopted: claimAdopted,
    retitled,
  };
}
