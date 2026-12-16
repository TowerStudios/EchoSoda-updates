/**
 * 标题清洗（规格书增量补丁 · 边界 1）：把「展示名」与「清洗元数据」分开。
 *
 *   displayTitle —— 原样保留（列表/播放页给用户看的那个标题，用户认的是它）
 *   cleanMeta    —— 剥离 【】[]() 里的 Hi-Res / 无损 / 4K / MV / 官方 / 搬运 等噪音，
 *                   并拆出标准 title + 主艺人 artist
 *
 * 什么时候用哪个（这条是硬约束）：
 *   查封面、查歌词、匹配本地音乐、跨平台找音源 → 一律 cleanMeta；
 *   渲染界面、写历史、歌单标题 → displayTitle。
 */
import { cleanTitle, primaryArtist, toHalfWidth } from './match.ts';
import type { Db } from './db.ts';

/** 标题里的噪音标签词（括号内内容会被整段丢掉，这里再兜一层没括号的裸词） */
const NOISE = new RegExp(
  [
    'hi-?res',
    'hires',
    'lossless',
    '无损(?:音质)?',
    '高音质',
    '超高音质',
    '母带',
    '\\b4k\\b',
    '\\b8k\\b',
    '1080p',
    '720p',
    '\\bmv\\b',
    '官方(?:版|音频|视频)?',
    '搬运',
    '中字',
    '字幕',
    '完整版',
    '原唱',
    '纯音乐',
    '伴奏',
    '动态歌词',
    'lyric\\s*video',
    'official(?:\\s*(?:video|audio|mv))?',
    '\\baudio\\b',
    'remaster(?:ed)?',
    'live\\s*版',
    '现场版',
    '试听',
    '片段',
    '超清',
    '分\\s*p',
    '合集',
    'topic',
  ].join('|'),
  'gi'
);

/** 括号整段（全角/半角/方头/书名号式）连同内容一起丢掉 */
const BRACKETED = /[【\[（(][^】\]）)]*[】\]）)]/g;
/** 结尾的装饰分隔符 */
const TAIL_SEP = /[\s\-–—_|·]+$/;

