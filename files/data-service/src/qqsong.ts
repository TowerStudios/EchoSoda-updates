/**
 * 平台权威语种：QQ 音乐 `music.pf_song_detail_svr / get_song_detail_yqq` 的 `track_info.language` 字段。
 *
 * 事实基线（2026-12-11 实测 24 首已知语种曲目反推，见 HANDOFF 第 45 节）：
 *   QQ language：0 国语 / 1 粤语 / 2 闽南语等方言 / 3 日语 / 4 韩语 / 5 英语 / 6 小语种 / 9 纯音乐
 *   网易云：搜索（type=1/100）、歌曲详情 `/api/song/detail`、艺人详情 `/api/artist/<id>`
 *          **都没有语种或地区字段**（字段清单可复现）——所以权威语种只能从 QQ 拿。
 *
 * 两次请求：QQ 关键词搜索拿 songmid → musicu.fcg 曲目详情拿 language。结果按
 * 「曲名+艺人」缓存在 meta 表 30 天（语种不会变，缓存久一点省流量）。
 *
 * 宁可返回 null 也绝不猜错歌：命中要求「曲名一致 + 艺人一致 + 时长相差 ≤8s」，
 * 只有标题精确一致且我们没有可用艺人名时才放宽艺人项（搬运号/未知艺人场景）。
 */
import type { Db } from './db.ts';
import { applyLanguage, languageFromQqCode, normalizeLanguage, type TrackLanguage } from './langdet.ts';
import { normForMatch, primaryArtist } from './match.ts';
import { searchQQ } from './musicsearch.ts';

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const CACHE_TTL_MS = 30 * 24 * 3600 * 1000;
const UNKNOWN_ARTIST = /^(未知艺人|未知歌手|未知作者|未知|群星|佚名|unknown(\s*artist)?|various\s*artists?)$/i;

export interface QqLangResult {
  /** QQ 限流（subcode -10003）：这一批要停，别把「被限流」当成「平台没给语种」 */
  limited?: boolean;
  /** 平台给的语种；平台没给（编码不认识 / 没命中）就是 null */
  lang: TrackLanguage | null;
  /** 原始 language 编码，便于核对 */
  code: number | null;
  /** 命中的平台曲目，用于「校对」里显示来源 */
  hit: { title: string; artist: string } | null;
  fromCache: boolean;
}

function cacheGet(db: Db, key: string): QqLangResult | undefined {
  const row = db.prepare(`SELECT value FROM meta WHERE key = ?`).get(key) as { value?: string } | undefined;
  if (!row?.value) return undefined;
  try {
    const parsed = JSON.parse(row.value) as { at: number; v: QqLangResult };
    if (Date.now() - parsed.at > CACHE_TTL_MS) return undefined;
    return { ...parsed.v, fromCache: true };
  } catch {
    return undefined;
  }
}

function cachePut(db: Db, key: string, v: QqLangResult): void {
  db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
    key,
    JSON.stringify({ at: Date.now(), v: { ...v, fromCache: false } })
  );
}

async function fetchJson(url: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(url, {
    ...init,
    headers: { 'user-agent': UA, referer: 'https://y.qq.com/', 'content-type': 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as any;
}

/** 曲目详情：只要 language 一个字段，别的不要 */
async function qqTrackLanguage(songmid: string): Promise<{ code: number | null } & Record<string, unknown>> {
  const j = await fetchJson('https://u.y.qq.com/cgi-bin/musicu.fcg?format=json', {
    method: 'POST',
    body: JSON.stringify({
      comm: { ct: 24, cv: 0 },
      req: { module: 'music.pf_song_detail_svr', method: 'get_song_detail_yqq', param: { song_type: 0, song_mid: songmid } },
    }),
  });
  const info = j?.req?.data?.track_info;
  const code = Number(info?.language);
  return { code: Number.isFinite(code) ? code : null };
}

/**
 * 版本印记：平台命中带「日语版 / 韩语版 / 中文版 / 纯伴奏」这类**换声轨**的标记、
 * 而我们这条标题里没有，说明命中的是另一条声轨（`HARU HARU` 会被匹配到 BIGBANG 的
 * `Haru Haru (Japanese Version)`、`咆哮` 会被匹配到 `Growl (Chinese Ver.)`，语种就跟着错了）。
 * 这种一律不采信。
 *
 * Live / Remix / 翻唱 / 变速这些**不改语种**的版本，不在这里拦——它们多半还是同一语言，
 * 拦掉反而丢掉本来能拿到的正确语种。
 */
/** 归一：小写、只留字母数字与汉字，用来比「括号里的版本说明是不是同一条」 */
function normSeg(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/[^\p{Script=Han}0-9a-z]+/gu, '');
}

/** 括号里的「版本说明」段（`(Japanese Version)` / `（伴奏版）` / `(EXO-M Ver.)` / `【进击的巨人】` 不算） */
function versionSegments(text: string): string[] {
  const out: string[] = [];
  const re = /[（(\[]([^)）\]]*)[)）\]]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(text || '')))) {
    const raw = m[1] || '';
    if (!/\bver\b|version|版|inst\b|instrumental|karaoke|off\s*vocal|伴奏|カラオケ/i.test(raw)) continue;
    const seg = normSeg(raw);
    if (seg) out.push(seg);
  }
  return out;
}

