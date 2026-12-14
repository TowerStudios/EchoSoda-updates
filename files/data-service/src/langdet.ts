/**
 * 曲目语种判定（歌单列表 / 语种校对 / 智能拆解 共用同一口径）
 *
 * 为什么不按「标题字符集」一刀切：曲名来自各平台，B 站收藏夹尤其脏——
 *   `Sunset Glow (红霞)`（BIGBANG）  汉字只在括号里，是译名 → 旧口径判成中文
 *   `Looks Can Kill`（IVE）          纯拉丁标题 + 韩团       → 旧口径判成英语
 *   `CRAZY 官方MV—LE SSERAFIM(2024)` 汉字是搬运噪声         → 旧口径判成中文
 * 单看字符集必然判错。所以判定放到服务端算一次、落库到 `tracks.language`，
 * 前端（整合歌曲列表 / 语种校对）只读这一个值，不再各算一套。
 *
 * 判定顺序（先强证据，后弱证据）：
 *   1. 伴奏 / 纯音乐印记                    → instrumental
 *   2. 艺人字段里有谚文 / 假名               → ko / ja
 *   3. 艺人命中「韩日艺人词典」               → ko / ja（含中文写法：太阳TAEYANG、宇多田光、少女时代）
 *   4. 标题（剥掉括号噪声后）里有谚文 / 假名   → ko / ja
 *   5. 标题命中艺人词典                      → ko / ja（`King Gnu「カメレオン」` 这类标题带团名、艺人却是搬运号）
 *   6. 汉字段 vs 拉丁段按字数取多数            → zh / en
 *
 * 词典只收「拉丁标题 + 韩日团体」这种字符集判不出来的组合；中文歌 / 英文歌靠第 6 步就够，
 * 所以词典不追求全，只追求不误伤。
 *
 * 用户手改过的行 `language_src = 'user'`：回填、整单重判、校准都不会覆盖它。
 */
import type { Db } from './db.ts';
import { INSTRUMENTAL_RE } from './instrumental.ts';
import { cleanTitle, toHalfWidth, tradToSimp } from './match.ts';

export type TrackLanguage = 'zh' | 'en' | 'ja' | 'ko' | 'instrumental' | 'other';

export const LANGUAGES: TrackLanguage[] = ['zh', 'en', 'ja', 'ko', 'instrumental', 'other'];

export const LANGUAGE_LABELS: Record<TrackLanguage, string> = {
  zh: '中文',
  en: '英语',
  ja: '日语',
  ko: '韩语',
  instrumental: '纯音乐',
  other: '其他',
};

/** 规整外部传进来的语种值；不认识返回 null */
export function normalizeLanguage(raw: unknown): TrackLanguage | null {
  const v = String(raw ?? '').trim().toLowerCase();
  if (!v) return null;
  if ((LANGUAGES as string[]).includes(v)) return v as TrackLanguage;
  // 允许前端直接传中文标签
  for (const [key, label] of Object.entries(LANGUAGE_LABELS)) if (label === String(raw).trim()) return key as TrackLanguage;
  return null;
}

/* ------------------------------ 字符集 ------------------------------ */

const HANGUL = /[\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\uac00-\ud7af]/;
/**
 * 假名只认「假名字母」：`・`（U+30FB 间隔点）、`ゝゞヽヾ`（叠字符）、`゛゜`（浊点）
 * 都是标点/装饰，不是日文证据——`龍戰ヾKay`、`被动(1996・MV 超清重置)` 这种不能算日语。
 */
const KANA = /[\u3041-\u3096\u30a1-\u30fa]/;
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const LATIN = /[A-Za-z\u00c0-\u024f\u0370-\u03ff]/;

/** 「未知艺人 / 群星」这类占位名不能当语种证据 */
const PLACEHOLDER_ARTIST = /^(未知艺人|未知歌手|未知作者|未知|群星|佚名|无名|unknown(\s*artist)?|various\s*artists?|n\/?a|-|—)$/i;

function count(re: RegExp, s: string): number {
  const m = s.match(new RegExp(re.source, 'g'));
  return m ? m.length : 0;
}

/* --------------------------- 韩日艺人词典 --------------------------- */
/**
 * 只用来补「字符集判不出来」的情况：拉丁标题的韩团、汉字标题的日文歌。
 * key 一律小写；拉丁 key 按「词序列」匹配（`le sserafim` = 两个词），
 * CJK key 按「包含」匹配（`太阳` 会命中 `太阳TAEYANG`）。
 */