export function stripNoise(s: string): string {
  return toHalfWidth(String(s || ''))
    .replace(BRACKETED, ' ')
    .replace(NOISE, ' ')
    .replace(TAIL_SEP, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * 只削噪声词、**保留括号**的清洗（艺人专用）。
 *
 * 曲名里的括号基本都是噪音（`(Hi-Res)` / `【中字】`），但**艺人名里的括号是名字本身**：
 * `f(x)`、`(G)I-DLE`、`SawanoHiroyuki[nZk]`、`BIGBANG (빅뱅)`。用 stripNoise 洗艺人会得到
 * `f` / `G` / `SawanoHiroyuki`，歌手列显示不全，搜索词也跟着丢一半。
 */
export function stripNoiseKeepBrackets(s: string): string {
  return toHalfWidth(String(s || ''))
    .replace(/^[^【\[（(]*?[】\]）)]+/, '') // 剥离前导无配对右括号残片（如 `】ROTH BART BARON`、`音质】哭泣少女乐队`）
    .replace(/\s*[（(\[【][^）)\]】]*$/, '') // 剥离尾部无配对左括号残片（如 `(闺泣`）
    .replace(NOISE, ' ')
    .replace(TAIL_SEP, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export interface CleanMeta {
  /** 原样标题（给用户看的） */
  displayTitle: string;
  /** 清洗后的曲名（匹配用） */
  cleanTitle: string;
  /** 清洗后的主艺人（匹配用） */
  cleanArtist: string;
}

/** 曲目 → 展示名 + 清洗元数据 */
export function cleanMetaOf(title: string, artist: string): CleanMeta {
  const displayTitle = String(title || '').replace(/\s+/g, ' ').trim();
  // 艺人保留括号（f(x) / (G)I-DLE / BIGBANG (빅뱅) 的括号是名字的一部分），曲名照旧剥括号噪声
  const a = stripNoiseKeepBrackets(primaryArtist(String(artist || '')));
  const t = stripNoise(cleanTitle(displayTitle)) || stripNoise(displayTitle) || displayTitle;
  return { displayTitle, cleanTitle: t, cleanArtist: a };
}

/* ------------------------------ 艺人来历 ------------------------------ */

/** 艺人字段的可信度来源（见 schema.sql 的 artist_src 注释） */
export type ArtistSrc = 'title' | 'uploader' | 'unknown' | 'platform' | 'user' | 'seed' | '';

/** 搬运号 / 频道号 / 字幕组的名字特征（这类名字当艺人 100% 是错的） */
const UPLOADER_HINT =
  /(频道|电台|音乐台|广播|搬运|合集|剪辑|字幕|影院|试听|资源|音源|每日|推荐|\bFM\b|FM$|\bTV\b|频道$|official\s*channel|channel$|_?fm$|music$)/i;

/**
 * 推断一条曲目「艺人字段是从哪来的」（仅用于老库补列，导入/校对会直接写准确值）：
 *
 *   raw_title 非空 → title（B 站导入时从投稿标题切出来的）
 *   艺人命中 UPLOADER_HINT → uploader（UP 主 / 搬运号被当成艺人）
 *   艺人就是占位「未知艺人」→ unknown
 *   其余 → seed（种子 / 迁库直接带的，来源不可考；按「可用但不确定」处理）
 */
export function inferArtistSrc(artist: string, rawTitle = ''): ArtistSrc {
  const a = String(artist || '').trim();
  if (!a) return 'unknown';
  if (/^(未知艺人|未知歌手|未知作者|unknown(\s*artist)?|various\s*artists?)$/i.test(a)) return 'unknown';
  if (String(rawTitle || '').trim()) return 'title';
  if (UPLOADER_HINT.test(a)) return 'uploader';
  return 'seed';
}

/** 这个来源的艺人能不能直接拿去搜平台（只有 title / platform / seed 才值得塞进查询词） */
export function artistTrusted(src: ArtistSrc): boolean {
  return src === 'title' || src === 'platform' || src === 'user' || src === 'seed' || src === '';
}

/* ------------------------------ 艺人分组键 ------------------------------ */

/**
 * 艺人**分组键**（不是匹配键！）：只削掉括注、归一全半角/大小写/空白，其余原样保留。
 *
 * 为什么要单独一个键：曲目里的艺人写法来自各平台/B 站投稿标题，同一个团会被写成
 * `BIGBANG` 与 `BIGBANG (빅뱅)`、`IVE` 与 `IVE (아이브)`——按原样字符串分组就会出现两个艺人，
 * 统计页的「最常听艺人」、艺人页、Agent 简报全都跟着分裂。
 *
 * 为什么不直接用 `clean_artist`：那一列是**匹配用**的（`primaryArtist` 只留主艺人，
 * `A / B, C feat. D` → `A`），拿来分组会把 `K/DA, 英雄联盟, i-dle…` 变成艺人「K」、
 * 把 `ILLENIUM, Emma Grace` 吞进 ILLENIUM。所以这里**只在括号上做手术**：
 *
 *   `BIGBANG (빅뱅)` → `bigbang`      `IVE (아이브)` → `ive`
 *   `Aimer, EGOIST`  → `aimer, egoist`（保留合作，不合并）
 *   `K/DA, 英雄联盟` → `k/da, 英雄联盟`（斜杠不动）
 */
export function artistKeyOf(artist: string): string {
  return toHalfWidth(String(artist || ''))
    .replace(/[【\[（(][^】\]）)]*[】\]）)]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * 老库补 `artist_src`（版本标记只跑一次；导入/校对写过的行一律不动）。
 * 迁库进来的 785 行就是靠它才知道「这条艺人是切出来的还是 UP 主名兜底的」。
 */
export function backfillArtistSrc(db: Db, version = 'artist_src_v1'): number {
  try {
    const done = (db.prepare(`SELECT value FROM meta WHERE key = ?`).get(version) as { value?: string } | undefined)?.value;
    if (done) return 0;
    const rows = db
      .prepare(`SELECT ti, artist, raw_title FROM tracks WHERE artist_src = '' OR artist_src IS NULL`)
      .all() as Array<{ ti: number; artist: string; raw_title: string }>;
    const upd = db.prepare(`UPDATE tracks SET artist_src = ? WHERE ti = ?`);
    db.exec('BEGIN');
    try {
      for (const r of rows) upd.run(inferArtistSrc(r.artist, r.raw_title), r.ti);
      db.prepare(`INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run(version);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return rows.length;
  } catch {
    return 0;
  }
}

/* ------------------------------ 落库 ------------------------------ */

/** 单曲清洗元数据写库（只写 clean_title / clean_artist 两列） */
export function fillClean(db: Db, ti: number, title: string, artist: string): void {
  const m = cleanMetaOf(title, artist);
  db.prepare(`UPDATE tracks SET clean_title = ?, clean_artist = ? WHERE ti = ?`).run(m.cleanTitle, m.cleanArtist, ti);
}

/** 读一首曲目的清洗元数据：库里空着就现算并补写（返回的一定是干净的） */
export function cleanOf(db: Db, ti: number): CleanMeta | null {
  const row = db.prepare(`SELECT title, artist, clean_title, clean_artist FROM tracks WHERE ti = ?`).get(ti) as
    | { title: string; artist: string; clean_title: string; clean_artist: string }
    | undefined;
  if (!row) return null;
  if (row.clean_title && row.clean_artist) {
    return { displayTitle: row.title, cleanTitle: row.clean_title, cleanArtist: row.clean_artist };
  }
  const m = cleanMetaOf(row.title, row.artist);
  try {
    fillClean(db, ti, row.title, row.artist);
  } catch {
    /* 补写失败不影响本次匹配 */
  }
  return m;
}
