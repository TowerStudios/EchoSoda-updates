/**
 * B 站「我的收藏夹」列表 + 音乐相关度排序。
 *
 * 为什么需要这个：B 站把音乐收藏夹混在一堆收藏夹里（默认收藏夹、教程、剪辑、购物…），
 * 客户端也不便按内容筛。登录后我们手上已经有 Cookie，可以直接：
 *   1) 读账号下**自己建的**和**收藏的**全部收藏夹；
 *   2) 名字像音乐的先给高分（音乐/歌单/BGM/OST/古典/钢琴…）；
 *   3) 名字看不出来的，抽前 20 条视频看**内容像不像歌**（时长 45s~15min + 标题带《》/`曲名 - 艺人`/
 *      视听/MV/无损/Hi-Res 这类特征），算一个「音乐样」比例；
 *   4) 按综合分排序返回，前端把「疑似音乐收藏夹」排在前面并打推荐标记。
 *
 * 名字不一定叫「音乐」也能被认出来 —— 这就是第 3 步存在的意义。
 */
import { fetchFavorites } from './favimport.ts';
import { directFetch } from './net.ts';

const REFERER = 'https://www.bilibili.com/';

export interface FolderBrief {
  mediaId: string;
  fid: number | null;
  title: string;
  count: number;
  private: boolean;
  /** 自己建的（false = 收藏别人的） */
  mine: boolean;
  owner: string;
}

export interface RankedFolder extends FolderBrief {
  /** 0..100，越高越像音乐收藏夹 */
  score: number;
  /** 抽样里「像歌」的比例（-1 = 没抽样） */
  musicRatio: number;
  /** 保留下来的判定理由（前端直接展示，别让用户猜为什么排第一） */
  reasons: string[];
  /** 是否推荐（前端默认勾选/高亮） */
  recommend: boolean;
}

/** 名称特征：命中就基本能确定（音乐 / 歌单 / OST…） */
const NAME_STRONG =
  /音乐|歌单|歌曲|听歌|曲库|bgm|ost|原声|配乐|纯音乐|轻音乐|钢琴曲|playlist|ミュージック/i;
/** 名称特征：像音乐分类（古典、摇滚、K-POP…） */
const NAME_GENRE =
  /纯音乐|轻音乐|古典|钢琴|吉他|摇滚|流行|说唱|民谣|电子|爵士|华语|粤语|闽南|日语|韩语|英文歌|欧美|k-?pop|j-?pop|anime|动漫|游戏原声|vocaloid|初音/i;
/** 名称特征：明显不是音乐（压分，避免「游戏音乐合集」这类以外的误判） */
const NAME_OFF =
  /教程|课程|学习|笔记|考试|会计|编程|前端|后端|python|java|剪辑|素材|摄影|旅游|美食|装修|健身|锻炼|购物|职场|面试|纪录片|直播回放|合集教程|录屏|安装|配置|搭建/i;

/** 单条视频「像不像一首歌」 */
export function musicishItem(title: string, durationSec: number): boolean {
  const t = String(title || '');
  if (!t) return false;
  // 时长：歌一般 45s~15min；超过 20 分钟基本是合集/直播/教程
  const d = Number(durationSec) || 0;
  if (d > 1200) return false;
  const shapeOk = d >= 30;
  const titleOk =
    /《[^》]+》|「[^」]+」/.test(t) ||
    /\s[-–—]\s/.test(t) ||
    /视听|\bmv\b|official|audio|无损|hi-?res|高音质|现场|live|翻唱|伴奏|instrumental|remix|\bdj\b|钢琴|吉他|鼓|纯音乐|钢琴版/i.test(
      t
    );
  return shapeOk && titleOk;
}

