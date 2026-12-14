/**
 * 五维标签体系：**语种 · 风格 · 场景 · 情感 · 主题**
 *
 * 为什么要有这一层：曲库里的标签一直是「自由文本」——`日语`、`流行`、`ACG`、`影视原声`、`现场`
 * 混在一张清单里（库里的「音乐」歌单一次挂了 12 个），既有语言、又有流派、又有来源、又有场合，
 * 全挤在同一个坐标系里。于是统计页只能说「打过标签 Top 6」，画像只能说「偏好：日语、韩语、流行、现场」——
 * 这四样根本不可比，拼起来读不出人。
 *
 * 这一层做三件事：
 *   1. **归位**：把现存自由标签按语义拆进 5 个维度（`tagInventory`，见统计页「现有标签归位」）；
 *   2. **落曲目**：给每一首曲目推导维度标签（`deriveTags` → `track_tags`），带证据来源与等级；
 *   3. **出画像**：按维度出分布 + 覆盖率的统一口径（`tagStats`），统计页与画像都读它。
 *
 * 维度与证据：
 *
 *   lang   语种   直接吃 tracks.language（langdet.ts 已定稿：手改 > 平台 > 歌词 > 规则），单源，不吃标签
 *   style  风格   歌单标签/曲目标签 → 标题词表 → 艺人流派先验 → 语种先验兜底
 *   scene  场景   歌单标签/标题词表 + **播放时段行为**（聚合时现算）
 *   mood   情感   歌单标签 + 曲目标签 + 标题词表（只收强信号词，宁可漏判不误判）
 *   theme  主题   歌单标签/曲目标签 → 标题词表 / 动画向艺人（ACG / 动画 / 游戏 / 影视原声 / 翻唱）
 *
 * 证据分级（同 (曲目,维度,值) 只留一级，高等级覆盖低等级，`user` 永不被机器流程覆盖）：
 *
 *   user(6) > behavior(5) > tag(4) > lang(3) = rule(3) > artist(2) > playlist(1)
 *
 * ⚠ 歌单标签**算进曲目维度，但只收「有区分度」的写法**（`PLAYLIST_TAG_MAX_COVERAGE = 0.8`）：
 * 一张歌单挂 `日语 韩语 流行 摇滚 电子 ACG 影视原声 游戏 钢琴 翻唱 现场 纯音乐` 是常态，
 * 无脑逐首套下去，第一版把 98% 的曲目判成「韩语」、65% 判成「影视原声」——那就不是分类，是糊墙。
 * 所以：① 语种维永不吃标签（逐首判定更准，标签里的 `日语/韩语` 只是歌单摘要）；
 * ② 覆盖全库 ≥80% 的写法（库里 `韩语`/`流行` 各覆盖 95%）等于「每张歌单都挂」，给不出区分度 → 不计入；
 * ③ 其余窄标签（`ACG`/`游戏`/`影视原声`/`翻唱`/`现场`/`钢琴`/`纯音乐`/`摇滚`/`电子`）照常落到曲目，
 *    记 `src='playlist'`（最弱一级：曲目词表 / 艺人 / 手打 / 播放行为都会盖过它）。
 */
import type { Db } from './db.ts';
import { parseJson, tx } from './db.ts';
import {
  applyLanguage,
  detectLanguage,
  matchArtistDict,
  normalizeLanguage,
  type TrackLanguage,
} from './langdet.ts';
import { toHalfWidth, tradToSimp } from './match.ts';

/* ------------------------------- 维度定义 ------------------------------- */

export type TagDim = 'lang' | 'style' | 'scene' | 'mood' | 'theme';

/** 维度顺序（前端图表 / 统计板块都按这个顺序走） */
export const TAG_DIMS: TagDim[] = ['lang', 'style', 'scene', 'mood', 'theme'];

export const DIM_LABELS: Record<TagDim, string> = {
  lang: '语种',
  style: '风格',
  scene: '场景',
  mood: '情感',
  theme: '主题',
};

/** 每个维度「值的来源」说明（统计板块副标题 / tooltip 用，不参与逻辑） */
export const DIM_NOTES: Record<TagDim, string> = {
  lang: '服务端语种判定（手改 > 平台 > 歌词 > 规则），不吃歌单标签',
  style: '歌单标签/曲目标签 → 标题词 → 艺人流派 → 语种先验',
  scene: '歌单标签/标题词 + 播放时段行为（现算）',
  mood: '歌单标签 + 曲目标签 + 标题词表',
  theme: '歌单标签/曲目标签 → 标题词表（ACG / 动画 / 游戏 / 原声 / 翻唱）',
};

export function isTagDim(raw: unknown): raw is TagDim {
  return typeof raw === 'string' && (TAG_DIMS as string[]).includes(raw);
}

/* ------------------------------- 词表 ------------------------------- */

/** 每个维度的受控词表：value（稳定键）→ 中文标签。加值只往这里加，别在别处写字面量。 */
export const VOCAB: Record<TagDim, Record<string, string>> = {
  lang: { zh: '中文', en: '英语', ja: '日语', ko: '韩语', instrumental: '纯音乐', other: '其他' },
  style: {
    pop: '流行',
    rock: '摇滚',
    metal: '金属',
    electronic: '电子',
    hiphop: '说唱',
    rnb: 'R&B',
    folk: '民谣',
    jazz: '爵士',
    classical: '古典',
    dance: '舞曲',
    jpop: 'J-Pop',
    kpop: 'K-Pop',
    cpop: '华语流行',
    cantopop: '粤语流行',
    instrumental: '器乐',
    piano: '钢琴',
  },
  scene: {
    commute: '通勤',
    work: '工作学习',
    night: '深夜',
    sleep: '睡前',
    sport: '运动',
    live: '现场',
    cafe: '咖啡馆',
    party: '派对',
    drive: '开车',
  },
  mood: {
    healing: '治愈',
    happy: '欢快',
    sad: '伤感',
    hype: '热血',
    chill: '慵懒',
    romantic: '浪漫',
    lonely: '孤独',
    calm: '平静',
    nostalgic: '怀旧',
    dark: '暗黑',
  },
  theme: {
    acg: '二次元',
    anime: '动画',
    game: '游戏',
    ost: '影视原声',
    cover: '翻唱',
    love: '爱情',
    youth: '青春',
    city: '都市',
    nature: '自然',
    festival: '节日',
  },
};

