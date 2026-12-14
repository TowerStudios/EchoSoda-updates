/**
 * Agent 简报（Agent Brief）：把统计页那套数字整理成 **机器可读 + 可直接塞进提示词** 的一份档案。
 *
 * 为什么单独做一层：统计页是给人看的（图表、动画、播放键），Agent 需要的是
 * 「结构化字段 + 已算好的口径 + 明确的硬约束」——否则每个 Agent 都会自己拿原始行
 * 拼一套统计，语种/风格/场景各算各的，推荐理由互相打架。
 *
 * 两种形态、同一份数据：
 *   JSON  `GET /api/agent/brief`      字段化，给程序读
 *   MD    `GET /api/agent/brief.md`   表格 + 规则，给提示词读（也可落盘：`pnpm run brief` → `docs/agent-brief.md`）
 *
 * 数据源与统计页**同一份**：`repo.bootstrap(db)`（曲目/歌单/艺人/专辑/喜欢 + `tagDims`），
 * 所以简报里的「曲库 785 / 艺人 411」与页面上的 KPI 一定对得上，不会各算各的。
 *
 * 每条数字都带口径：`coverage`（这一维多少曲目有值）、`srcs`（证据来源：曲目标签/歌单标签/标题词/艺人流派/播放行为/手打）、
 * `plays`（播放次数：play_history 事件条数，一首听两遍算两次）。
 * 覆盖率低的维度在 `coverageWarnings` 里被点名，明确告诉 Agent「别拿它当强约束」——
 * 宁可让 Agent 少用一维，也不要它编出一个人。
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.ts';
import { bootstrap } from './repo.ts';
import { LANGUAGE_LABELS, normalizeLanguage, type TrackLanguage } from './langdet.ts';
import type { TagDim, TagStatsDTO } from './tagdim.ts';

export const BRIEF_SCHEMA = 'echosoda.agent-brief/1';

/* ------------------------------- 结构 ------------------------------- */

export interface BriefTrackRef {
  ti: number;
  title: string;
  artist: string;
  lang: string;
}

export interface BriefDimTop {
  value: string;
  label: string;
  tracks: number;
  plays: number;
  share: number;
  srcs: string[];
  /** 可直接组队列的曲目（最多 12 首，按播放次数降序） */
  pick: BriefTrackRef[];
}

export interface BriefDimension {
  dim: TagDim;
  label: string;
  note: string;
  covered: number;
  total: number;
  coverage: number;
  top: BriefDimTop[];
}

export interface AgentBrief {
  schema: string;
  generatedAt: string;
  /** 一句话画像（人/AI 都能直接用） */
  headline: string;
  library: {
    tracks: number;
    artists: number;
    albums: number;
    playlists: number;
    liked: number;
    durationHours: number;
    languages: Array<{ lang: string; label: string; tracks: number }>;
  };
  dimensions: BriefDimension[];
  /** 覆盖率过低/为空的维度：只能当软偏好，不能据此下结论 */
  coverageWarnings: Array<{ dim: TagDim; label: string; coverage: number; hint: string }>;
  listening: {
    plays: number;
    days: number;
    peakHour: number;
    byHour: Array<{ hour: number; plays: number }>;
    byWeekday: Array<{ weekday: number; label: string; plays: number }>;
    last7Days: Array<{ date: string; plays: number }>;
    /** 近 5 首播放，用来判断「此刻在听什么」 */
    recent: Array<BriefTrackRef & { at: string }>;
  };
  topArtists: Array<{ name: string; tracks: number; plays: number }>;
  topTracks: Array<BriefTrackRef & { plays: number }>;
  liked: BriefTrackRef[];
  playlists: Array<{ id: number; name: string; tracks: number; tags: string[]; sample: BriefTrackRef[] }>;
  /** 推荐候选池：库里真实存在、可直接点名的曲目 */
  pool: {
    unheard: { count: number; sample: BriefTrackRef[] };
    rediscover: { count: number; sample: BriefTrackRef[] };
    /** 每个维度 Top 值的备选（同一批曲目出现在多个维度时只保留一次，labels 说明它命中了哪几维） */
    byDim: Array<{ labels: string[]; pick: BriefTrackRef[] }>;
  };
  /** 硬约束：Agent 必须遵守的口径 */
  rules: string[];
  /** 可用接口（需要更多细节时自己去取） */
  tools: Array<{ method: string; path: string; what: string }>;
}