export const LATIN_KO = [
  'bigbang', 'blackpink', 'twice', 'bts', 'exo', 'aespa', 'newjeans', 'new jeans', 'itzy',
  'stray kids', 'skz', 'nct', 'nct 127', 'nct dream', 'wayv', 'seventeen', 'le sserafim', 'ive',
  'g i dle', 'gidle', '(g)i-dle', 'mamamoo', 'apink', 'red velvet', 'girls generation', "girls' generation",
  'snsd', 'taeyeon', 'shinee', 'tvxq', 'super junior', '2ne1', 'psy', 'iu', 'zico', 'bibi', 'chungha',
  'sunmi', 'hyuna', 'jessi', 'kard', 'monsta x', 'ateez', 'enhypen', 'tomorrow x together', 'txt',
  'treasure', 'winner', 'ikon', '2pm', 'got7', 'day6', 'nmixx', 'stayc', 'kiss of life', 'illit',
  'babymonster', 'riize', 'zerobaseone', 'boynextdoor', 'boy next door', 'xdinary heroes', 'epik high',
  'akmu', 'bol4', 'crush', 'dean', 'paul kim', 'hyukoh', 'jannabi', 'oh my girl', 'lovelyz', 'gfriend',
  'viviz', 'fromis 9', 'loona', 'izone', 'kep1er', 'weeekly', 'everglow', 'clc', 'pentagon', 'the boyz',
  'astro', 'vixx', 'btob', 'highlight', 'infinite', 'b1a4', 'block b', 'exid', 'aoa', 'girls day',
  'sistar', 't ara', 'kara', 'wonder girls', 'miss a', '4minute', 'f x', 'fx', 'davichi', 'gummy',
  'ailee', 'hyolyn', 'baekhyun', 'taeyang', 'gd', 'g dragon', 'gdragon', 'gd x taeyang', 'big bang',
  'kim jaehwan', 'jung seung hwan', 'naul', 'brown eyed girls', 'brown eyed soul', 'sg wannabe',
  'yerin baek', 'heize', 'suran', 'punch', '10cm', 'jukjae', 'rocoberry', 'standin', 'queenz eye',
  'leellamarz', 'be o', 'somi', 'jeon somi', 'lee hi', 'akmu suhyun', 'park hyo shin', 'ben',
  'jung in', 'lim kim', 'urban zakapa', 'asa', 'say yes', 'joo young', 'soyou', 'sistar19', 'i dle',
];

export const LATIN_JA = [
  'king gnu', 'yoasobi', 'yorushika', 'ado', 'aimer', 'lisa', 'vaundy', 'fujii kaze', 'kenshi yonezu',
  'official hige dandism', 'hige dandism', 'higedan', 'mrs green apple', "mrs. green apple", 'radwimps',
  'bump of chicken', 'one ok rock', 'my first story', 'back number', 'alexandros', 'eve', 'kana boon',
  'kana-boon', 'yama', 'milet', 'macaroni enpitsu', 'zutomayo', 'zutto mayonaka de iinoni',
  'sakanaction', 'spitz', 'mr children', "mr.children", 'b z', "b'z", 'larc en ciel', 'glay',
  'dir en grey', 'babymetal', 'perfume', 'kyary pamyu pamyu', 'yasutaka nakata', 'hoshino gen',
  'aimyon', 'eill', 'natori', 'imase', 'tani yuuki', 'ano', 'chinozo', 'inabakumori', 'majiko',
  'reol', 'kessoku band', 'togenashi togeari', 'mygo', 'girls band cry', 'sumika', 'saucy dog',
  'shishamo', 'asian kung fu generation', 'akfg', 'creepy nuts', 'creep nuts', 'kenshi', 'sukima switch',
  'tuki', 'iri', 'fujii', 'da pump', 'nanase aikawa', 't m revolution', 'boa', 'rie fu', 'utada',
  'hikaru utada', 'sawano hiroyuki', 'hiroyuki sawano', 'hiroshi kitadani', 'kishidan', 'takuya',
  'the yellow monkey', 'androp', 'frederic', 'never young beach', 'suchmos', 'yogee new waves',
  'myth roid', 'she her her hers', 'nomelon nolemon', 'does', 'lmyk', 'sawano hiroyuki nzk',
];