/** 值的中文名；词表里没有就原样返回（用户手打的自由值也能显示） */
export function valueLabel(dim: TagDim, value: string): string {
  return VOCAB[dim]?.[value] ?? value;
}

/** 把外部传进来的值（中文标签 / 词表键 / 自由文本）规整成词表键；不在词表里就归一化成自由键 */
export function normalizeTagValue(dim: TagDim, raw: unknown): string {
  const text = String(raw ?? '').trim();
  const key = normTag(text);
  for (const [k, label] of Object.entries(VOCAB[dim])) {
    if (k === text.toLowerCase() || normTag(k) === key || label === text || normTag(label) === key) return k;
  }
  return key;
}

/* --------------------------- 自由文本标签映射 --------------------------- */

/** 归一化：全角→半角、繁→简、去空格/分隔符、小写（`J-Pop` / `jpop` / `Ｊ ＰＯＰ` 落到同一个 key） */
function normTag(raw: unknown): string {
  return tradToSimp(toHalfWidth(String(raw ?? '')))
    .replace(/[\s_·・/]+/g, '')
    .toLowerCase();
}

/**
 * 老标签（歌单 tags_json / 曲目 tags_json / profile.tags）→ (维度,值)。
 * 一个老标签可以点亮多个维度（`粤语` = 语种·中文 + 风格·粤语流行）。
 * 认不出的写法不猜：原样留在歌单上，由 `tagInventory().unmapped` 报出来。
 */
const LEGACY_TAGS: Record<string, Array<[TagDim, string]>> = {
  // 语种
  日语: [['lang', 'ja']],
  日文: [['lang', 'ja']],
  日本: [['lang', 'ja']],
  japanese: [['lang', 'ja']],
  日语歌: [['lang', 'ja']],
  韩语: [['lang', 'ko']],
  韩文: [['lang', 'ko']],
  韩国: [['lang', 'ko']],
  korean: [['lang', 'ko']],
  英语: [['lang', 'en']],
  英文: [['lang', 'en']],
  english: [['lang', 'en']],
  中文: [['lang', 'zh']],
  国语: [['lang', 'zh']],
  华语: [['lang', 'zh']],
  mandarin: [['lang', 'zh']],
  粤语: [['lang', 'zh'], ['style', 'cantopop']],
  cantonese: [['lang', 'zh'], ['style', 'cantopop']],
  // 风格
  流行: [['style', 'pop']],
  pop: [['style', 'pop']],
  摇滚: [['style', 'rock']],
  rock: [['style', 'rock']],
  电子: [['style', 'electronic']],
  edm: [['style', 'electronic']],
  electronic: [['style', 'electronic']],
  说唱: [['style', 'hiphop']],
  嘻哈: [['style', 'hiphop']],
  rap: [['style', 'hiphop']],
  hiphop: [['style', 'hiphop']],
  'r&b': [['style', 'rnb']],
  rnb: [['style', 'rnb']],
  民谣: [['style', 'folk']],
  folk: [['style', 'folk']],
  爵士: [['style', 'jazz']],
  jazz: [['style', 'jazz']],
  古典: [['style', 'classical']],
  classical: [['style', 'classical']],
  金属: [['style', 'metal']],
  metal: [['style', 'metal']],
  舞曲: [['style', 'dance']],
  dance: [['style', 'dance']],
  纯音乐: [['style', 'instrumental']],
  器乐: [['style', 'instrumental']],
  instrumental: [['style', 'instrumental']],
  钢琴: [['style', 'piano']],
  piano: [['style', 'piano']],
  jpop: [['style', 'jpop']],
  kpop: [['style', 'kpop']],
  // 主题
  acg: [['theme', 'acg']],
  二次元: [['theme', 'acg']],
  动漫: [['theme', 'acg'], ['theme', 'anime']],
  动画: [['theme', 'anime']],
  影视原声: [['theme', 'ost']],
  原声: [['theme', 'ost']],
  影视: [['theme', 'ost']],
  ost: [['theme', 'ost']],
  游戏: [['theme', 'game']],
  game: [['theme', 'game']],
  翻唱: [['theme', 'cover']],
  cover: [['theme', 'cover']],
  爱情: [['theme', 'love']],
  青春: [['theme', 'youth']],
  // 场景
  现场: [['scene', 'live']],
  live: [['scene', 'live']],
  演唱会: [['scene', 'live']],
  睡前: [['scene', 'sleep']],
  助眠: [['scene', 'sleep']],
  运动: [['scene', 'sport']],
  健身: [['scene', 'sport']],
  通勤: [['scene', 'commute']],
  学习: [['scene', 'work']],
  工作: [['scene', 'work']],
  专注: [['scene', 'work']],
  深夜: [['scene', 'night']],
  夜晚: [['scene', 'night']],
  // 情感
  治愈: [['mood', 'healing']],
  伤感: [['mood', 'sad']],
  欢快: [['mood', 'happy']],
  热血: [['mood', 'hype']],
  浪漫: [['mood', 'romantic']],
  孤独: [['mood', 'lonely']],
  安静: [['mood', 'calm']],
  平静: [['mood', 'calm']],
  怀旧: [['mood', 'nostalgic']],
};

/** 一个自由标签 → 维度值（认不出返回空数组） */
export function mapLegacyTag(raw: unknown): Array<[TagDim, string]> {
  return LEGACY_TAGS[normTag(raw)] || [];
}

/**
 * 标题 / 专辑词表。只收强信号写法（印刷体裁词、明确的情绪词），
 * 不猜「光 / 心 / 梦」这类高频字——画像里误判比漏判更伤。
 */