/* ------------------------------- 装配 ------------------------------- */

const WEEKDAY = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const PICK_IN_DIM = 12;
const PICK_IN_POOL = 8;

interface PlayStat {
  plays: Map<number, number>;
  lastPlayed: Map<number, string>;
  historyCount: number;
  dayCounts: Map<string, number>;
  hourCounts: number[];
  weekdayCounts: number[];
  recent: Array<{ ti: number; at: string }>;
}

/** 播放历史派生（只查 play_history，曲目信息一律取自 bootstrap） */
function readPlayStats(db: Db): PlayStat {
  const plays = new Map<number, number>();
  const lastPlayed = new Map<number, string>();
  const dayCounts = new Map<string, number>();
  const hourCounts = Array.from({ length: 24 }, () => 0);
  const weekdayCounts = Array.from({ length: 7 }, () => 0);
  const history = db
    .prepare(`SELECT ti, played_at FROM play_history ORDER BY played_at DESC`)
    .all() as Array<{ ti: number; played_at: string }>;
  for (const h of history) {
    plays.set(h.ti, (plays.get(h.ti) || 0) + 1);
    if (!lastPlayed.has(h.ti)) lastPlayed.set(h.ti, h.played_at);
    const day = (h.played_at || '').slice(0, 10);
    if (day) dayCounts.set(day, (dayCounts.get(day) || 0) + 1);
    const hm = /[ T](\d{1,2}):/.exec(h.played_at || '');
    if (hm) {
      const hour = Number(hm[1]);
      if (hour >= 0 && hour <= 23) hourCounts[hour] += 1;
    }
    const date = new Date(`${day}T00:00:00`);
    if (!Number.isNaN(date.getTime())) weekdayCounts[date.getDay()] += 1;
  }
  return {
    plays,
    lastPlayed,
    historyCount: history.length,
    dayCounts,
    hourCounts,
    weekdayCounts,
    recent: history.slice(0, 5).map((h) => ({ ti: h.ti, at: h.played_at })),
  };
}

/** 近 7 日（含今天）的播放数，缺的天补 0 */
function last7(dayCounts: Map<string, number>): Array<{ date: string; plays: number }> {
  const out: Array<{ date: string; plays: number }> = [];
  const today = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  for (let i = 6; i >= 0; i--) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const key = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    out.push({ date: key, plays: dayCounts.get(key) || 0 });
  }
  return out;
}

function headlineOf(stats: TagStatsDTO): string {
  const parts = stats.portrait.filter((p) => p.value).map((p) => `${p.label}偏${p.valueLabel}`);
  return parts.length ? parts.join(' · ') : '五维标签还没落下';
}