export const CJK_KO = [
  '防弹少年团', '少女时代', '东方神起', '宝儿', '白智英', '太阳', '权志龙', '李知恩', '泰妍', '金泰妍',
  '李洪基', '尹美莱', '朴孝信', '郑承焕', '孝琳', '泫雅', '李夏怡', '全昭弥', '宣美', '安七炫',
  '金范洙', '成始璄', '申升勋', '宋雨琦', '曺薇娟', '田小娟', '金润雅', '韩国歌手', '韩语',
];

export const CJK_JA = [
  '宇多田光', '宇多田', '米津玄師', '米津玄师', '椎名林檎', '星野源', '藤井風', '藤井风', '髭男',
  '結束バンド', '结束乐队', '水曜日のカンパネラ', '澤野弘之', '泽野弘之', '坂本龍一', '坂本龙一',
  '中島美嘉', '中岛美嘉', '安室奈美恵', '安室奈美惠', '浜崎あゆみ', '滨崎步', '大塚愛', '大塚爱',
  '玉置浩二', '谷村新司', '森山直太朗', '柚子', 'きゃりーぱみゅぱみゅ', 'あいみょん', '幾田りら',
  '少女乐队', '哭泣少女乐队', '闺泣', '孤独摇滚', '進撃', '进击的巨人', '高达', '鋼彈', '钢弹',
  '三浦大知', '向井太一', '西原健一郎', '照井順政', '神山羊', '米津', '中田ヤスタカ',
];

interface DictEntry {
  /** 小写词序列（拉丁）或原文（CJK） */
  key: string;
  lang: TrackLanguage;
  /** 拉丁 key 的词数 */
  words: string[];
}

/** 拉丁段切片：只留字母数字，按词拆（提前声明供 buildLatin 使用，修复带标点词典 key 永不命中的 bug） */
function latinWords(text: string): string[] {
  return (toHalfWidth(tradToSimp(text)).toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(Boolean);
}

function buildLatin(list: string[], lang: TrackLanguage): DictEntry[] {
  return list
    .map((k) => ({ key: k, lang, words: latinWords(k) }))
    .filter((e) => e.words.length > 0);
}
function buildCjk(list: string[], lang: TrackLanguage): DictEntry[] {
  return list.map((k) => ({ key: k, lang, words: [] }));
}

const LATIN_DICT: DictEntry[] = [...buildLatin(LATIN_KO, 'ko'), ...buildLatin(LATIN_JA, 'ja')];
const CJK_DICT: DictEntry[] = [...buildCjk(CJK_KO, 'ko'), ...buildCjk(CJK_JA, 'ja')];

/** 常见英文短语型团名：只允许在「艺人字段」命中，禁止在「曲名」里命中（防止把 Say Yes To Heaven / Miss a Thing 判成韩语） */
const TITLE_AMBIGUOUS_MULTI = new Set([
  'miss a',
  'say yes',
  'kiss of life',
  'boy next door',
  'oh my girl',
  'girls day',
  'wonder girls',
  'the boyz',
  'f x',
  'b z',
  't ara',
  'be o',
  'i dle',
  'lee hi',
]);

/** 连续 CJK / 假名 / 谚文段 */
function cjkRuns(text: string): string[] {
  return toHalfWidth(text).match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\u1100-\u11ff]+/g) ?? [];
}

/**
 * 词典命中：拉丁按词序列（1~4 词）比对，CJK 按包含比对；多个命中取「键更长」的那个。
 * 供 tagdim.ts 复用的导出别名 `matchArtistDict` 也在下方暴露，彻底消灭无词边界子串正则误杀。
 */
export function matchArtistDict(text: string, forTitle = false): { lang: TrackLanguage; key: string } | null {
  return dictHit(text, forTitle);
}

function dictHit(text: string, forTitle = false): { lang: TrackLanguage; key: string } | null {
  const words = latinWords(text);
  const whole = words.join(' ');
  let best: { lang: TrackLanguage; key: string } | null = null;
  for (const entry of LATIN_DICT) {
    const n = entry.words.length;
    if (!n || words.length < n) continue;
    const joined = entry.words.join(' ');
    if (n === 1) {
      const key = entry.words[0];
      if (!words.includes(key)) continue;
      // 短的单字 key（`dean` / `crush` / `punch` / `eve` / `ive` / `iu` / `ado` / `ben`…）
      // 只在「整个字段就是它」时算命中 —— 否则 `Dean Lewis`、`Madonna`、`Illenium`、`Alec Benjamin` 全会误判
      if (key.length <= 5 && whole !== key) continue;
      if (forTitle && whole !== key && key.length < 6) continue;
    } else {
      if (forTitle && TITLE_AMBIGUOUS_MULTI.has(joined) && whole !== joined) continue;
      let hit = false;
      for (let i = 0; i + n <= words.length; i++) {
        if (entry.words.every((w, j) => words[i + j] === w)) {
          hit = true;
          break;
        }
      }
      if (!hit) continue;
    }
    if (!best || entry.key.length > best.key.length) best = { lang: entry.lang, key: entry.key };
  }
  const runs = cjkRuns(text);
  if (runs.length) {
    for (const entry of CJK_DICT) {
      if (entry.key.length < 2) continue;
      if (!runs.some((r) => r.includes(entry.key))) continue;
      if (!best || entry.key.length > best.key.length) best = { lang: entry.lang, key: entry.key };
    }
  }
  return best;
}