const KEYWORD_RULES: Array<{ dim: TagDim; value: string; re: RegExp }> = [
  // 主题：来源 / 体裁
  { dim: 'theme', value: 'acg', re: /(二次元|acg|动漫)/i },
  { dim: 'theme', value: 'anime', re: /(动画|アニメ|anime|番剧|主題歌|主题歌)/i },
  { dim: 'theme', value: 'game', re: /(游戏|手游|原神|genshin|崩坏|星穹铁道|英雄联盟|王者荣耀|valorant)/i },
  { dim: 'theme', value: 'ost', re: /(\bost\b|原声|サントラ|soundtrack|剧场版|劇場版|映画|电视剧|电影主题)/i },
  { dim: 'theme', value: 'cover', re: /(翻唱|cover|弹唱|指弹|改编版)/i },
  // 场景
  { dim: 'scene', value: 'live', re: /(现场|演唱会|\blive\b|unplugged|不插电)/i },
  { dim: 'scene', value: 'sleep', re: /(摇篮曲|lullaby|助眠|白噪音|晚安曲)/i },
  { dim: 'scene', value: 'sport', re: /(运动|健身|跑步|\bworkout\b|\brunning\b)/i },
  // 情感
  { dim: 'mood', value: 'sad', re: /(泪|涙|哭|伤心|离别|離れ|遗憾|再见|悲|\bcry\b|\btears\b|goodbye|さよなら|이별|눈물)/i },
  { dim: 'mood', value: 'healing', re: /(治愈|温柔|暖心|healing)/i },
  { dim: 'mood', value: 'hype', re: /(热血|燃向|战斗|战歌|battle|\bfighter\b|\bfire\b)/i },
  { dim: 'mood', value: 'romantic', re: /(浪漫|告白|恋|好き|\blove\b|사랑)/i },
  { dim: 'mood', value: 'happy', re: /(欢快|快乐|행복|\bhappy\b|celebration|庆)/i },
  { dim: 'mood', value: 'chill', re: /(\bchill\b|慵懒)/i },
  { dim: 'mood', value: 'nostalgic', re: /(怀旧|回忆|memory|\bremember\b|那一年|그리움)/i },
  { dim: 'mood', value: 'lonely', re: /(孤独|寂寞|\blonely\b|\balone\b)/i },
  // 风格
  { dim: 'style', value: 'rock', re: /(摇滚|\brock\b|バンド|乐队版)/i },
  { dim: 'style', value: 'electronic', re: /(电子|edm|synth)/i },
  { dim: 'style', value: 'hiphop', re: /(说唱|嘻哈|\brap\b|hip-?hop)/i },
  { dim: 'style', value: 'jazz', re: /(爵士|\bjazz\b)/i },
  { dim: 'style', value: 'classical', re: /(古典|classical|交响|symphony|sonata|协奏曲)/i },
  { dim: 'style', value: 'metal', re: /(\bmetal\b|金属乐)/i },
  { dim: 'style', value: 'folk', re: /(民谣|\bfolk\b|acoustic)/i },
  { dim: 'style', value: 'piano', re: /(钢琴|piano)/i },
];

/** 明确的乐队（摇滚 / 摇滚向 J-Pop）：艺人名一出现就补一个 rock */
const BAND_RE =
  /(king\s*gnu|one\s*ok\s*rock|radwimps|bump\s*of\s*chicken|mrs\.?\s*green\s*apple|hige\s*dandism|髭男|togenashi|トゲナシ|結束バンド|结束乐队|kessoku|mygo|nomelon|sakanaction|asian\s*kung\s*fu|back\s*number|the\s*yellow\s*monkey|\bspitz\b|ellegarden|girls\s*band\s*cry|孤独摇滚)/i;

/** 动画向艺人（アニソン 歌手）：名字一出现，主题补「二次元 / 动画」 */
const ANISON_RE = /(aimer|\blisa\b|結束バンド|结束乐队|kessoku|togenashi|トゲナシ|mygo|girls\s*band\s*cry|fripSide|水樹奈々|さユり|ナナヲアカリ)/i;

/** 艺人流派补丁：词表没覆盖到、但库里曲目多的几个（按艺人定流派是行业通行的标注方式） */
const ARTIST_STYLE_EXTRA: Array<{ re: RegExp; style: string }> = [
  { re: /alec\s*benjamin/i, style: 'folk' },
  { re: /jvke/i, style: 'pop' },
  { re: /f\(x\)/i, style: 'kpop' },
  { re: /bts|防弹少年团/i, style: 'kpop' },
  { re: /宇多田|utada/i, style: 'jpop' },
  { re: /lana\s*del\s*rey|taylor\s*swift|ed\s*sheeran|bruno\s*mars/i, style: 'pop' },
];

/* --------------------------- 证据分级 --------------------------- */

/**
 * 证据来源。语种以外，**歌单标签也直接算进曲目维度**（用户口径：标签是平台/导入给的，
 * 项目只负责统计），但它是**最弱**的一级：曲目自身的词表 / 艺人流派 / 手打 / 播放行为都排在它前面，
 * 同一个 (维度,值) 碰撞时永远是更强的证据赢。
 */
export type TagSrc = 'lang' | 'tag' | 'playlist' | 'rule' | 'artist' | 'behavior' | 'user';

export const SRC_LABELS: Record<TagSrc, string> = {
  lang: '语种判定',
  tag: '曲目标签',
  playlist: '歌单标签',
  rule: '标题词表',
  artist: '艺人流派',
  behavior: '播放行为',
  user: '手动',
};

const SRC_RANK: Record<TagSrc, number> = { playlist: 1, artist: 2, lang: 3, rule: 3, tag: 4, behavior: 5, user: 6 };

export function tagSrcOf(raw: unknown): TagSrc {
  const v = String(raw ?? '').trim();
  return v === 'lang' || v === 'tag' || v === 'playlist' || v === 'rule' || v === 'artist' || v === 'behavior' || v === 'user'
    ? v
    : 'rule';
}

/** 每一维最多留几个值（多了对画像没帮助，只会让图表糊） */
const MAX_PER_DIM = 3;

export interface DimTag {
  dim: TagDim;
  value: string;
  src: TagSrc;
}

export interface TagInput {
  title: string;
  artist: string;
  album?: string;
  /** tracks.is_instrumental（伴奏 / 纯音乐印记） */
  instrumental?: boolean;
  /** 已判定 / 已落库的语种；空则内部兜一次 detectLanguage */
  language?: TrackLanguage | '';
  /** 曲目自身 tags_json（用户给这首曲子打的标签） */
  trackTags?: string[];
  /**
   * 所属歌单的标签（**调用方已按区分度过滤**：覆盖全库 ≥80% 的写法先剔除，见 rebuildTags）。
   * 只影响风格 / 场景 / 情感 / 主题；语种永远不吃标签（单源 tracks.language）。
   */
  playlistTags?: string[];
}

/**
 * 单曲五维推导（纯函数，不碰库）。
 * 顺序 = 证据由强到弱；同 (维度,值) 只留最强的那条来源。
 */