/** 装配简报（纯读，不写库；一次 bootstrap 拿全，口径与统计页一致） */
export function buildAgentBrief(db: Db): AgentBrief {
  const b = bootstrap(db);
  const stats = b.tagDims;
  const play = readPlayStats(db);

  /** ti → 简报里的最小引用（标题/艺人/语种，够 Agent 点名与解释） */
  const byTi = new Map<number, BriefTrackRef>();
  for (const t of b.tracks) {
    byTi.set(t.ti, { ti: t.ti, title: t.t, artist: t.a, lang: normalizeLanguage(t.lang) || '' });
  }
  const refs = (tis: number[], limit: number): BriefTrackRef[] => {
    const out: BriefTrackRef[] = [];
    for (const ti of tis) {
      const r = byTi.get(ti);
      if (r) out.push(r);
      if (out.length >= limit) break;
    }
    return out;
  };

  const langCount = new Map<string, number>();
  for (const t of b.tracks) {
    const l = normalizeLanguage(t.lang);
    if (l) langCount.set(l, (langCount.get(l) || 0) + 1);
  }

  const dimensions: BriefDimension[] = stats.dims.map((d) => ({
    dim: d.dim,
    label: d.label,
    note: d.note,
    covered: d.covered,
    total: d.total,
    coverage: d.total ? Number((d.covered / d.total).toFixed(3)) : 0,
    top: d.rows
      .filter((r) => !r.rest && r.tracks > 0)
      .slice(0, 5)
      .map<BriefDimTop>((r) => ({
        value: r.value,
        label: r.label,
        tracks: r.tracks,
        plays: r.plays,
        share: Number(r.share.toFixed(3)),
        srcs: r.srcs,
        pick: refs(r.list, PICK_IN_DIM),
      })),
  }));

  const coverageWarnings = dimensions
    .filter((d) => d.coverage < 0.3)
    .map((d) => ({
      dim: d.dim,
      label: d.label,
      coverage: d.coverage,
      hint:
        d.covered === 0
          ? '这一维完全没有标签，不要用它解释用户偏好'
          : `只有 ${d.covered}/${d.total} 首有值（${Math.round(d.coverage * 100)}%），只能当软偏好，别据此下结论`,
    }));

  const artistAgg = new Map<string, { name: string; tracks: number; plays: number; spellings: Map<string, number> }>();
  for (const t of b.tracks) {
    const key = t.ak || t.a;
    const a = artistAgg.get(key) || { name: t.a, tracks: 0, plays: 0, spellings: new Map<string, number>() };
    a.tracks += 1;
    a.plays += play.plays.get(t.ti) || 0;
    a.spellings.set(t.a, (a.spellings.get(t.a) || 0) + 1);
    artistAgg.set(key, a);
  }
  const topArtists = [...artistAgg.values()]
    // 同一个团的不同写法（`BIGBANG` / `BIGBANG (빅뱅)`）已经在 ak 上合并，展示名取最常见写法
    .map((v) => ({
      name: [...v.spellings.entries()].sort((p, q) => q[1] - p[1] || p[0].length - q[0].length)[0][0],
      tracks: v.tracks,
      plays: v.plays,
    }))
    .sort((a, c) => c.plays - a.plays || c.tracks - a.tracks)
    .slice(0, 10);

  const topTracks: Array<BriefTrackRef & { plays: number }> = [];
  for (const [ti, n] of [...play.plays.entries()].sort((a, c) => c[1] - a[1])) {
    const r = byTi.get(ti);
    if (r) topTracks.push({ ...r, plays: n });
    if (topTracks.length >= 10) break;
  }

  const playlists = b.playlists.map((p) => ({
    id: p.id,
    name: p.name,
    tracks: p.list.length,
    tags: p.tags,
    sample: refs(p.list.slice(0, 40), 8),
  }));

  const unheardTis = b.tracks.filter((t) => !play.plays.has(t.ti)).map((t) => t.ti);
  const thirtyDaysAgo = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const rediscoverTis = b.liked.filter((ti) => {
    const at = play.lastPlayed.get(ti);
    return !at || at.slice(0, 10) < thirtyDaysAgo;
  });

  /** 候选池按「曲目集合」去重：语种·韩语 与 风格·K-Pop 往往是同一批歌，合并成一行，省提示词空间 */
  const groupPool = new Map<string, { labels: string[]; pick: BriefTrackRef[] }>();
  for (const d of dimensions) {
    for (const t of d.top.slice(0, 3)) {
      if (!t.pick.length) continue;
      const sig = t.pick.map((p) => p.ti).sort((x, y) => x - y).join(',');
      const label = `${d.label}·${t.label}`;
      const cur = groupPool.get(sig);
      if (cur) cur.labels.push(label);
      else groupPool.set(sig, { labels: [label], pick: t.pick.slice(0, PICK_IN_POOL) });
    }
  }

  const peakHour = play.hourCounts.reduce((best, n, h) => (n > play.hourCounts[best] ? h : best), 0);
  const durationHours = Number((b.tracks.reduce((n, t) => n + (t.dur || 0), 0) / 3600).toFixed(1));

  return {
    schema: BRIEF_SCHEMA,
    generatedAt: new Date().toISOString(),
    headline: headlineOf(stats),
    library: {
      // 与统计页 KPI / 侧栏同一口径（bootstrap.stats），不要另算一套
      tracks: b.stats.tracks,
      artists: b.stats.artists,
      albums: b.stats.albums,
      playlists: b.stats.playlists,
      liked: b.liked.length,
      durationHours,
      languages: [...langCount.entries()]
        .sort((a, c) => c[1] - a[1])
        .map(([lang, n]) => ({ lang, label: LANGUAGE_LABELS[lang as TrackLanguage] || lang, tracks: n })),
    },
    dimensions,
    coverageWarnings,
    listening: {
      plays: play.historyCount,
      days: b.stats.historyDays,
      peakHour,
      byHour: play.hourCounts.map((n, hour) => ({ hour, plays: n })).filter((x) => x.plays > 0),
      byWeekday: play.weekdayCounts.map((n, weekday) => ({ weekday, label: WEEKDAY[weekday], plays: n })),
      last7Days: last7(play.dayCounts),
      recent: play.recent
        .map((h) => {
          const r = byTi.get(h.ti);
          return r ? { ...r, at: h.at } : null;
        })
        .filter((x): x is BriefTrackRef & { at: string } => Boolean(x)),
    },
    topArtists,
    topTracks,
    liked: refs(b.liked, 20),
    playlists,
    pool: {
      unheard: { count: unheardTis.length, sample: refs(unheardTis, 20) },
      rediscover: { count: rediscoverTis.length, sample: refs(rediscoverTis, 12) },
      byDim: [...groupPool.values()],
    },
    rules: [
      '语种维只来自 tracks.language（与「语种校对」同源，手改优先），不吃歌单标签；不要按标题字符集自己猜语种。',
      '风格/场景/情感/主题的值可能来自四级证据：曲目标签(tag) > 标题词(rule) ≈ 语种(lang) > 艺人流派(artist) > 歌单标签(playlist)。看每行 srcs 判断可信度。',
      'srcs 里的 playlist 表示「来自这张曲目所属歌单的标签」：标签是平台/导入给的集合级标注，覆盖全库 ≥80% 的写法（每张歌单都挂）不计入，所以它不会把全库刷成同一个值。',
      '覆盖率 <30% 的维度（见 coverageWarnings）只当软偏好，不能据此断言用户喜好。',
      '场景维的 behavior 来源=播放时段行为（22-5 深夜 / 6-9·17-19 通勤 / 其余工作学习，≥2 次且占比 ≥60% 才计入）；它描述「用户怎么听」，不是「歌本身的性质」。',
      'srcs 里带 user 的是用户手打的标签，优先级最高（机器流程不会覆盖它）。',
      '播放次数口径：play_history 事件条数，一首歌听两遍算两次；「去重曲目数」另算（见 /api/bootstrap 的 stats.historyOnly）。',
      '推荐候选优先用 pool：喜欢里 30 天没播的 → 未听池同维度/同艺人 → 全库热门；不要推荐曲库里不存在的歌（需要外部曲目请走搜索接口并说明来源）。',
      '组队列/播放只能在客户端做（app.playList(tis, start)），服务端不保存播放队列。',
      '曲名多为 B 站投稿原始标题（含「官方MV / Hi-Res / 中字」噪音），念给用户听时用 cleanTitle 口径或自行精简。',
    ],
    tools: [
      { method: 'GET', path: '/api/agent/brief', what: '本简报的 JSON 版' },
      { method: 'GET', path: '/api/agent/brief.md', what: '本简报的 Markdown 版（给提示词）' },
      { method: 'GET', path: '/api/tag/stats', what: '五维标签完整统计（含每行的可播放 ti 列表）' },
      { method: 'GET', path: '/api/tag/inventory', what: '现有自由标签的归位视图（集合级）' },
      { method: 'GET', path: '/api/tracks/:ti', what: '单曲详情（lang/langSrc/inst/音源地址）' },
      { method: 'GET', path: '/api/tracks/:ti/tags', what: '单曲的五维标签（含证据来源）' },
      { method: 'POST', path: '/api/tracks/:ti/tags', what: '手动给单曲打维度标签 {dim,value}' },
      { method: 'GET', path: '/api/search?q=', what: '库内搜索（曲目/艺人/专辑/歌单/本地文件）' },
      { method: 'GET', path: '/api/history', what: '播放历史（逐次事件 + 按日分组）' },
      { method: 'GET', path: '/api/playlists', what: '歌单（含曲目下标列表与标签）' },
      { method: 'POST', path: '/api/history', what: '写入一次播放事件 {ti,trigger}' },
    ],
  };
}