/* ------------------------------ 平台证据 ------------------------------ */

/**
 * QQ 音乐 `track_info.language` 实测映射（2026-12-11 用 24 首已知语种曲目反推）：
 *   0 国语 / 1 粤语 / 2 闽南语等方言 / 3 日语 / 4 韩语 / 5 英语 / 6 小语种 / 9 纯音乐
 * 没收录的编码（7 / 8 …）一律当「不知道」，交回规则判定，绝不硬猜。
 *
 * 为什么只有 QQ：网易云免费接口的搜索 / 详情 / 艺人详情**都没有语种或地区字段**
 * （实测字段清单见 HANDOFF 第 45 节），QQ 的 `music.pf_song_detail_svr` 才有 platform 权威语种。
 */
const QQ_LANGUAGE: Record<number, TrackLanguage> = {
  0: 'zh',
  1: 'zh',
  2: 'zh',
  3: 'ja',
  4: 'ko',
  5: 'en',
  6: 'other',
  9: 'instrumental',
};

export function languageFromQqCode(code: unknown): TrackLanguage | null {
  const n = Number(code);
  if (!Number.isFinite(n)) return null;
  return QQ_LANGUAGE[n] ?? null;
}

/** LRC 只留正文：去掉 [mm:ss.xx] 时间轴与「作词 : xxx」这类制作信息行 */
function lyricText(lrc: string): string {
  return String(lrc || '')
    .split('\n')
    .map((line) => line.replace(/\[[^\]]*\]/g, ' ').trim())
    .filter((line) => line && !/^(作词|作曲|编曲|制作人|混音|母带|op|sp|lyrics?\s*by|composer|arranger)\b/i.test(line))
    .join('\n');
}

/**
 * 歌词证据：这是「这首歌到底用什么语言唱」最直接的一份材料，而且播放时本来就会拉。
 *   谚文 → ko；假名 → ja；只汉字 → zh（国语/粤语；有中文译文也仍是中文系）；拉丁 → en。
 * 拿不准（没有正文 / 全是符号）返回 null，不写库。
 */
export function languageFromLyrics(lrc: string, _tlyric?: string): TrackLanguage | null {
  const body = lyricText(lrc);
  if (!body) return null;
  const hangul = count(HANGUL, body);
  const kana = count(KANA, body);
  const han = count(HAN, body);
  const latin = count(LATIN, body);
  const total = hangul + kana + han + latin;
  if (total === 0) return null;
  // 比例阈值：防止歌词里偶发 1~2 个假名/谚文符号把整首中/英文歌改判
  if (hangul >= 3 || (hangul > 0 && hangul / total >= 0.05)) return 'ko';
  if (kana >= 3 || (kana > 0 && kana / total >= 0.05)) return 'ja';
  if (han === 0 && latin === 0) return null;
  if (han > 0 && latin > han * 3) return 'en';
  if (han > 0) return 'zh';
  if (latin > 0) return 'en';
  return null;
}

/** 语种来源：手改 > 平台语种 > 歌词文本 > 规则判定 */
export type LangSource = 'auto' | 'lyric' | 'platform' | 'user';

const SRC_RANK: Record<LangSource, number> = { auto: 1, lyric: 2, platform: 3, user: 4 };

export function languageSrcOf(raw: unknown): LangSource {
  const v = String(raw ?? '').trim();
  return v === 'user' || v === 'lyric' || v === 'platform' ? v : 'auto';
}

/**
 * 按证据等级写库：只有新证据等级 ≥ 库里现值时才覆盖（`user` 永远最高，任何自动流程都动不了）。
 * 同等级允许刷新（规则升级后重判、平台标签变了都走这里）。
 */
