/**
 * 外部歌单导入：网易云 / QQ 音乐的分享链接 → 新歌单。
 *
 * 只接受这两家的「歌单」链接（单曲、专辑、电台一律拒绝，不做范围外的猜测）。
 * 解析走公开的歌单详情接口，不登录、不接管用户账号：
 *   网易云  https://music.163.com/api/v6/playlist/detail?id=<id>
 *   QQ 音乐 https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg?disstid=<id>
 * 拿到的曲子按「曲名 + 艺人」跟本机曲库对：命中就复用原来的 ti，没命中就新登记一条
 * （没有音源时播放会走 B 站搜索解析，和曲库里其它无 bvid 的曲目同一套逻辑）。
 */
import type { Db } from './db.ts';
import { tx } from './db.ts';
import { echoHue, nowLocal } from './repo.ts';
import { cleanMetaOf } from './clean.ts';
import { detectInstrumental } from './instrumental.ts';
import { detectLanguage } from './langdet.ts';
import { rebuildTrackTags } from './tagdim.ts';
import {
  bindSingleSourceInPlaylist,
  claimImportedPlaylist,
  isRemoved,
  libraryTiIndex,
  playlistKeyIndex,
  setOrigin,
  songKeyOf,
  sourceRankOf,
} from './playlistops.ts';
import { buildMetaIndex, findMergeTarget, metaKeyOf } from './trackmerge.ts';

export type ShareProvider = 'netease' | 'qq';

export interface SharedSong {
  title: string;
  artist: string;
  album: string;
  /** 秒 */
  duration: number;
  /** 这首歌自己的专辑封面（上游给的话）。为空才退回歌单封面 */
  cover?: string;
}

