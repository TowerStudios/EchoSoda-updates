/**
 * 音源解析，优先级（对应用户口径）：
 *   1) 本地文件（server.ts 直接短路，不进这里）
 *   2) 库里已有 / 用户绑定的 bvid → 直接解析该 B 站视频
 *   3) B 站阶梯搜索（多数采用）：L1 精确 → L2 宽泛 → L3 简繁归一，
 *      候选先按「正确」验证，再从正确候选里挑播放量最多的一条
 *   4) B 站没有才回退：网易云 + QQ 并发，先通过验证者胜，其余掐断
 *
 * 验证口径（见 match.ts）：曲名需「完全相等 / 互相包含」，时长差在容差内，
 * 艺人匹配加分，伴奏/教学/鬼畜等硬剔除，翻唱/cover/饭拍降权，总分 >= 5 才算「结果正确」。
 *
 * `skipBili=true` 时整条 B 站链路跳过（前端第 2 次自愈重试的 fallback 档）。
 */
import { resolveByBvid, searchBest } from './bili.ts';
import { cleanTitle, matchScore, normForMatch, primaryArtist, querySafeArtist, scoreCandidate } from './match.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

/**
 * 各源直链有效期。
 * B 站 CDN 链接实测约 2 小时失效，这里取 2h - 300s（规格书口径：deadline - 300s 的安全余量）；
 * 网易 / QQ 的试探链接更短，保守按 100 分钟。
 */
const BILI_TTL_MS = 2 * 60 * 60 * 1000 - 300 * 1000;
const STREAM_TTL_MS = 100 * 60 * 1000;

export type AudioSourceKind = 'bili' | 'netease' | 'qq';

export interface ResolvedSource {
  url: string;
  quality: string;
  source: AudioSourceKind;
  bvid: string | null;
  cid: number | null;
  expiresAt: string;
  sourceId?: string | null;
}

export interface TrackInput {
  id: string;
  t: string;
  a: string;
  dur: number;
  /** 目标曲目本身是纯伴奏（tracks.is_instrumental）：放行并优先伴奏候选 */
  inst?: boolean;
}

/* ------------------------------ 基础请求 ------------------------------ */