export function applyLanguage(db: Db, ti: number, lang: unknown, src: LangSource): boolean {
  const next = normalizeLanguage(lang);
  if (!next) return false;
  const row = db.prepare(`SELECT language, language_src FROM tracks WHERE ti = ?`).get(ti) as
    | { language: string; language_src: string }
    | undefined;
  if (!row) return false;
  const curSrc = languageSrcOf(row.language_src);
  const curLang = normalizeLanguage(row.language);
  if (SRC_RANK[src] < SRC_RANK[curSrc]) return false;
  if (curLang === next && curSrc === src) return false;
  db.prepare(`UPDATE tracks SET language = ?, language_src = ? WHERE ti = ?`).run(next, src, ti);
  return true;
}

/* ------------------------------ 判定 ------------------------------ */

export interface LangVerdict {
  lang: TrackLanguage;
  /** 命中的依据（校对窗口/自检里看得到，不参与逻辑） */
  why: string;
}

export interface LangInput {
  title?: string;
  artist?: string;
  /** 库里已有的伴奏标记（instrumental.ts 判的），有的优先用它 */
  instrumental?: boolean;
}

/**
 * 曲目语种判定（纯函数，不查库）。
 * 词典之外的情况一律由标题字符集表决——标题才是「这首歌用什么语言唱」的那句话。
 */
export function detectLanguage(meta: LangInput): LangVerdict {
  const title = String(meta.title ?? '').trim();
  const artist = String(meta.artist ?? '').trim();
  if (meta.instrumental || INSTRUMENTAL_RE.test(title)) return { lang: 'instrumental', why: '伴奏/纯音乐印记' };

  const artistUsable = !!artist && !PLACEHOLDER_ARTIST.test(artist);

  // 2. 艺人本身就是谚文 / 假名
  if (artistUsable) {
    if (HANGUL.test(artist)) return { lang: 'ko', why: '艺人含谚文' };
    if (KANA.test(artist)) return { lang: 'ja', why: '艺人含假名' };
    // 3. 艺人命中韩日词典（含中文写法）
    const hit = dictHit(artist);
    if (hit) return { lang: hit.lang, why: `艺人命中「${hit.key}」` };
  }

  // 4. 标题（剥掉括号噪声 / 官方 MV / 中字 等印记）里的谚文与假名
  const cleaned = cleanTitle(title) || title;
  if (HANGUL.test(cleaned)) return { lang: 'ko', why: '标题含谚文' };
  if (KANA.test(cleaned)) return { lang: 'ja', why: '标题含假名' };

  // 5. 标题里带团名（`King Gnu「カメレオン」`：艺人字段是搬运号）
  const titleHit = dictHit(cleaned, true);
  if (titleHit) return { lang: titleHit.lang, why: `标题命中「${titleHit.key}」` };

  // 6. 汉字 vs 拉丁按字数表决（括号里的译名已在 cleanTitle 里被剥掉，不参与投票）
  const han = count(HAN, cleaned);
  const latin = count(LATIN, cleaned);
  if (han === 0 && latin === 0) {
    // 纯数字/符号标题（`1999`、`1989`）本身没有语言信息，退回艺人字段判
    if (artistUsable) {
      if (HANGUL.test(artist)) return { lang: 'ko', why: '标题无文字，艺人含谚文' };
      if (KANA.test(artist)) return { lang: 'ja', why: '标题无文字，艺人含假名' };
      if (count(HAN, artist) > 0) return { lang: 'zh', why: '标题无文字，艺人含汉字' };
      if (LATIN.test(artist)) return { lang: 'en', why: '标题无文字，艺人拉丁名' };
    }
    return { lang: 'other', why: '没有可判定的文字' };
  }
  // 汉字信息密度远高于拉丁字母（1 个汉字 ≈ 3~4 个拉丁字母），按加权表决避免 `恋爱ing`/`爱你Forever` 被判成英语
  if (han > 0 && han * 3 >= latin) return { lang: 'zh', why: `汉字 ${han} / 拉丁 ${latin}` };
  // 纯拉丁标题 + 韩日艺人写法差异（`白智英` 这类）已在第 3 步兜住；到这里就是英语/其他拉丁
  return { lang: 'en', why: `拉丁 ${latin} / 汉字 ${han}` };
}

/* ------------------------------ 落库 ------------------------------ */