/** 纯函数：名称 + 抽样 → 音乐相关度（自检与真实接口共用同一套口径） */
export function scoreFolder(input: {
  title: string;
  count: number;
  /** 抽样视频的 {title,duration}；为空表示没抽样 */
  samples?: Array<{ title: string; duration: number }>;
}): { score: number; musicRatio: number; reasons: string[]; recommend: boolean } {
  const title = String(input.title || '');
  const reasons: string[] = [];
  let score = 0;

  if (NAME_STRONG.test(title)) {
    score += 60;
    reasons.push('名称像音乐收藏夹');
  } else if (NAME_GENRE.test(title)) {
    score += 45;
    reasons.push('名称像音乐分类');
  }
  if (NAME_OFF.test(title)) {
    score -= 45;
    reasons.push('名称像非音乐内容');
  }

  let ratio = -1;
  const samples = input.samples || [];
  if (samples.length) {
    const like = samples.filter((s) => musicishItem(s.title, s.duration)).length;
    ratio = like / samples.length;
    score += Math.round(ratio * 80);
    if (ratio >= 0.6) {
      score += 10;
      reasons.push(`抽了 ${samples.length} 条，${Math.round(ratio * 100)}% 是歌曲形态`);
    } else if (ratio >= 0.3) {
      reasons.push(`抽样 ${Math.round(ratio * 100)}% 像歌曲，混着别的`);
    } else {
      reasons.push(`抽样大多不是歌曲（${Math.round(ratio * 100)}%）`);
    }
  }

  if (input.count <= 0) {
    score -= 30;
    reasons.push('空收藏夹');
  }
  score = Math.max(0, Math.min(100, score));
  return { score, musicRatio: ratio, reasons, recommend: score >= 45 || ratio >= 0.6 };
}

async function biliJson<T>(url: string, cookie: string): Promise<T> {
  const res = await directFetch(url, {
    headers: { referer: REFERER, ...(cookie ? { cookie } : {}) },
    timeoutMs: 12_000,
  });
  if (!res.ok) throw new Error(`B 站接口 HTTP ${res.status}`);
  return (await res.json()) as T;
}

interface RawFolder {
  id?: number;
  fid?: number;
  attr?: number;
  title?: string;
  media_count?: number;
  upper?: { mid?: number; name?: string };
}

function mapFolder(f: RawFolder, mine: boolean): FolderBrief {
  return {
    mediaId: String(f.id || ''),
    fid: f.fid ?? null,
    title: String(f.title || `收藏夹 ${f.id}`),
    count: Number(f.media_count || 0),
    private: Number(f.attr || 0) === 1,
    mine,
    owner: String(f.upper?.name || ''),
  };
}

/** 账号下「自己建的 + 收藏别人的」全部收藏夹（需要登录 Cookie 才看得到私密项） */
export async function listAccountFolders(mid: string, cookie: string): Promise<FolderBrief[]> {
  const m = String(mid || '').trim();
  if (!/^\d+$/.test(m)) throw new Error('账号 mid 无效，重新扫码登录一次');
  const out: FolderBrief[] = [];

  const created = await biliJson<{ code: number; message?: string; data?: { list?: RawFolder[] | null } | null }>(
    `https://api.bilibili.com/x/v3/fav/folder/created/list-all?up_mid=${m}&web_location=333.1387`,
    cookie
  ).catch(() => null);
  for (const f of created?.data?.list || []) {
    const one = mapFolder(f, true);
    if (one.mediaId) out.push(one);
  }

  // 收藏的（别人的）收藏夹：翻页取前 100 张，够用且不打爆接口
  for (let pn = 1; pn <= 5; pn++) {
    const got = await biliJson<{ code: number; data?: { list?: RawFolder[] | null; count?: number } | null }>(
      `https://api.bilibili.com/x/v3/fav/folder/collected/list?up_mid=${m}&pn=${pn}&ps=20&platform=web`,
      cookie
    ).catch(() => null);
    const list = got?.data?.list || [];
    for (const f of list) {
      const one = mapFolder(f, false);
      if (one.mediaId) out.push(one);
    }
    if (list.length < 20) break;
  }

  // 去重（同一个收藏夹可能在两个列表里）
  const seen = new Set<string>();
  return out.filter((f) => (seen.has(f.mediaId) ? false : (seen.add(f.mediaId), true)));
}