/**
 * 语种版标记（标题里不带括号也会出现：`日文` / `Japanese`）。
 * 命中这种就是另一条声轨，语种必然不同。
 */
const LANG_MARKERS = [
  /japanese|日本語|日语|日文/i,
  /korean|韓国|韩语|韩文/i,
  /chinese|中文版|国语版|華語版|华语版/i,
  /english\s*(ver|version)|英语版|英文版/i,
  /instrumental|off\s*vocal|伴奏|カラオケ/i,
];

function langMarks(text: string): Set<number> {
  const out = new Set<number>();
  LANG_MARKERS.forEach((re, i) => {
    if (re.test(text || '')) out.add(i);
  });
  return out;
}

/**
 * 平台命中是不是**另一个版本**（另一个声轨）。
 *
 *   `HARU HARU`  → 命中 `Haru Haru (一天一天) (Japanese Version)`  → 日语版，拒
 *   `咆哮 / EXO` → 命中 `咆哮 (Growl) (EXO-M Ver.)`                → EXO-M 中文版，拒
 *   `Last Dance` → 命中 `Last Dance (Live)`                       → Live 不改语种，收
 *
 * 判据两条：① 命中带我们标题里没有的语种版标记；② 命中括号里有「版本」说明段而我们的没有。
 * 宁可判「不知道」（保留规则判定），也不要把另一条声轨的语种抄过来。
 */
function otherVersion(ourTitle: string, hitTitle: string): boolean {
  const ours = langMarks(ourTitle);
  for (const m of langMarks(hitTitle)) if (!ours.has(m)) return true;
  const ourSegs = new Set(versionSegments(ourTitle));
  for (const seg of versionSegments(hitTitle)) if (!ourSegs.has(seg)) return true;
  return false;
}

/** 「同一首歌」判定（比 matchScore 更保守：语种判错不如不给） */
function sameSong(
  title: string,
  artist: string,
  duration: number,
  hit: { title: string; artist: string; duration: number }
): { how: 'exact' | 'fuzzy'; versionPenalty: boolean } | null {
  const want = normForMatch(title);
  const got = normForMatch(hit.title);
  if (!want || !got) return null;
  const durOk = !duration || !hit.duration || Math.abs(duration - hit.duration) <= 8;
  if (!durOk) return null;
  const versionPenalty = otherVersion(title, hit.title);
  const artistKnown = !!artist && !UNKNOWN_ARTIST.test(artist.trim());
  const a = normForMatch(primaryArtist(artist));
  const ca = normForMatch(hit.artist);
  const artistHit = !!a && !!ca && (ca.includes(a) || a.includes(ca));
  if (want === got) {
    // 必须艺人吻合（或己方无可用艺人名），绝不能因为对方带了 versionPenalty 就接受错误艺人
    if (artistHit) return { how: 'exact', versionPenalty };
    if (!artistKnown) return { how: 'exact', versionPenalty };
    return null;
  }
  if ((got.includes(want) || want.includes(got)) && artistHit) return { how: 'fuzzy', versionPenalty };
  return null;
}

/**
 * 查一首曲目的平台语种（QQ）。
 * @param duration 我们这边的时长（秒）；没有就传 0（命中判定会自动放宽时长项）
 */