export function deriveTags(input: TagInput): DimTag[] {
  const out = new Map<string, DimTag>();
  const add = (dim: TagDim, value: string, src: TagSrc): void => {
    if (!VOCAB[dim] || !VOCAB[dim][value]) return;
    const key = `${dim}\u0001${value}`;
    const cur = out.get(key);
    if (!cur || SRC_RANK[src] > SRC_RANK[cur.src]) out.set(key, { dim, value, src });
  };

  const instrumental = Boolean(input.instrumental);
  const lang =
    normalizeLanguage(input.language) || detectLanguage({ title: input.title, artist: input.artist, instrumental }).lang;

  /* 1. 语种：单源，只吃 langdet（手改 / 平台 / 歌词 / 规则四级已在那一层判好） */
  add('lang', lang, 'lang');
  if (instrumental || lang === 'instrumental') add('style', 'instrumental', 'rule');

  /* 2. 曲目自身标签 */
  for (const raw of input.trackTags || []) {
    for (const [dim, value] of mapLegacyTag(raw)) add(dim, value, 'tag');
  }

  /* 3. 标题 / 专辑词表 */
  const text = `${input.title} ${input.album || ''}`;
  for (const r of KEYWORD_RULES) if (r.re.test(text)) add(r.dim, r.value, 'rule');

  /* 4. 艺人流派先验（复用 langdet 词边界词典，彻底杜绝 Madonna/Illenium/Bon Iver/Alec Benjamin 子串误判） */
  const artist = String(input.artist || '');
  if (artist) {
    const artHit = matchArtistDict(artist, false);
    if (artHit?.lang === 'ko') add('style', 'kpop', 'artist');
    if (artHit?.lang === 'ja') add('style', 'jpop', 'artist');
    if (BAND_RE.test(artist)) add('style', 'rock', 'artist');
    if (ANISON_RE.test(artist)) {
      add('theme', 'acg', 'artist');
      add('theme', 'anime', 'artist');
    }
    for (const extra of ARTIST_STYLE_EXTRA) if (extra.re.test(artist)) add('style', extra.style, 'artist');
  }

  /* 5. 所属歌单的标签（集合级，最弱一级；语种维不吃，因为语种单源） */
  for (const raw of input.playlistTags || []) {
    for (const [dim, value] of mapLegacyTag(raw)) if (dim !== 'lang') add(dim, value, 'playlist');
  }

  /* 6. 语种先验兜底：前面一条风格都没落到，才按语种给一个大类桶（标 lang 级，弱证据） */
  const hasStyle = [...out.values()].some((t) => t.dim === 'style');
  if (!hasStyle) {
    if (lang === 'ja') add('style', 'jpop', 'lang');
    else if (lang === 'ko') add('style', 'kpop', 'lang');
    else if (lang === 'zh') add('style', 'cpop', 'lang');
    else if (lang === 'instrumental') add('style', 'instrumental', 'lang');
  }
  /* 纯音乐 → 情感先验（器乐没有歌词，「平静」是它最稳的一条；标 rule 级） */
  if (instrumental || lang === 'instrumental') add('mood', 'calm', 'rule');

  /* 每维截断：先按来源强度，再按维度顺序 */
  const perDim = new Map<TagDim, number>();
  const kept: DimTag[] = [];
  for (const t of [...out.values()].sort((a, b) => SRC_RANK[b.src] - SRC_RANK[a.src])) {
    const n = perDim.get(t.dim) || 0;
    if (n >= MAX_PER_DIM) continue;
    perDim.set(t.dim, n + 1);
    kept.push(t);
  }
  return kept.sort(
    (a, b) => TAG_DIMS.indexOf(a.dim) - TAG_DIMS.indexOf(b.dim) || SRC_RANK[b.src] - SRC_RANK[a.src]
  );
}

/* ------------------------------- 落库 ------------------------------- */

/** 规则版本：推导规则改动后 +1，启动时靠 meta 标记判断要不要全量重跑 */
export const TAGDIM_VERSION = 'tagdim_v2';

export interface RebuildResult {
  tracks: number;
  rows: number;
  languageFilled: number;
  /** 计入曲目维度的歌单标签写法数（区分度过滤之后） */
  playlistTagsUsed: number;
  /** 因「覆盖全库 ≥80%、没有区分度」被剔除的写法数 */
  playlistTagsSkipped: number;
  tookMs: number;
}

interface TrackRow {
  ti: number;
  title: string;
  artist: string;
  album: string;
  tags_json: string;
  is_instrumental: number;
  language: string;
  language_src: string;
}

/** 歌单标签覆盖超过曲库的这个比例 → 没有区分度，不计入曲目维度 */
const PLAYLIST_TAG_MAX_COVERAGE = 0.8;

/**
 * 每张歌单带的标签 → 两张表：
 *   `byPlaylist`：playlist_id → 标签（原样）
 *   `coverage`：归一化写法 → 覆盖的曲目数（去重）
 * 用于「区分度过滤」：所有歌单都挂的标签（库里 `韩语`/`流行` 各覆盖 95%）对单曲毫无信息量。
 */
function readPlaylistTags(db: Db, totalTracks: number): {
  byPlaylist: Map<number, Array<{ raw: string; key: string; discriminative: boolean }>>;
  used: number;
  skipped: number;
  total: number;
} {
  const pls = db.prepare(`SELECT id, tags_json FROM playlists`).all() as Array<{ id: number; tags_json: string }>;
  const members = new Map<number, number[]>();
  for (const r of db
    .prepare(`SELECT playlist_id, ti FROM playlist_tracks`)
    .all() as Array<{ playlist_id: number; ti: number }>) {
    const arr = members.get(r.playlist_id);
    if (arr) arr.push(r.ti);
    else members.set(r.playlist_id, [r.ti]);
  }

  const coveredTracks = new Map<string, Set<number>>();
  const byPlaylist = new Map<number, Array<{ raw: string; key: string; discriminative: boolean }>>();
  const seen = new Set<string>();

  for (const p of pls) {
    const tags = parseJson<string[]>(p.tags_json, []);
    const tis = members.get(p.id) || [];
    const list: Array<{ raw: string; key: string; discriminative: boolean }> = [];
    for (const raw of tags) {
      const key = normTag(raw);
      if (!key || !LEGACY_TAGS[key]) continue;
      seen.add(key);
      const set = coveredTracks.get(key) || new Set<number>();
      tis.forEach((ti) => set.add(ti));
      coveredTracks.set(key, set);
      list.push({ raw, key, discriminative: true });
    }
    byPlaylist.set(p.id, list);
  }

  let used = 0;
  let skipped = 0;
  for (const [key, set] of coveredTracks) {
    const rate = totalTracks ? set.size / totalTracks : 0;
    const ok = rate < PLAYLIST_TAG_MAX_COVERAGE;
    if (ok) used += 1;
    else skipped += 1;
    // 同一个写法可能出现在多张歌单里，统一按覆盖度定性
    for (const list of byPlaylist.values()) for (const t of list) if (t.key === key) t.discriminative = ok;
  }
  return { byPlaylist, used, skipped, total: seen.size };
}