async function fetchJson(signal: AbortSignal, url: string, referer: string, timeoutMs = 4_500): Promise<any> {
  const res = await fetch(url, { headers: { 'user-agent': UA, referer }, signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as any;
}

function names(list: unknown): string {
  if (!Array.isArray(list)) return '';
  return list
    .map((x: any) => (x && typeof x.name === 'string' ? x.name.trim() : ''))
    .filter(Boolean)
    .join(' / ');
}

/* ------------------------------ B 站路 ------------------------------ */

/**
 * B 站音源：阶梯搜索（searchBest 内部按 L1→L2→L3 下探、打分、提前收手），
 * 命中后解析 bvid → cid → DASH 音频直链。
 */
export async function sourceBili(signal: AbortSignal, t: TrackInput): Promise<ResolvedSource | null> {
  const hit = await searchBest({ t: t.t, a: t.a, dur: t.dur, inst: t.inst }, 3, signal);
  if (!hit) return null;
  const r = await resolveByBvid(hit.bvid, signal);
  // 直链有效期统一按「约 2 小时 − 300s 余量」记，过期前由 ensureStream 自动失效重取
  return {
    url: r.streamUrl,
    quality: r.quality,
    source: 'bili',
    bvid: r.bvid,
    cid: r.cid,
    expiresAt: new Date(Date.now() + BILI_TTL_MS).toISOString(),
    sourceId: r.bvid,
  };
}

/* ------------------------------ 网易云路 ------------------------------ */

/** 免费歌曲能拿 302 → 真实 mp3/m4a；VIP/无版权会 302 到 /404，content-type 变 text/html */
async function neteasePlayableUrl(signal: AbortSignal, songId: string): Promise<string | null> {
  try {
    const res = await fetch(`https://music.163.com/song/media/outer/url?id=${encodeURIComponent(songId)}.mp3`, {
      method: 'HEAD',
      headers: { 'user-agent': UA, referer: 'https://music.163.com/' },
      redirect: 'follow',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
    });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (!/audio\//i.test(ct)) return null;
    return res.url || null;
  } catch {
    return null;
  }
}

export async function sourceNetease(signal: AbortSignal, t: TrackInput): Promise<ResolvedSource | null> {
  const want = normForMatch(t.t);
  if (!want) return null;
  const q = `${cleanTitle(t.t)} ${querySafeArtist(primaryArtist(t.a))}`.trim() || cleanTitle(t.t);
  const j = await fetchJson(
    signal,
    `https://music.163.com/api/search/get/web?csrf_token=&s=${encodeURIComponent(q)}&type=1&offset=0&limit=10&sub=false`,
    'https://music.163.com/'
  );
  const songs: any[] = j?.result?.songs;
  if (!Array.isArray(songs)) return null;
  // 先按匹配分排序，再逐个试能不能拿到可播直链（拿不到就试下一首）
  const ranked = songs
    .map((s: any) => ({
      s,
      score: matchScore(t.t, t.a, t.dur, String(s?.name || ''), names(s.artists), Math.round(Number(s?.duration || 0) / 1000), undefined, { instrumental: t.inst === true, tightDur: true }),
    }))
    .filter((x: { score: number }) => x.score >= 5)
    .sort((a: { score: number }, b: { score: number }) => b.score - a.score);
  for (const { s } of ranked) {
    const url = await neteasePlayableUrl(signal, String(s.id));
    if (!url) continue;
    return { url, quality: '标准', source: 'netease', bvid: null, cid: null, expiresAt: new Date(Date.now() + STREAM_TTL_MS).toISOString() };
  }
  return null;
}

/* ------------------------------ QQ 路 ------------------------------ */

async function qqVkeyBatch(signal: AbortSignal, songmids: string[]): Promise<{ urls: Map<string, string>; sip: string[] }> {
  const guid = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
  const data = {
    req_0: {
      module: 'vkey.GetVkeyServer',
      method: 'CgiGetVkey',
      param: { guid, songmid: songmids, songtype: songmids.map(() => 0), uin: '0', loginflag: 1, platform: '20' },
    },
  };
  const j = await fetchJson(
    signal,
    `https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&data=${encodeURIComponent(JSON.stringify(data))}`,
    'https://y.qq.com/'
  );
  const sip: string[] = Array.isArray(j?.req_0?.data?.sip) ? j.req_0.data.sip : [];
  const infos: any[] = Array.isArray(j?.req_0?.data?.midurlinfo) ? j.req_0.data.midurlinfo : [];
  const urls = new Map<string, string>();
  for (const info of infos) {
    const mid = String(info?.songmid || '');
    const purl = typeof info?.purl === 'string' ? info.purl : '';
    if (mid && purl) urls.set(mid, purl);
  }
  return { urls, sip };
}

async function qqVkey(signal: AbortSignal, songmid: string): Promise<{ purl: string; sip: string[] }> {
  const r = await qqVkeyBatch(signal, [songmid]);
  return { purl: r.urls.get(songmid) || '', sip: r.sip };
}

/** 已知 QQ songmid 直接取 vkey 直链（跳过搜索） */
export async function resolveQQByMid(signal: AbortSignal, songmid: string): Promise<ResolvedSource | null> {
  if (!songmid || signal.aborted) return null;
  try {
    const v = await qqVkey(signal, songmid);
    if (!v.purl) return null;
    const base = v.sip.find((x) => /^https:/.test(x)) || v.sip[0];
    if (!base) return null;
    return {
      url: `${base}${v.purl}`,
      quality: '128K',
      source: 'qq',
      bvid: null,
      cid: null,
      expiresAt: new Date(Date.now() + STREAM_TTL_MS).toISOString(),
      sourceId: songmid,
    };
  } catch {
    return null;
  }
}

export async function sourceQQ(signal: AbortSignal, t: TrackInput): Promise<ResolvedSource | null> {
  const q = `${cleanTitle(t.t)} ${querySafeArtist(primaryArtist(t.a))}`.trim() || cleanTitle(t.t);
  const path = `/soso/fcgi-bin/client_search_cp?w=${encodeURIComponent(q)}&n=10&format=json&p=1&t=0`;
  /**
   * 优先走可用的 shc.y.qq.com（c.y.qq.com 经常 HTTP 500），失败再回退。
   */
  let j: any = null;
  for (const host of ['https://shc.y.qq.com', 'https://c.y.qq.com']) {
    if (signal.aborted) return null;
    try {
      j = await fetchJson(signal, host + path, 'https://y.qq.com/', 4_500);
      break;
    } catch {
      j = null;
    }
  }
  if (!j) return null;
  const list: any[] = j?.data?.song?.list;
  if (!Array.isArray(list)) return null;
  // 把 QQ 副标题（伴奏 / Live / Japanese Ver. 印记）一并送进 scoreCandidate
  const ranked = list
    .map((s: any) => {
      const base = scoreCandidate(
        t.t,
        t.a,
        t.dur,
        {
          title: String(s?.songname || ''),
          artist: names(s.singer),
          duration: Number(s?.interval || 0),
          extra: String(s?.subtitle || ''),
        },
        { instrumental: t.inst === true, tightDur: true }
      );
      return {
        s,
        /**
         * 同名同分时「有专辑」的那条更像母带：QQ / 网易云把节目现场、单曲 cut 挂在
         * 空专辑下（实测「4 Walls (2016尖叫爱奇艺之夜)」专辑为空，时长 204s 与原唱同分）。
         */
        score: base !== null && base >= 5 ? base + (String(s?.albumname || '').trim() ? 1 : 0) : 0,
      };
    })
    .filter((x: { score: number }) => x.score >= 5)
    .sort((a: { score: number }, b: { score: number }) => b.score - a.score);
  // 筛选前 3 首免费完整曲，一次批量 CgiGetVkey 取回全部 purl（3 倍提速）
  const freeMids: string[] = [];
  for (const { s } of ranked) {
    if (freeMids.length >= 3) break;
    const songmid = String(s.songmid || '');
    if (!songmid) continue;
    const payplay = Number(s.pay?.payplay ?? 1);
    if (payplay !== 0) continue;
    freeMids.push(songmid);
  }
  if (!freeMids.length || signal.aborted) return null;
  const batch = await qqVkeyBatch(signal, freeMids);
  const base = batch.sip.find((x) => /^https:/.test(x)) || batch.sip[0];
  if (!base) return null;
  for (const songmid of freeMids) {
    const purl = batch.urls.get(songmid);
    if (!purl) continue;
    return {
      url: `${base}${purl}`,
      quality: '128K',
      source: 'qq',
      bvid: null,
      cid: null,
      expiresAt: new Date(Date.now() + STREAM_TTL_MS).toISOString(),
      sourceId: songmid,
    };
  }
  return null;
}

/* ------------------------------ 并发调度 ------------------------------ */

/** 多任务竞速：先返回「验证通过」结果的赢，其余 abort */
function raceFirst(controller: AbortController, tasks: Array<Promise<ResolvedSource | null>>, labels: string[]): Promise<ResolvedSource> {
  return new Promise<ResolvedSource>((resolve, reject) => {
    let pending = tasks.length;
    let done = false;
    const reasons: string[] = [];
    tasks.forEach((p, i) => {
      p.then((r) => {
          if (done) return;
          if (r) {
            done = true;
            controller.abort();
            resolve(r);
            return;
          }
          reasons.push(`${labels[i]}: 无匹配`);
          if (--pending === 0) {
            done = true;
            reject(new Error(reasons.join('；') || '没有找到可用音源'));
          }
        })
        .catch((err) => {
          if (done) return;
          reasons.push(`${labels[i]}: ${err instanceof Error ? err.message : String(err)}`);
          if (--pending === 0) {
            done = true;
            reject(new Error(reasons.join('；') || '没有找到可用音源'));
          }
        });
    });
  });
}

export interface ResolveOptions {
  /** 跳过 B 站（备用源档：只走网易云 / QQ） */
  skipBili?: boolean;
  /** 库里 / 用户绑定的 bvid：优先按它解析，失败再回到搜索 */
  boundBvid?: string | null;
}

/**
 * 曲目 → 播放直链：
 *   1) 库里 id 自带 bvid（`bili_BV…`）或调用方给了绑定 bvid → 直接解析；
 *   2) 否则 B 站阶梯搜索（skipBili 时跳过）——主流平台收费，B 站是主要来源；
 *   3) B 站没命中才回退：网易云 + QQ 并发竞速，先验证通过者胜。
 */
export async function resolveTrackSource(t: TrackInput, opts: ResolveOptions = {}): Promise<ResolvedSource> {
  const bvidFromId = /^bili_(BV[0-9A-Za-z]+)$/.exec(t.id || '')?.[1];
  const pinned = bvidFromId || (opts.boundBvid && /^BV[0-9A-Za-z]{10}$/.test(opts.boundBvid) ? opts.boundBvid : '');
  let pinnedError = '';
  if (pinned && !opts.skipBili) {
    try {
      const r = await resolveByBvid(pinned);
      return { url: r.streamUrl, quality: r.quality, source: 'bili', bvid: r.bvid, cid: r.cid, expiresAt: r.expiresAt };
    } catch (err) {
      // 绑定的视频被删 / 锁区 / 解析超时：落回正常链路继续找，别把这一首直接判死
      pinnedError = err instanceof Error ? err.message : String(err);
    }
  }

  const controller = new AbortController();
  if (!opts.skipBili) {
    const bili = await sourceBili(controller.signal, t);
    if (bili) return bili;
  }
  const labels = opts.skipBili ? ['netease(备用档)', 'qq(备用档)'] : ['netease', 'qq'];
  try {
    return await raceFirst(controller, [sourceNetease(controller.signal, t), sourceQQ(controller.signal, t)], labels);
  } catch (err) {
    const tail = pinnedError ? `；绑定的 B 站视频 ${pinned} 不可用：${pinnedError}` : '';
    throw new Error(`${err instanceof Error ? err.message : String(err)}${tail}`);
  }
}