export async function qqLanguageOf(
  db: Db,
  title: string,
  artist: string,
  duration = 0,
  /** 我们这条的现有判定（带版本印记的命中只在「印证」它时才放行） */
  currentLanguage?: string | null
): Promise<QqLangResult> {
  const key = `pi:qqsonglang:${normForMatch(title)}|${normForMatch(artist)}`;
  const cached = cacheGet(db, key);
  if (cached) return cached;

  const out: QqLangResult = { lang: null, code: null, hit: null, fromCache: false };
  try {
    const q = `${title} ${artist && !UNKNOWN_ARTIST.test(artist.trim()) ? artist : ''}`.trim() || title;
    const hits = await searchQQ(q, 8);
    interface Cand {
      hit: (typeof hits)[number];
      how: 'exact' | 'fuzzy';
      versionPenalty: boolean;
      durDelta: number;
    }
    let best: Cand | null = null;
    for (const h of hits) {
      const m = sameSong(title, artist, duration, { title: h.title, artist: h.artist, duration: h.duration });
      if (!m) continue;
      const cand: Cand = {
        hit: h,
        how: m.how,
        versionPenalty: m.versionPenalty,
        durDelta: Math.abs((duration || h.duration) - h.duration),
      };
      // 时长差都在吻合带（<=2s）内时，无版本印记的优先（BLUE [234s] 的候选里连无括号的
      // `BLUE [234s]` 都被 QQ 标成 Japanese Version 的语种 —— 这种情况下多平台信息也是乱的，
      // 唯一稳的口径是：吻合带内无印记 > 吻合带内带印记 > 带外时长更近）。
      const bothFit = !!best && cand.durDelta <= 2 && best.durDelta <= 2;
      if (
        !best ||
        (!bothFit && cand.durDelta < best.durDelta) ||
        (bothFit && cand.versionPenalty === false && best.versionPenalty === true) ||
        (bothFit && cand.versionPenalty === best.versionPenalty && cand.durDelta < best.durDelta) ||
        (cand.durDelta === best.durDelta &&
          cand.versionPenalty === best.versionPenalty &&
          cand.how === 'exact' &&
          best.how === 'fuzzy')
      ) {
        best = cand;
      }
    }
    /**
     * 命中带版本印记（Korean Ver. / EXO-M Ver. …）时，平台说的可能是**另一条声轨**的语种：
     *   · 平台语种 == 我们现有判定 → 只是「印证」，放心把来源升级成 platform；
     *   · 平台语种 != 现有判定   → 说不清哪条是对的，不采信，保留规则判定。
     * `咆哮 / EXO`：命中的 `Korean Ver.`（时长秒级吻合）说 ko，与规则一致 → 印证 ko；
     *   绝不会因为搜索结果里排着 `Chinese Ver.` 就把它改判成 zh。
     * 没命中不缓存：搜索命中会随后台索引/平台数据变化，负结果缓存久了只会一直错。
     */
    if (!best) return out;
    const { code } = await qqTrackLanguage(best.hit.id);
    out.code = code;
    out.lang = languageFromQqCode(code);
    out.hit = { title: best.hit.title, artist: best.hit.artist };
    /**
     * 命中带版本印记（`Japanese Version` / `EXO-M Ver.` …）时，平台说的可能是**另一条声轨**的语种。
     * 先看有没有「无印记 + 时长同样吻合」的候选（`BLUE [234s]` 与 `Blue (Japanese Version) [234s]`
     * 时长只差 1s，谁先出现就用谁 —— 排序必须稳）：没有才轮到带印记的，而且带印记的只允许
     * 「印证」现有判定，不允许改值（`咆哮 / EXO`：Korean Ver. 说 ko 与规则一致 → 印证 ko；
     * 绝不会因为列表里还排着 Chinese Ver. 就改判 zh）。
     * 没命中不缓存：搜索命中会随后台索引/平台数据变化，负结果缓存久了只会一直错。
     */
    if (best.versionPenalty) {
      const cur = normalizeLanguage(currentLanguage);
      const sameAsOurs = cur !== null && cur === out.lang;
      if (!sameAsOurs) {
        // 说不清平台说的是哪个声轨 → 不采信（结果置空），保留规则判定
        return { lang: null, code: null, hit: out.hit, fromCache: false };
      }
    }
    cachePut(db, key, out);
    return out;
  } catch (err) {
    // 网络失败 / 被限流都不缓存（下次还要试）
    if (/限流/.test(err instanceof Error ? err.message : String(err))) return { ...out, limited: true };
    return out;
  }
}

/* --------------------------- 整单核对（批量） --------------------------- */

/**
 * 整单平台语种核对（「语种校对」里的「联网核对（QQ）」）：逐首查 QQ，按证据等级写库。
 * 与 calibratePlaylist 同一套节奏：一次请求有预算，超时返回 done=false，前端接着调下一次。
 * 用户手改过的（language_src='user'）一律跳过，不改。
 */