/** 抽样一个收藏夹的前 20 条，只看「像不像歌」 */
async function probeFolder(mediaId: string, cookie: string): Promise<Array<{ title: string; duration: number }>> {
  const folder = await fetchFavorites(mediaId, 1, cookie);
  return folder.items.slice(0, 20).map((m) => ({ title: m.title, duration: m.duration }));
}

/** 结果缓存：同一个账号 5 分钟内重复打开登录窗不再重扫一遍（探测 20 张收藏夹要好几秒） */
const cache = new Map<string, { at: number; data: RankedFolder[] }>();
const CACHE_MS = 5 * 60 * 1000;

export interface RankedResult {
  folders: RankedFolder[];
  /** 实际抽样探测了几张 */
  probed: number;
  /** 推荐的那一张（前端默认高亮它） */
  suggested: string | null;
}

/**
 * 列出并排序。`probe=false` 时只用名称判定（快，但认不出「Vocaloid 精选」这种）。
 * 名称已经命中的收藏夹不再抽样，省请求。
 */
export async function rankAccountFolders(
  mid: string,
  cookie: string,
  opts: { probe?: boolean; maxProbe?: number } = {}
): Promise<RankedResult> {
  const probe = opts.probe !== false;
  const maxProbe = Math.min(Math.max(opts.maxProbe ?? 20, 0), 40);
  const key = `${mid}|${probe ? 'probe' : 'name'}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) {
    return {
      folders: hit.data,
      probed: 0,
      suggested:
        hit.data.find((f) => NAME_STRONG.test(f.title) && f.count > 0)?.mediaId ??
        hit.data.find((f) => f.recommend)?.mediaId ??
        null,
    };
  }

  const briefs = await listAccountFolders(mid, cookie);
  const results: RankedFolder[] = [];
  let probed = 0;

  // 先按名称打一遍分：名称已经很确定的（强命中或明确不是音乐）不再抽样
  const needProbe: FolderBrief[] = [];
  for (const b of briefs) {
    const base = scoreFolder({ title: b.title, count: b.count });
    const nameDecided = NAME_STRONG.test(b.title) || NAME_OFF.test(b.title) || b.count <= 0;
    if (!probe || nameDecided || probed >= maxProbe) {
      results.push({ ...b, ...base });
    } else {
      needProbe.push(b);
    }
  }

  // 抽样：并发 5，超出 maxProbe 的收藏夹按名称打分直接保留（不再静默丢弃！）
  const queue = needProbe.slice(0, maxProbe);
  for (const extra of needProbe.slice(maxProbe)) {
    results.push({ ...extra, ...scoreFolder({ title: extra.title, count: extra.count }) });
  }
  const CONCURRENCY = 5;
  for (let i = 0; i < queue.length; i += CONCURRENCY) {
    const batch = queue.slice(i, i + CONCURRENCY);
    const got = await Promise.all(
      batch.map(async (b) => {
        try {
          const samples = await probeFolder(b.mediaId, cookie);
          return { b, samples };
        } catch {
          return { b, samples: [] as Array<{ title: string; duration: number }> };
        }
      })
    );
    for (const g of got) {
      if (g.samples.length) probed += 1;
      results.push({ ...g.b, ...scoreFolder({ title: g.b.title, count: g.b.count, samples: g.samples }) });
    }
  }

  results.sort((a, b) => b.score - a.score || b.count - a.count);
  cache.set(key, { at: Date.now(), data: results });
  /**
   * 默认推荐哪一张：优先「名字里就有音乐」的（用户心里的「音乐」收藏夹就是这个），
   * 没有才退回分数最高的疑似项 —— 别把「练钢琴 84% 像歌」排到用户真正的「音乐」前面当默认。
   */
  const suggested =
    results.find((f) => NAME_STRONG.test(f.title) && f.count > 0)?.mediaId ??
    results.find((f) => f.recommend)?.mediaId ??
    null;
  return { folders: results, probed, suggested };
}

/** 清缓存（导入完成后调一次，让下次打开拿到最新首数） */
export function clearFolderCache(): void {
  cache.clear();
}