/**
 * 全量重建五维标签（幂等）。
 *
 *  - **歌单标签会计入曲目维度**（用户口径：标签是平台/导入给的，项目只负责统计），
 *    但只收「有区分度」的写法：覆盖全库 ≥80% 的（`韩语`/`流行` 这种每张歌单都挂的）不计入，
 *    否则等于给所有歌一个同样的标签，分类没有意义；
 *  - 语种维永不吃标签（单源 `tracks.language`）；
 *  - 手工标签（src='user'）永远保留，重建只清机器行；
 *  - 顺手补 `tracks.language` 空值的行（走 applyLanguage 的证据等级，手改 / 平台 / 歌词不会被降级）。
 */
export function rebuildTags(db: Db): RebuildResult {
  const started = Date.now();
  const tracks = db
    .prepare(`SELECT ti, title, artist, album, tags_json, is_instrumental, language, language_src FROM tracks ORDER BY ti`)
    .all() as unknown as TrackRow[];
  const plInfo = readPlaylistTags(db, tracks.length);

  /** ti → 它所属歌单里「有区分度」的标签（单次扫描 playlist_tracks，消除 N+1） */
  const tiTags = new Map<number, string[]>();
  const goodByPl = new Map<number, string[]>();
  for (const [playlistId, tags] of plInfo.byPlaylist) {
    const good = tags.filter((t) => t.discriminative).map((t) => t.raw);
    if (good.length) goodByPl.set(playlistId, good);
  }
  if (goodByPl.size) {
    const ptRows = db.prepare(`SELECT playlist_id, ti FROM playlist_tracks`).all() as Array<{ playlist_id: number; ti: number }>;
    for (const r of ptRows) {
      const good = goodByPl.get(r.playlist_id);
      if (!good) continue;
      const cur = tiTags.get(r.ti);
      if (cur) {
        for (const t of good) if (!cur.includes(t)) cur.push(t);
      } else tiTags.set(r.ti, [...good]);
    }
  }

  const del = db.prepare(`DELETE FROM track_tags WHERE ti = ? AND src <> 'user'`);
  const ins = db.prepare(
    `INSERT INTO track_tags (ti, dim, value, label, src) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(ti, dim, value) DO UPDATE SET label = excluded.label, src = excluded.src,
       updated_at = datetime('now','localtime')
     WHERE track_tags.src <> 'user'`
  );

  let rows = 0;
  let languageFilled = 0;

  tx(db, () => {
    for (const t of tracks) {
      let lang = normalizeLanguage(t.language);
      if (!lang) {
        const v = detectLanguage({ title: t.title, artist: t.artist, instrumental: Boolean(t.is_instrumental) }).lang;
        applyLanguage(db, t.ti, v, 'auto');
        lang = v;
        languageFilled += 1;
      }
      del.run(t.ti);
      const tags = deriveTags({
        title: t.title,
        artist: t.artist,
        album: t.album,
        instrumental: Boolean(t.is_instrumental),
        language: lang,
        trackTags: parseJson<string[]>(t.tags_json, []),
        playlistTags: tiTags.get(t.ti) || [],
      });
      for (const tag of tags) {
        ins.run(t.ti, tag.dim, tag.value, valueLabel(tag.dim, tag.value), tag.src);
        rows += 1;
      }
    }
    const at = new Date().toISOString();
    db.prepare(
      `INSERT INTO meta (key, value) VALUES ('${TAGDIM_VERSION}', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(at);
    db.prepare(
      `INSERT INTO meta (key, value) VALUES ('tagdim_build_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run(at);
  });

  return {
    tracks: tracks.length,
    rows,
    languageFilled,
    playlistTagsUsed: plInfo.used,
    playlistTagsSkipped: plInfo.skipped,
    tookMs: Date.now() - started,
  };
}

/**
 * 启动时的一次性回填：meta 里没有当前版本标记才全量跑一遍。
 * 规则升级（TAGDIM_VERSION +1）后自动重跑；手工标签不受影响。
 */
export function backfillTags(db: Db, version = TAGDIM_VERSION): RebuildResult | null {
  try {
    const done = (db.prepare(`SELECT value FROM meta WHERE key = ?`).get(version) as { value?: string } | undefined)?.value;
    if (done) return null;
    return rebuildTags(db);
  } catch {
    return null;
  }
}

/* ------------------------------ 手工 / 批量标签 ------------------------------ */

export function setUserTag(db: Db, ti: number, dim: unknown, value: unknown): DimTag {
  if (!isTagDim(dim)) throw new Error(`维度只能是 ${TAG_DIMS.join(' / ')}（收到 ${String(dim)}）`);
  const raw = String(value ?? '').trim();
  if (!raw) throw new Error('取值不能为空');
  const exists = db.prepare(`SELECT ti FROM tracks WHERE ti = ?`).get(ti) as { ti: number } | undefined;
  if (!exists) throw new Error(`没有 ti=${ti} 的曲目`);
  const val = normalizeTagValue(dim, raw);
  db.prepare(
    `INSERT INTO track_tags (ti, dim, value, label, src) VALUES (?, ?, ?, ?, 'user')
     ON CONFLICT(ti, dim, value) DO UPDATE SET label = excluded.label, src = 'user', updated_at = datetime('now','localtime')`
  ).run(ti, dim, val, valueLabel(dim, val));
  return { dim, value: val, src: 'user' };
}

/** 增量重算指定几首曲目的五维标签（单曲改元数据/改语种/单曲入库后秒级同步，不必重建全库） */
export function rebuildTrackTags(db: Db, tis: number[]): number {
  const unique = [...new Set(tis.filter((n) => Number.isFinite(n)))];
  if (!unique.length) return 0;
  const totalTracks = Number((db.prepare(`SELECT COUNT(*) AS c FROM tracks`).get() as { c: number })?.c || 0);
  const plInfo = readPlaylistTags(db, totalTracks);
  const goodByPl = new Map<number, string[]>();
  for (const [pid, tags] of plInfo.byPlaylist) {
    const good = tags.filter((t) => t.discriminative).map((t) => t.raw);
    if (good.length) goodByPl.set(pid, good);
  }
  const selTrack = db.prepare(
    `SELECT ti, title, artist, album, tags_json, is_instrumental, language, language_src FROM tracks WHERE ti = ?`
  );
  const selPl = db.prepare(`SELECT DISTINCT playlist_id FROM playlist_tracks WHERE ti = ?`);
  const del = db.prepare(`DELETE FROM track_tags WHERE ti = ? AND src <> 'user'`);
  const ins = db.prepare(
    `INSERT INTO track_tags (ti, dim, value, label, src) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(ti, dim, value) DO UPDATE SET label = excluded.label, src = excluded.src,
       updated_at = datetime('now','localtime')
     WHERE track_tags.src <> 'user'`
  );
  let rows = 0;
  tx(db, () => {
    for (const ti of unique) {
      const t = selTrack.get(ti) as unknown as TrackRow | undefined;
      if (!t) continue;
      let lang = normalizeLanguage(t.language);
      if (!lang) {
        lang = detectLanguage({ title: t.title, artist: t.artist, instrumental: Boolean(t.is_instrumental) }).lang;
        applyLanguage(db, t.ti, lang, 'auto');
      }
      const plTags: string[] = [];
      for (const p of selPl.all(ti) as Array<{ playlist_id: number }>) {
        for (const g of goodByPl.get(p.playlist_id) || []) {
          if (!plTags.includes(g)) plTags.push(g);
        }
      }
      del.run(t.ti);
      const tags = deriveTags({
        title: t.title,
        artist: t.artist,
        album: t.album,
        instrumental: Boolean(t.is_instrumental),
        language: lang,
        trackTags: parseJson<string[]>(t.tags_json, []),
        playlistTags: plTags,
      });
      for (const tag of tags) {
        ins.run(t.ti, tag.dim, tag.value, valueLabel(tag.dim, tag.value), tag.src);
        rows += 1;
      }
    }
  });
  return rows;
}

export function removeUserTag(db: Db, ti: number, dim: unknown, value: unknown): boolean {
  if (!isTagDim(dim)) throw new Error(`维度只能是 ${TAG_DIMS.join(' / ')}`);
  const val = normalizeTagValue(dim, value);
  const info = db
    .prepare(`DELETE FROM track_tags WHERE ti = ? AND dim = ? AND value = ?`)
    .run(ti, dim, val);
  return Number(info.changes) > 0;
}

/**
 * 批量落标签：给一批曲目打同一个维度值（src='user' —— 这是用户明确意图，重建不会抹掉）。
 * 「把这张歌单的 ACG 落到曲目」「整张歌单标记为通勤」都走它。
 */
export function setUserTagBulk(db: Db, tis: number[], dim: unknown, value: unknown): { dim: TagDim; value: string; tagged: number } {
  if (!isTagDim(dim)) throw new Error(`维度只能是 ${TAG_DIMS.join(' / ')}`);
  const unique = [...new Set(tis.filter((n) => Number.isFinite(n)))];
  if (!unique.length) throw new Error('没有可打标签的曲目');
  const ins = db.prepare(
    `INSERT INTO track_tags (ti, dim, value, label, src) VALUES (?, ?, ?, ?, 'user')
     ON CONFLICT(ti, dim, value) DO UPDATE SET label = excluded.label, src = 'user', updated_at = datetime('now','localtime')`
  );
  const val = normalizeTagValue(dim, value);
  const label = valueLabel(dim, val);
  let tagged = 0;
  tx(db, () => {
    for (const ti of unique) {
      const exists = db.prepare(`SELECT ti FROM tracks WHERE ti = ?`).get(ti) as { ti: number } | undefined;
      if (!exists) continue;
      ins.run(ti, dim, val, label);
      tagged += 1;
    }
  });
  return { dim, value: val, tagged };
}

/**
 * 批量撤销手工标签（与 setUserTagBulk 成对：落错了整批撤回）。
 * 只删 src='user' 的行；机器推导出来的行不受影响（它们下一次重建会自己回来）。
 */
export function removeUserTagBulk(
  db: Db,
  tis: number[],
  dim: unknown,
  value: unknown
): { dim: TagDim; value: string; removed: number } {
  if (!isTagDim(dim)) throw new Error(`维度只能是 ${TAG_DIMS.join(' / ')}`);
  const unique = [...new Set(tis.filter((n) => Number.isFinite(n)))];
  if (!unique.length) throw new Error('没有可撤销的曲目');
  const val = normalizeTagValue(dim, value);
  const del = db.prepare(`DELETE FROM track_tags WHERE ti = ? AND dim = ? AND value = ? AND src = 'user'`);
  let removed = 0;
  tx(db, () => {
    for (const ti of unique) removed += Number(del.run(ti, dim, val).changes);
  });
  return { dim, value: val, removed };
}

/** 单曲的标签（校对 / 详情面板用） */
export function trackTags(db: Db, ti: number): DimTag[] {
  const rows = db
    .prepare(`SELECT dim, value, src FROM track_tags WHERE ti = ? ORDER BY dim, src DESC, value`)
    .all(ti) as Array<{ dim: string; value: string; src: string }>;
  return rows.filter((r) => isTagDim(r.dim)).map((r) => ({ dim: r.dim as TagDim, value: r.value, src: tagSrcOf(r.src) }));
}

/* ------------------------------- 标签归位 ------------------------------- */

export interface InventoryTagDTO {
  raw: string;
  /** 归到的维度（一个标签最多出现在几个维度里就有几条） */
  dim: TagDim;
  value: string;
  label: string;
  /** 挂了这个标签的歌单数 */
  playlists: number;
  /** 这些歌单一共覆盖的曲目数（去重） */
  tracks: number;
  /** tracks / 曲库曲目：这个写法覆盖了曲库多大一块 */
  coverage: number;
  /**
   * 是否计入曲目维度。false 有两种原因：
   *   · 语种维永远不计入（语种单源 tracks.language）；
   *   · 覆盖全库 ≥80% 的写法没有区分度（每张歌单都挂，等于给所有歌打同一个标签）。
   */
  counted: boolean;
  /** 不计入时的原因（给界面写人话用） */
  skipReason: string;
  /** 这个标签挂在哪些歌单上 */
  targets: Array<{ playlistId: number; title: string; tracks: number }>;
  /** 该 (维度,值) 是否已经有用户手打的落库 */
  applied: boolean;
}

export interface TagInventoryDTO {
  /** 现存自由标签总数（去重后的写法数） */
  totalTags: number;
  dims: Array<{ dim: TagDim; label: string; tags: InventoryTagDTO[] }>;
  /** 认不出维度的写法：原样列出来（不猜、不丢） */
  unmapped: string[];
}

/**
 * 现有自由标签「按 5 大维度归位」：歌单 tags_json + 曲目 tags_json + 画像标签全扫一遍，
 * 每个写法落到维度里，并带出「挂了几张歌单 / 覆盖多少曲目」。
 * 这一份是**集合级**视图（不参与曲目画像），专门用来回答「我打的标签都归到哪一维了」。
 */
export function tagInventory(db: Db): TagInventoryDTO {
  const pls = db.prepare(`SELECT id, title, tags_json FROM playlists`).all() as Array<{
    id: number;
    title: string;
    tags_json: string;
  }>;
  const pt = db.prepare(`SELECT playlist_id, ti FROM playlist_tracks`).all() as Array<{ playlist_id: number; ti: number }>;
  const members = new Map<number, number[]>();
  for (const r of pt) {
    const arr = members.get(r.playlist_id);
    if (arr) arr.push(r.ti);
    else members.set(r.playlist_id, [r.ti]);
  }
  /** 已经手打落库的 (维度,值) —— 统计页据此显示「已落」并可一键撤销 */
  const appliedKeys = new Set(
    (db.prepare(`SELECT DISTINCT dim, value FROM track_tags WHERE src = 'user'`).all() as Array<{
      dim: string;
      value: string;
    }>).map((r) => `${r.dim}\u0001${r.value}`)
  );

  interface Acc {
    raw: string;
    dim: TagDim;
    value: string;
    targets: Map<number, { title: string; tracks: number }>;
    tracks: Set<number>;
  }
  const acc = new Map<string, Acc>();
  const seen = new Set<string>();
  const unmapped = new Set<string>();

  const bump = (raw: string, tag: [TagDim, string], playlist?: { id: number; title: string }, tis?: number[]): void => {
    const [dim, value] = tag;
    const k = `${dim}\u0001${raw}`;
    let a = acc.get(k);
    if (!a) {
      a = { raw, dim, value, targets: new Map(), tracks: new Set<number>() };
      acc.set(k, a);
    }
    if (playlist) {
      const cur = a.targets.get(playlist.id);
      const n = (tis || []).length;
      if (cur) cur.tracks = Math.max(cur.tracks, n);
      else a.targets.set(playlist.id, { title: playlist.title, tracks: n });
    }
    (tis || []).forEach((ti) => a.tracks.add(ti));
  };

  const scan = (raw: string, playlist?: { id: number; title: string }, tis?: number[]): void => {
    const key = normTag(raw);
    if (!key) return;
    seen.add(String(raw).trim());
    const mapped = LEGACY_TAGS[key];
    if (!mapped) {
      unmapped.add(String(raw).trim());
      return;
    }
    for (const tag of mapped) bump(String(raw).trim(), tag, playlist, tis);
  };

  for (const p of pls) {
    const tags = parseJson<string[]>(p.tags_json, []);
    const tis = members.get(p.id) || [];
    for (const t of tags) scan(t, { id: p.id, title: p.title }, tis);
  }
  // 曲目自身标签（不隶属歌单，按「覆盖 1 首」计）
  const trackTagsRows = db
    .prepare(`SELECT ti, tags_json FROM tracks WHERE tags_json <> '' AND tags_json <> '[]'`)
    .all() as Array<{ ti: number; tags_json: string }>;
  for (const r of trackTagsRows) for (const t of parseJson<string[]>(r.tags_json, [])) scan(t, undefined, [r.ti]);

  const totalTracks = Number((db.prepare(`SELECT COUNT(*) AS c FROM tracks`).get() as { c: number }).c || 0);
  const dims = TAG_DIMS.map((dim) => ({
    dim,
    label: DIM_LABELS[dim],
    tags: [...acc.values()]
      .filter((a) => a.dim === dim)
      .map<InventoryTagDTO>((a) => {
        const coverage = totalTracks ? a.tracks.size / totalTracks : 0;
        const langSkip = dim === 'lang';
        const broad = coverage >= PLAYLIST_TAG_MAX_COVERAGE;
        return {
          raw: a.raw,
          dim,
          value: a.value,
          label: valueLabel(dim, a.value),
          playlists: a.targets.size,
          tracks: a.tracks.size,
          coverage: Number(coverage.toFixed(3)),
          counted: !langSkip && !broad,
          skipReason: langSkip
            ? '语种另算（服务端逐首判定），不吃歌单标签'
            : broad
              ? `覆盖曲库 ${Math.round(coverage * 100)}%，每张歌单都挂，给不出区分度`
              : '',
          targets: [...a.targets.entries()].map(([playlistId, t]) => ({ playlistId, title: t.title, tracks: t.tracks })),
          applied: appliedKeys.has(`${dim}\u0001${a.value}`),
        };
      })
      .sort((x, y) => y.tracks - x.tracks || x.raw.localeCompare(y.raw)),
  }));

  return { totalTags: seen.size, dims, unmapped: [...unmapped] };
}

/* ------------------------------- 统计 ------------------------------- */

/** 曲目播放次数（ti → n），给每条标签算权重 */
function playsByTrack(db: Db): Map<number, number> {
  const rows = db.prepare(`SELECT ti, COUNT(*) AS c FROM play_history GROUP BY ti`).all() as Array<{ ti: number; c: number }>;
  const out = new Map<number, number>();
  for (const r of rows) out.set(r.ti, Number(r.c));
  return out;
}

/** 收听时段 → 场景（行为证据）：22-5 深夜 / 6-9·17-19 通勤 / 其余工作学习。≥2 次播放且占比 ≥60% 才认。 */
function behaviorScenes(db: Db): Map<number, { value: string; plays: number }> {
  const rows = db.prepare(`SELECT ti, played_at FROM play_history`).all() as Array<{ ti: number; played_at: string }>;
  const buckets = new Map<number, Record<string, number>>();
  for (const r of rows) {
    const m = /[ T](\d{1,2}):/.exec(r.played_at || '');
    const h = m ? Number(m[1]) : 0;
    if (!Number.isFinite(h) || h < 0 || h > 23) continue;
    const bucket = h >= 22 || h < 5 ? 'night' : h >= 6 && h <= 9 ? 'commute' : h >= 17 && h <= 19 ? 'commute' : 'work';
    const b = buckets.get(r.ti) || {};
    b[bucket] = (b[bucket] || 0) + 1;
    buckets.set(r.ti, b);
  }
  const out = new Map<number, { value: string; plays: number }>();
  for (const [ti, b] of buckets) {
    const total = Object.values(b).reduce((n, c) => n + c, 0);
    if (total < 2) continue;
    const [value, count] = Object.entries(b).sort((a, c) => c[1] - a[1])[0];
    if (count / total >= 0.6) out.set(ti, { value, plays: count });
  }
  return out;
}

export interface TagRowDTO {
  value: string;
  label: string;
  /** 该值下的曲目数 */
  tracks: number;
  /** 该值下的播放次数 */
  plays: number;
  /** tracks / 曲库曲目 */
  share: number;
  /** 可播放队列（最多 40 首，按播放次数降序） */
  list: number[];
  /** 这个值有哪些证据来源 */
  srcs: TagSrc[];
  /** 是不是「其他」汇总行 */
  rest?: boolean;
}

export interface TagDimDTO {
  dim: TagDim;
  label: string;
  note: string;
  /** 这一维有标签的曲目数 / 曲库曲目数 */
  covered: number;
  total: number;
  unlabeled: number;
  rows: TagRowDTO[];
}

export interface TagStatsDTO {
  builtAt: string;
  totalTracks: number;
  /** 至少一个维度有标签的曲目数 */
  labeledTracks: number;
  dims: TagDimDTO[];
  /** 画像主轴：每一维的第一名（没有就 value 为空串） */
  portrait: Array<{ dim: TagDim; label: string; value: string; valueLabel: string; share: number }>;
  /** 现有自由标签的归位视图（集合级） */
  inventory: TagInventoryDTO;
}

/** 每维最多单独列几个值，其余并进「其他」 */
const MAX_ROWS_PER_DIM = 6;

/**
 * 五维统计（统计页 / 画像的唯一出口）。
 *
 * 口径：
 *   · 曲目数 = track_tags 里该 (维度,值) 的曲目数（去重）；
 *   · 播放次数 = play_history 联表，一首歌听两遍算两次；
 *   · 场景维额外叠加**行为证据**（收听时段），每次现算 —— 今晚多听两首深夜，明天就进图，不用重跑回填。
 */
export function tagStats(db: Db): TagStatsDTO {
  const totalTracks = Number((db.prepare(`SELECT COUNT(*) AS c FROM tracks`).get() as { c: number }).c || 0);
  const plays = playsByTrack(db);
  const behavior = behaviorScenes(db);

  interface Acc {
    tracks: Set<number>;
    plays: number;
    srcs: Set<TagSrc>;
  }
  const acc = new Map<string, Acc>();
  const bump = (dim: TagDim, value: string, ti: number, src: TagSrc, addPlays: number): void => {
    const k = `${dim}\u0001${value}`;
    let a = acc.get(k);
    if (!a) {
      a = { tracks: new Set<number>(), plays: 0, srcs: new Set<TagSrc>() };
      acc.set(k, a);
    }
    if (!a.tracks.has(ti)) {
      a.tracks.add(ti);
      a.plays += addPlays;
    }
    a.srcs.add(src);
  };

  const rows = db.prepare(`SELECT ti, dim, value, src FROM track_tags`).all() as Array<{
    ti: number;
    dim: string;
    value: string;
    src: string;
  }>;
  for (const r of rows) {
    if (!isTagDim(r.dim)) continue;
    bump(r.dim, r.value, r.ti, tagSrcOf(r.src), plays.get(r.ti) || 0);
  }
  for (const [ti, b] of behavior) bump('scene', b.value, ti, 'behavior', b.plays);

  const labeled = new Set<number>();
  const dims: TagDimDTO[] = TAG_DIMS.map((dim) => {
    const coveredAll = new Set<number>();
    const per: TagRowDTO[] = [];
    for (const [k, a] of acc) {
      const [d, value] = k.split('\u0001');
      if (d !== dim) continue;
      a.tracks.forEach((ti) => {
        coveredAll.add(ti);
        labeled.add(ti);
      });
      const list = [...a.tracks].sort((x, y) => (plays.get(y) || 0) - (plays.get(x) || 0) || x - y).slice(0, 40);
      per.push({
        value,
        label: valueLabel(dim, value),
        tracks: a.tracks.size,
        plays: a.plays,
        share: totalTracks ? a.tracks.size / totalTracks : 0,
        list,
        srcs: [...a.srcs],
      });
    }
    per.sort((x, y) => y.plays - x.plays || y.tracks - x.tracks);
    const head = per.slice(0, MAX_ROWS_PER_DIM);
    const tail = per.slice(MAX_ROWS_PER_DIM);
    if (tail.length) {
      const restTracks = new Set<number>();
      let restPlays = 0;
      const restSrcs = new Set<TagSrc>();
      tail.forEach((p) => {
        p.list.forEach((ti) => restTracks.add(ti));
        restPlays += p.plays;
        p.srcs.forEach((s) => restSrcs.add(s));
      });
      head.push({
        value: '__rest__',
        label: `其他 ${tail.length} 个`,
        tracks: restTracks.size,
        plays: restPlays,
        share: totalTracks ? restTracks.size / totalTracks : 0,
        list: [...restTracks].slice(0, 40),
        srcs: [...restSrcs],
        rest: true,
      });
    }
    return {
      dim,
      label: DIM_LABELS[dim],
      note: DIM_NOTES[dim],
      covered: coveredAll.size,
      total: totalTracks,
      unlabeled: Math.max(0, totalTracks - coveredAll.size),
      rows: head,
    };
  });

  const portrait = dims.map((d) => {
    const top = d.rows.find((r) => !r.rest);
    return {
      dim: d.dim,
      label: d.label,
      value: top?.value || '',
      valueLabel: top?.label || '',
      share: top?.share || 0,
    };
  });

  return {
    builtAt:
      (db.prepare(`SELECT value FROM meta WHERE key = 'tagdim_build_at'`).get() as { value?: string } | undefined)?.value || '',
    totalTracks,
    labeledTracks: labeled.size,
    dims,
    portrait,
    inventory: tagInventory(db),
  };
}