/* ------------------------------- Markdown ------------------------------- */

const pctText = (n: number): string => `${Math.round(n * 100)}%`;

/** 简报 → Markdown（给提示词用：表格 + 硬约束；不做花哨排版） */
export function briefMarkdown(brief: AgentBrief): string {
  const L: string[] = [];
  const lib = brief.library;
  L.push('# EchoSoda 画像简报（Agent 用）');
  L.push('');
  L.push(`- schema: \`${brief.schema}\`　生成时间: ${brief.generatedAt}`);
  L.push(
    `- 曲库 ${lib.tracks} 首 / ${lib.durationHours} 小时 · 艺人 ${lib.artists} · 专辑 ${lib.albums} · 歌单 ${lib.playlists} · 喜欢 ${lib.liked}`
  );
  L.push(
    `- 收听 ${brief.listening.plays} 次 / ${brief.listening.days} 天 · 语种分布：` +
      lib.languages.map((x) => `${x.label} ${x.tracks}`).join(' · ')
  );
  L.push('');
  L.push(`**一句话画像**：${brief.headline}`);
  L.push('');

  L.push('## 1. 五维偏好（覆盖率写在括号里；低覆盖的维度别当强约束）');
  L.push('');
  L.push('| 维度 | 覆盖率 | Top 值（曲目数 · 播放次数 · 占比 · 依据） |');
  L.push('| --- | --- | --- |');
  for (const d of brief.dimensions) {
    const top = d.top.length
      ? d.top.map((t) => `${t.label} ${t.tracks}首·${t.plays}次·${pctText(t.share)}（${t.srcs.join('+')}）`).join('；')
      : '（无）';
    L.push(`| ${d.label} | ${d.covered}/${d.total}（${pctText(d.coverage)}） | ${top} |`);
  }
  L.push('');
  if (brief.coverageWarnings.length) {
    L.push('覆盖率不足的维度：');
    for (const w of brief.coverageWarnings) L.push(`- **${w.label}**：${w.hint}`);
    L.push('');
  }

  L.push('## 2. 怎么听（时段 / 周内 / 近 7 日）');
  L.push('');
  L.push(
    `- 时段峰值：${String(brief.listening.peakHour).padStart(2, '0')}:00　|　` +
      brief.listening.byHour.map((h) => `${String(h.hour).padStart(2, '0')}时 ${h.plays}`).join(' · ')
  );
  L.push(`- 周内：${brief.listening.byWeekday.map((d) => `${d.label} ${d.plays}`).join(' · ')}`);
  L.push(`- 近 7 日：${brief.listening.last7Days.map((d) => `${d.date.slice(5)} ${d.plays}`).join(' · ')}`);
  if (brief.listening.recent.length) {
    L.push(`- 最近在听：${brief.listening.recent.map((r) => `${r.title} — ${r.artist}（${r.at}）`).join('；')}`);
  }
  L.push('');

  L.push('## 3. 常听艺人 / 循环单曲 / 喜欢');
  L.push('');
  L.push(`- 常听艺人：${brief.topArtists.map((a) => `${a.name}（${a.plays}次/${a.tracks}首）`).join(' · ')}`);
  L.push(`- 循环单曲：${brief.topTracks.map((t) => `${t.title} — ${t.artist}（${t.plays}次）`).join('；')}`);
  if (brief.liked.length) L.push(`- 我喜欢的（前 20）：${brief.liked.map((t) => `${t.title}/${t.artist}`).join('；')}`);
  L.push('');

  L.push('## 4. 歌单（标签是集合级的，不代表单曲属性）');
  L.push('');
  for (const p of brief.playlists) {
    L.push(`- **${p.name}**（id=${p.id}，${p.tracks} 首）标签：${p.tags.length ? p.tags.join('、') : '无'}`);
    if (p.sample.length) L.push(`  - 抽样：${p.sample.map((t) => `${t.title}/${t.artist}`).join('；')}`);
  }
  L.push('');

  L.push('## 5. 推荐候选池（库里真实存在的曲目，可直接点名）');
  L.push('');
  L.push(
    `- 从未播放：${brief.pool.unheard.count} 首（抽样 ${brief.pool.unheard.sample.map((t) => `${t.title}/${t.artist}`).join('；') || '无'}）`
  );
  L.push(
    `- 喜欢但 30 天没播：${brief.pool.rediscover.count} 首（抽样 ${brief.pool.rediscover.sample.map((t) => `${t.title}/${t.artist}`).join('；') || '无'}）`
  );
  for (const p of brief.pool.byDim) {
    L.push(`- ${p.labels.join(' = ')}：${p.pick.map((t) => `${t.title}/${t.artist}`).join('；')}`);
  }
  L.push('');

  L.push('## 6. 硬约束（必须遵守）');
  L.push('');
  brief.rules.forEach((r, i) => L.push(`${i + 1}. ${r}`));
  L.push('');

  L.push('## 7. 需要更多细节时');
  L.push('');
  L.push('| 方法 | 路径 | 说明 |');
  L.push('| --- | --- | --- |');
  for (const t of brief.tools) L.push(`| ${t.method} | \`${t.path}\` | ${t.what} |`);
  L.push('');
  return L.join('\n');
}

/* ------------------------------- CLI ------------------------------- */

const here = dirname(fileURLToPath(import.meta.url));

/**
 * `node src/agentbrief.ts [输出目录]`：把简报落盘成 `agent-brief.json` + `agent-brief.md`。
 * 默认写仓库根的 `docs/`（Agent 找得到、能进仓库），不碰运行期数据。
 */
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { openDb } = await import('./db.ts');
  const outDir = resolve(process.argv[2] || resolve(here, '..', '..', 'docs'));
  const db = openDb();
  const brief = buildAgentBrief(db);
  mkdirSync(outDir, { recursive: true });
  const jsonPath = resolve(outDir, 'agent-brief.json');
  const mdPath = resolve(outDir, 'agent-brief.md');
  writeFileSync(jsonPath, JSON.stringify(brief, null, 2), 'utf8');
  writeFileSync(mdPath, briefMarkdown(brief), 'utf8');
  const size = (p: string) => `${(readFileSync(p).length / 1024).toFixed(1)} KB`;
  console.log(`[agent-brief] ${jsonPath}  ${size(jsonPath)}`);
  console.log(`[agent-brief] ${mdPath}  ${size(mdPath)}`);
  console.log(`[agent-brief] ${brief.headline}`);
  db.close();
}