export interface SharedPlaylist {
  provider: ShareProvider;
  id: string;
  name: string;
  cover: string;
  songs: SharedSong[];
  /** 上游一共给了多少首（可能因为分页只取到一部分） */
  total: number;
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const SHORT_HOSTS = ['163cn.tv', 'u.y.qq.com', 'c6.y.qq.com', 'c.y.qq.com'];

/** 从粘贴的一段分享文案里抠出第一个 http(s) 链接 */
export function pickUrl(text: string): string {
  const m = /https?:\/\/[^\s，。、"'）)】]+/i.exec(text || '');
  return m ? m[0] : '';
}

interface ParsedLink {
  provider: ShareProvider;
  id: string;
}

/** 「链接 → 平台 + 歌单 id」；认不出就抛错（不做模糊匹配） */
export function parseShareLink(raw: string): ParsedLink {
  let s = (raw || '').trim();
  if (!s) throw new Error('请先粘贴歌单分享链接');
  // 纯数字：让用户只贴了 id，按长度分不清是哪家，直接要求贴链接
  if (/^\d+$/.test(s)) throw new Error('只认完整分享链接（网易云 / QQ 音乐），不要只贴数字 id');

  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error('这段文本里没有可识别的链接');
  }
  const host = u.hostname.toLowerCase();
  const path = u.pathname + u.search;

  if (host.includes('music.163.com')) {
    const id = u.searchParams.get('id') || /playlist\/(\d+)/.exec(path)?.[1] || '';
    if (!id) throw new Error('网易云链接里没有歌单 id（这首可能是单曲或专辑，只支持歌单）');
    if (/\/song\b|\/album\b|\/djradio\b/.test(path)) throw new Error('只支持网易云「歌单」链接，不支持单曲/专辑/电台');
    return { provider: 'netease', id };
  }
  if (host.includes('qq.com')) {
    const id =
      u.searchParams.get('id') ||
      u.searchParams.get('disstid') ||
      /\/playlist\/(\d+)/.exec(path)?.[1] ||
      /\/taoge\/(\d+)/.exec(path)?.[1] ||
      '';
    if (!id) throw new Error('QQ 音乐链接里没有歌单 id（只支持「歌单」分享链接）');
    return { provider: 'qq', id };
  }
  throw new Error('只支持网易云音乐或 QQ 音乐的歌单链接');
}

/** 短链（163cn.tv / u.y.qq.com）先跟一次跳转，拿到真实链接 */
export async function expandShortLink(link: string): Promise<string> {
  let host = '';
  try {
    host = new URL(link).hostname.toLowerCase();
  } catch {
    return link;
  }
  if (!SHORT_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) return link;
  try {
    const res = await fetch(link, { headers: { 'user-agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(10_000) });
    return res.url || link;
  } catch {
    return link;
  }
}

async function getJson(url: string, referer: string, cookie = ''): Promise<any> {
  const res = await fetch(url, {
    headers: {
      'user-agent': UA,
      referer,
      accept: 'application/json,text/plain,*/*',
      ...(cookie ? { cookie } : {}),
    },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`上游接口 ${res.status}`);
  const text = await res.text();
  // 有些接口会带 JSONP 外壳或前置 BOM：只在这两种情况下才剥壳，
  // 别对普通 JSON 做「去掉第一个 ( 之前的东西」——歌名里出现半角括号会把正文剪掉
  let body = text.replace(/^\uFEFF/, '').trim();
  if (!body.startsWith('{') && !body.startsWith('[')) {
    const m = /^[^(]*\(([\s\S]*)\)\s*;?\s*$/.exec(body);
    if (m) body = m[1];
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new Error('上游返回的不是 JSON（接口可能被反爬拦截）');
  }
}

function clean(v: unknown, max = 200): string {
  return String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function songOfNetease(r: any): SharedSong {
  return {
    title: clean(r?.name) || '未知曲目',
    artist: clean((r?.ar || r?.artists || []).map((a: any) => a?.name).filter(Boolean).join('、')) || '未知艺人',
    album: clean(r?.al?.name ?? r?.album?.name ?? ''),
    duration: Math.round(((r?.dt ?? r?.duration ?? 0) as number) / 1000),
    // 单曲自己的专辑封面：以前这里没有，整张歌单的曲目都用了歌单封面，
    // 结果两张不同歌单的封面看起来一模一样（2026-12-12 用户报的 bug）
    cover: clean(r?.al?.picUrl ?? r?.album?.picUrl ?? '', 400),
  };
}

/**
 * 网易云歌单详情。
 *
 * `cookie` 只有「登录后的自有歌单」才需要（私密歌单只有本人读得到）；
 * 大于 1000 首的歌单详情只给前 1000 首，剩下的按 `track/all` 分页补齐，
 * 补齐后按上游 `trackIds` 的顺序排回来（顺序变了歌单就乱了）。
 */
async function fetchNetease(id: string, cookie = ''): Promise<SharedPlaylist> {
  const json = await getJson(
    `https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(id)}&n=1000&s=0`,
    'https://music.163.com/',
    cookie
  );
  const pl = json?.playlist ?? json?.result;
  if (!pl) throw new Error(json?.message || '网易云没有返回这个歌单（可能已删除或私有）');

  let rows: any[] = Array.isArray(pl.tracks) ? pl.tracks : [];
  const want = Number(pl.trackCount ?? rows.length) || rows.length;
  const trackIds: number[] = Array.isArray(pl.trackIds) ? pl.trackIds.map((x: any) => Number(x?.id ?? x)) : [];
  if (want > rows.length && trackIds.length && cookie) {
    const byId = new Map<number, any>();
    for (const r of rows) if (r?.id) byId.set(Number(r.id), r);
    /** 上限 3000 首：再多也不是「歌单」了，别把一次导入拖成几分钟 */
    const cap = Math.min(trackIds.length, 3000);
    for (let offset = 0; offset < cap; offset += 500) {
      const page = await getJson(
        `https://music.163.com/api/v6/playlist/track/all?id=${encodeURIComponent(id)}&limit=500&offset=${offset}&n=500`,
        'https://music.163.com/',
        cookie
      ).catch(() => null);
      const songs: any[] = Array.isArray(page?.songs) ? page.songs : [];
      if (!songs.length) break;
      for (const s of songs) if (s?.id) byId.set(Number(s.id), s);
    }
    if (byId.size > rows.length) rows = trackIds.map((tid) => byId.get(tid)).filter(Boolean);
  }

  const songs: SharedSong[] = rows.map(songOfNetease);
  return {
    provider: 'netease',
    id,
    name: clean(pl.name, 80) || `网易云歌单 ${id}`,
    cover: clean(pl.coverImgUrl ?? pl.picUrl ?? '', 400),
    songs,
    total: want || songs.length,
  };
}

/** 登录后从「我的歌单」里导某一张：带上 Cookie，私密歌单也读得到 */
export async function resolveNeteasePlaylist(id: string, cookie = ''): Promise<SharedPlaylist> {
  return fetchNetease(id, cookie);
}

/**
 * QQ 音乐：老的 fcg_ucc_getcdinfo_byids_cp 现在会回 "check privacy error!"，
 * 换成他们的新版 musicu 网关（music.srfDissInfo.aiDissInfo / uniform_get_Dissinfo）。
 * 一次就能拿到 1000 首以内，够用。
 */
async function fetchQq(id: string): Promise<SharedPlaylist> {
  const payload = {
    comm: { ct: 24, cv: 0 },
    req: {
      module: 'music.srfDissInfo.aiDissInfo',
      method: 'uniform_get_Dissinfo',
      param: { disstid: Number(id), enc_host_uin: '', tag: 1, userinfo: 1, song_begin: 0, song_num: 1000 },
    },
  };
  const res = await fetch('https://u.y.qq.com/cgi-bin/musicu.fcg', {
    method: 'POST',
    headers: { 'user-agent': UA, referer: 'https://y.qq.com/', 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`上游接口 ${res.status}`);
  let json: any;
  try {
    json = JSON.parse((await res.text()).replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('上游返回的不是 JSON（接口可能被反爬拦截）');
  }
  const data = json?.req?.data;
  const dir = data?.dirinfo;
  if (!dir) throw new Error('QQ 音乐没有返回这个歌单（可能已删除或私有）');
  const rows: any[] = data.songlist || [];
  const songs: SharedSong[] = rows.map((r) => {
    const albumMid = String(r.album?.mid || '').trim();
    return {
      title: clean(r.name ?? r.title) || '未知曲目',
      artist: clean((r.singer || []).map((a: any) => a?.name).filter(Boolean).join('、')) || '未知艺人',
      album: clean(r.album?.name ?? ''),
      duration: Number(r.interval ?? 0) || 0,
      cover: albumMid ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg` : '',
    };
  });
  return {
    provider: 'qq',
    id,
    name: clean(dir.title, 80) || `QQ 音乐歌单 ${id}`,
    cover: clean(dir.picurl ?? '', 400),
    songs,
    total: Number(dir.songnum ?? songs.length) || songs.length,
  };
}

/** 解析一个分享链接（含短链跳转）→ 歌单详情 */
export async function resolveShared(text: string): Promise<SharedPlaylist> {
  const url = await expandShortLink(pickUrl(text));
  if (!url) throw new Error('这段文本里没有链接');
  const link = parseShareLink(url);
  return link.provider === 'netease' ? fetchNetease(link.id) : fetchQq(link.id);
}

export interface ImportSharedResult {
  id: number;
  name: string;
  provider: ShareProvider;
  tracks: number;
  added: number;
  reused: number;
  total: number;
  /** 并进了已有的那张歌单（同一个上游歌单重复导入），没有新建 */
  merged: boolean;
  /** 你之前从这个歌单移出/删掉过、这次按墓碑跳过没加回来的首数 */
  removedSkipped: number;
  /** 已经在歌单里、这次跳过没重复加的首数 */
  existingSkipped: number;
  /** 歌单里原有的是无锚点副本，已换成曲库里带锚点的那条 */
  upgraded: number;
  /** 认领了库里同名但还没登记上游身份的老歌单 */
  adopted: boolean;
  /** 旧数据里「整张歌单共用歌单封面」的曲目，这次换成了各自的专辑封面 */
  coversFixed: number;
}

/**
 * 歌单详情 → 本机歌单（曲目按「曲名+艺人」复用已有 ti，同键多条时优先带锚点的那条）。
 *
 * 同一个上游歌单（provider + 歌单 id）再导一次时**不新建歌单**：并进那张歌单，
 * 只追加没有的歌；用户移出过的（墓碑）保持移出。
 */
export function importShared(db: Db, pl: SharedPlaylist): ImportSharedResult {
  if (!pl.songs.length) throw new Error('这个歌单是空的，没有可导入的曲目');

  const extId = `${pl.provider}:${pl.id}`;
  const incomingKeys = new Set(pl.songs.map((s) => songKeyOf(s.title, s.artist)));

  let pid = 0;
  let claimTitle = pl.name;
  let claimCreated = false;
  let claimAdopted = false;
  let added = 0;
  let reused = 0;
  let removedSkipped = 0;
  let existingSkipped = 0;
  let upgraded = 0;
  let coversFixed = 0;
  const addedTis: number[] = [];

  const coverOf = (s: SharedSong): string => (s.cover && s.cover.trim()) || pl.cover || '';

  const fixCover = (ti: number, s: SharedSong): void => {
    const single = (s.cover || '').trim();
    if (!single) return;
    const cur = db.prepare(`SELECT cover FROM tracks WHERE ti = ?`).get(ti) as { cover?: string } | undefined;
    const curCover = (cur?.cover || '').trim();
    if (!curCover || curCover === (pl.cover || '').trim()) {
      if (curCover === single) return;
      db.prepare(`UPDATE tracks SET cover = ? WHERE ti = ?`).run(single, ti);
      coversFixed += 1;
    }
  };

  tx(db, () => {
    const byKey = libraryTiIndex(db);
    const metaIndex = buildMetaIndex(db);
    const claim = claimImportedPlaylist(db, {
      source: pl.provider,
      extId,
      title: pl.name,
      description: `来自${pl.provider === 'netease' ? '网易云音乐' : 'QQ 音乐'} · 歌单 ${pl.id}（共 ${pl.total} 首）\n导入于 ${nowLocal()}`,
      probeSize: incomingKeys.size,
      probe: (candPid) => {
        const have = playlistKeyIndex(db, candPid);
        let hit = 0;
        for (const k of incomingKeys) if (have.has(k)) hit += 1;
        return hit;
      },
    });
    pid = claim.playlistId;
    claimTitle = claim.title || pl.name;
    claimCreated = claim.created;
    claimAdopted = claim.adopted;
    const inPlaylist = playlistKeyIndex(db, pid);

    let nextTi = Number(
      (db.prepare(`SELECT COALESCE(MAX(ti), -1) + 1 AS n FROM tracks`).get() as { n: number }).n ?? 0
    );
    const insTrack = db.prepare(
      `INSERT INTO tracks (ti, id, title, artist, album, duration, cover, hue, tags_json, hist_only, stream_url, is_instrumental, clean_title, clean_artist, artist_src, language, language_src)
       VALUES (?, '', ?, ?, ?, ?, ?, ?, '[]', 0, NULL, ?, ?, ?, 'platform', ?, 'auto')`
    );

    for (const s of pl.songs) {
      const key = songKeyOf(s.title, s.artist);
      if (isRemoved(db, pid, { title: s.title, artist: s.artist })) {
        removedSkipped++;
        continue;
      }
      const cur = inPlaylist.get(key);
      const hit = byKey.get(key);
      if (cur !== undefined) {
        if (hit !== undefined && sourceRankOf(db, hit) > sourceRankOf(db, cur)) {
          db.prepare(`UPDATE playlist_tracks SET ti = ? WHERE playlist_id = ? AND ti = ?`).run(hit, pid, cur);
          inPlaylist.set(key, hit);
          upgraded++;
          fixCover(hit, s);
        } else {
          fixCover(cur, s);
          existingSkipped++;
        }
        continue;
      }
      if (hit !== undefined) {
        const res = bindSingleSourceInPlaylist(db, pid, hit);
        inPlaylist.set(key, res.ti);
        if (res.upgraded) upgraded++;
        else if (res.deduped) existingSkipped++;
        else reused++;
        fixCover(res.ti, s);
        continue;
      }
      const merged = findMergeTarget(metaIndex, s.title, s.artist, s.duration, 'external-import');
      if (merged) {
        const res = bindSingleSourceInPlaylist(db, pid, merged.ti);
        inPlaylist.set(key, res.ti);
        byKey.set(key, res.ti);
        if (res.upgraded) upgraded++;
        else if (res.deduped) existingSkipped++;
        else reused++;
        fixCover(res.ti, s);
        continue;
      }
      const isInst = detectInstrumental({ title: s.title }) ? 1 : 0;
      const cm = cleanMetaOf(s.title, s.artist);
      const lang = detectLanguage({ title: s.title, artist: s.artist, instrumental: Boolean(isInst) }).lang;
      insTrack.run(
        nextTi,
        s.title,
        s.artist,
        s.album,
        s.duration > 0 ? s.duration : 0,
        coverOf(s),
        echoHue(s.title + s.artist),
        isInst,
        cm.cleanTitle,
        cm.cleanArtist,
        lang
      );
      const res = bindSingleSourceInPlaylist(db, pid, nextTi);
      byKey.set(key, nextTi);
      inPlaylist.set(key, res.ti);
      const mk = metaKeyOf(s.title, s.artist);
      if (mk) {
        const arr = metaIndex.get(mk) ?? [];
        arr.push({ ti: nextTi, id: '', local_path: null, duration: s.duration > 0 ? s.duration : 0 });
        metaIndex.set(mk, arr);
      }
      addedTis.push(nextTi);
      nextTi++;
      if (res.deduped) existingSkipped++;
      else added++;
    }
    db.prepare(`UPDATE playlists SET updated_at = ? WHERE id = ?`).run(nowLocal(), pid);
    setOrigin(db, pid, pl.provider, extId, claimTitle);
  });

  if (addedTis.length) {
    try {
      rebuildTrackTags(db, addedTis);
    } catch {
      /* 派生标签重建失败不影响导入 */
    }
  }

  return {
    id: pid,
    name: claimTitle,
    provider: pl.provider,
    tracks: added + reused,
    added,
    reused,
    total: pl.total,
    merged: !claimCreated,
    removedSkipped,
    existingSkipped,
    upgraded,
    adopted: claimAdopted,
    coversFixed,
  };
}