/** 单曲语种写库（重判/回填都走它，`src` 默认 'auto'，并按证据等级判断要不要覆盖） */
export function fillLanguage(
  db: Db,
  ti: number,
  meta: LangInput,
  opts: { src?: LangSource } = {}
): TrackLanguage {
  const v = detectLanguage(meta).lang;
  applyLanguage(db, ti, v, opts.src ?? 'auto');
  return v;
}

/** 用户手改：写 language 且 language_src='user'（回填/重判都不再覆盖） */
export function setUserLanguage(db: Db, ti: number, lang: unknown): TrackLanguage {
  const v = normalizeLanguage(lang);
  if (!v) throw new Error(`语种取值不合法：${String(lang)}`);
  const row = db.prepare(`SELECT ti FROM tracks WHERE ti = ?`).get(ti) as { ti: number } | undefined;
  if (!row) throw new Error(`没有 ti=${ti} 的曲目`);
  db.prepare(`UPDATE tracks SET language = ?, language_src = 'user' WHERE ti = ?`).run(v, ti);
  return v;
}

/** 取消手改：回到规则判定（写 auto，直接落库 —— 这是用户主动降级，不受证据等级约束） */
export function resetLanguage(db: Db, ti: number): TrackLanguage | null {
  const row = db.prepare(`SELECT title, artist, is_instrumental FROM tracks WHERE ti = ?`).get(ti) as
    | { title: string; artist: string; is_instrumental: number }
    | undefined;
  if (!row) return null;
  const v = detectLanguage({ title: row.title, artist: row.artist, instrumental: !!row.is_instrumental }).lang;
  db.prepare(`UPDATE tracks SET language = ?, language_src = 'auto' WHERE ti = ?`).run(v, ti);
  return v;
}

/**
 * 老库一次性回填（靠 meta 里的版本标记只跑一次；规则改了就把版本号 +1）。
 * 只重判「规则判定」的行（`language_src='auto'` / 空）——平台语种、歌词证据、用户手改一律不动。
 */
export function backfillLanguage(db: Db, version = 'lang_backfill_v3'): number {
  try {
    const done = (db.prepare(`SELECT value FROM meta WHERE key = ?`).get(version) as { value?: string } | undefined)?.value;
    if (done) return 0;
    const rows = db
      .prepare(`SELECT ti, title, artist, is_instrumental, language, language_src FROM tracks`)
      .all() as Array<{ ti: number; title: string; artist: string; is_instrumental: number; language: string; language_src: string }>;
    const upd = db.prepare(`UPDATE tracks SET language = ?, language_src = 'auto' WHERE ti = ?`);
    let n = 0;
    db.exec('BEGIN');
    try {
      for (const r of rows) {
        if (languageSrcOf(r.language_src) !== 'auto') continue;
        const v = detectLanguage({ title: r.title, artist: r.artist, instrumental: !!r.is_instrumental }).lang;
        upd.run(v, r.ti);
        n += 1;
      }
      db.prepare(`INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run(version);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return n;
  } catch {
    return 0;
  }
}

/**
 * 整单重判（「语种校对」里的「按规则重判」按钮）：
 * 只重判规则判定过的行，平台语种 / 歌词证据 / 手改的保留；返回每个语种的数量分布。
 */
export function rescanTracks(
  db: Db,
  tis: number[]
): { total: number; changed: number; kept: number; counts: Record<TrackLanguage, number> } {
  const counts: Record<TrackLanguage, number> = { zh: 0, en: 0, ja: 0, ko: 0, instrumental: 0, other: 0 };
  const sel = db.prepare(`SELECT ti, title, artist, is_instrumental, language, language_src FROM tracks WHERE ti = ?`);
  const upd = db.prepare(`UPDATE tracks SET language = ?, language_src = 'auto' WHERE ti = ?`);
  let changed = 0;
  let kept = 0;
  db.exec('BEGIN');
  try {
    for (const ti of tis) {
      const r = sel.get(ti) as
        | { ti: number; title: string; artist: string; is_instrumental: number; language: string; language_src: string }
        | undefined;
      if (!r) continue;
      const src = languageSrcOf(r.language_src);
      let v = normalizeLanguage(r.language);
      if (src === 'auto' || !v) {
        v = detectLanguage({ title: r.title, artist: r.artist, instrumental: !!r.is_instrumental }).lang;
        if (v !== r.language) {
          upd.run(v, r.ti);
          changed += 1;
        }
      } else {
        kept += 1;
      }
      counts[v] = (counts[v] ?? 0) + 1;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { total: tis.length, changed, kept, counts };
}