export interface PlatformLangProgress {
  done: boolean;
  total: number;
  processed: number;
  /** 语种被平台证据真正纠正（值变了）的条数 */
  updated: number;
  /** 语种本来就对，只是把来源升级成 platform 的条数 */
  upgraded: number;
  /** 平台给的和现有判定一致 */
  same: number;
  /** 没命中 / 平台没给语种编码 */
  unknown: number;
  /** 手改过、跳过 */
  skipped: number;
  /** 网络失败（下次还会重试，不缓存） */
  failed: number;
  /** QQ 触发限流，本批提前收工（前端提示「过几分钟再来」，不要一直空转） */
  limited: boolean;
  changes: Array<{ ti: number; title: string; artist: string; from: string; to: string }>;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 整单核对的断点续跑状态（一个歌单一份；跑完就删） */
const BATCH = new Map<number, { tis: number[]; cursor: number }>();

export async function platformLanguagePlaylist(
  db: Db,
  plId: number,
  opts: { budgetMs?: number; throttleMs?: number; restart?: boolean } = {}
): Promise<PlatformLangProgress> {
  const budgetMs = Math.min(Math.max(opts.budgetMs ?? 20000, 3000), 30000);
  const throttleMs = Math.min(Math.max(opts.throttleMs ?? 700, 0), 3000);
  const started = Date.now();

  let st = opts.restart ? undefined : BATCH.get(plId);
  if (!st) {
    const tis = (
      db
        .prepare(
          `SELECT DISTINCT t.ti FROM playlist_tracks pt JOIN tracks t ON t.ti = pt.ti
            WHERE pt.playlist_id = ? ORDER BY pt.position`
        )
        .all(plId) as Array<{ ti: number }>
    ).map((r) => r.ti);
    st = { tis, cursor: 0 };
    BATCH.set(plId, st);
  }

  const out: PlatformLangProgress = {
    done: false,
    total: st.tis.length,
    processed: st.cursor,
    updated: 0,
    upgraded: 0,
    same: 0,
    unknown: 0,
    skipped: 0,
    failed: 0,
    limited: false,
    changes: [],
  };
  if (!st.tis.length) {
    BATCH.delete(plId);
    out.done = true;
    return out;
  }

  const sel = db.prepare(`SELECT title, artist, duration, language, language_src, is_instrumental FROM tracks WHERE ti = ?`);
  // 小批量并发（最多 3 路）：在尊重限流的同时将整单 QQ 语种核对吞吐提升 2-3 倍
  const batchSize = throttleMs >= 1000 ? 1 : 3;
  while (st.cursor < st.tis.length) {
    if (Date.now() - started > budgetMs) {
      out.processed = st.cursor;
      return out;
    }
    const slice = st.tis.slice(st.cursor, st.cursor + batchSize);
    const results = await Promise.all(
      slice.map(async (ti) => {
        const r = sel.get(ti) as
          | { title: string; artist: string; duration: number; language: string; language_src: string; is_instrumental: number }
          | undefined;
        if (!r) return { ti, status: 'missing' as const };
        if (String(r.language_src || '') === 'user') return { ti, status: 'skipped' as const };
        try {
          const got = await qqLanguageOf(db, r.title, r.artist, r.duration || 0, r.language);
          return { ti, r, got, status: 'ok' as const };
        } catch {
          return { ti, status: 'failed' as const };
        }
      })
    );

    let hitNetwork = false;
    for (let i = 0; i < results.length; i++) {
      const item = results[i];
      if (item.status === 'ok' && item.got.limited) {
        // 被限流：当前及之后的项留给下次重试，整批提前收工
        out.limited = true;
        out.processed = st.cursor;
        return out;
      }
      st.cursor += 1;
      if (item.status === 'missing') continue;
      if (item.status === 'skipped') {
        out.skipped += 1;
        continue;
      }
      if (item.status === 'failed') {
        out.failed += 1;
        continue;
      }
      const { ti, r, got } = item;
      if (!got.fromCache) hitNetwork = true;
      if (!got.lang || (got.lang === 'instrumental' && !r.is_instrumental)) {
        out.unknown += 1;
        continue;
      }
      const langChanged = normalizeLanguage(r.language) !== got.lang;
      const wrote = applyLanguage(db, ti, got.lang, 'platform');
      if (langChanged && wrote) {
        out.updated += 1;
        if (out.changes.length < 30) {
          out.changes.push({ ti, title: r.title, artist: r.artist, from: String(r.language || '（未判）'), to: got.lang });
        }
      } else if (wrote) {
        out.upgraded += 1;
      } else {
        out.same += 1;
      }
    }
    if (hitNetwork && throttleMs > 0) await sleep(throttleMs);
  }

  out.processed = st.cursor;
  out.done = true;
  BATCH.delete(plId);
  return out;
}
