/**
 * B 站投稿标题 → 曲名 / 艺人（收藏夹导入的「清洗」环节）。
 *
 * 收藏夹里存的是**视频标题**（`| 《Sunset Glow》- BIGBANG - 视听'`）和**UP 主名**
 * （`歌威賽_grey`、`JLRS-jayfM` 这种搬运号）。直接当「歌曲」入库，列表里的歌手列
 * 就全是搬运号，歌名里还挂着 `|`、`《》`、`- 视听` 这些碎片。
 *
 * 这里把标题按 B 站常见写法拆成 (曲名, 艺人)：
 *   1) 剥 HTML 实体 / 全角归一 / 繁转简；
 *   2) 定位书名号《》或直角引号「」里的曲名（有「主题曲 / 片头曲 / 插曲」时优先引号里那个）；
 *   3) 括号外的剩余片段按分隔符切，前一段当曲名，后面短且不像噪音的一段当艺人；
 *   4) 清理尾部装饰（`- 视听`、`- 完整版`、引号残片、悬空分隔符）；
 *   5) 艺人优先级：标题里拆出来的 > UP 主（且 UP 主不能被识别成搬运号）> 未知艺人。
 *
 * 拆不出来的（「在百万豪装录音棚大声听孙燕姿《天黑黑》」这类前缀文案）艺人留空，
 * 交给 calibrate.ts 联网按曲名把权威艺人 / 专辑补回来 —— 就是「导入后校对」那一步。
 */
import { decodeEntities, primaryArtist, toHalfWidth, tradToSimp } from './match.ts';
import { stripNoise } from './clean.ts';
import { matchArtistDict } from './langdet.ts';

/** UP 主名像「搬运号 / 电台 / 歌单号」而不是歌手本人时的特征 */
const UPLOADER_HINT =
  /(?:^|[_\-.\s])(?:music|radio|channel|official|搬运|精选|歌单|电台|频道|合集|现场)(?:$|[_\-.\s0-9])|搬运|精选|歌单号|音乐台|录音棚|音乐馆|fm(?=$|[_\-.\s0-9])/i;

/** 主题曲 / 片头曲一类的标记词：出现时优先取「」里的曲名 */
const THEME_MARK = /主题曲|片头曲|片尾曲|插曲|推广曲|印象曲|角色歌|\bost\b|音乐原声/i;

/**
 * B 站投稿标题尾部常见的宣传尾巴（不是曲名的一部分）。
 * 收紧的尾巴只允许标点/空白：`…无损】` 这种「噪音在括号里」的情况要留给 stripNoise 处理，
 * 否则会把另一半括号剪掉，剩个 `千千阙歌【`。
 */
const TAIL_NOISE =
  /\s*[-–—|·:：]?\s*(?:视听|听歌|纯享|舞台|现场|live|mv|完整版|无损|高清|4k|8k|1080p|720p|官方|音频|合集|字幕|中字|动态歌词|超清|音乐)[\s'"'“”‘’·,，。、!?！？]*$/iu;

/**
 * 前缀安利文案的特征词：出现在括号前的片段里就不是艺人名。
 * 最后一个命中位置之后剩下的短片段才是「歌手」（`…大声听孙燕姿《天黑黑》` → 孙燕姿）。
 */
const PREFIX_NOISE =
  /大声听|录音棚|百万级?|豪装|耳机|试听|歌词|送给|分享|安利|推荐|必听|私藏|沉浸|车载|循环|纯音乐|无损|合集|歌单|主题曲|片头曲|片尾曲|插曲|推广曲|印象曲/gi;

/**
 * 「语种 / 字幕」词：`中文字幕`、`中字`、`双语`、`中文版` 这类是标题里的说明，不是歌手名。
 *
 * 2026-12-15 实测：`《少女乐队的呐喊》官方MV「傷つき傷つけ痛くて辛い」中文字幕（互相伤害 痛苦交加）`
 * 的尾巴「中文字幕」被 TAIL_NOISE 削掉「字幕」后剩「中文」，`looksLikeArtist('中文')` 判真，
 * 于是 tracks.artist 写成了「中文」——歌手列是「中文」、歌词搜索 `曲名 + 中文` 一条都搜不到。
 * 同批的 754（`…アンサー」中文字幕`）一样中招。
 */
const LANG_TOKEN =
  /^(?:中文|英文|日文|韩文|中字|字幕|双语|中英|中日|中韩|国语|粤语|日语|韩语|英语|中文版|英文版|日文版|韩文版|国语版|粤语版|中字版|双语字幕|中文字幕|无字幕|中英字幕|中日字幕|中韩字幕|中英双字|官方中字|中字版本)$/;

/** 整段标题开头的安利文案（`在百万豪装录音棚大声听…`）：只在后面紧跟拉丁曲名或书名号时才切掉 */
const LEAD_JUNK = /^(?:在)?[^A-Za-z《「『]{0,12}(?:录音棚|装备|耳机|车载|沉浸式|大声听|百万级?)[^A-Za-z《「『]{0,2}\s*(?=[A-Za-z《「『])/;

/** 首尾的装饰（竖线、引号、悬空分隔符）；书名号/直角引号留着，它们是曲名的边界 */
const EDGE_JUNK = /^[\s|｜·•\-—–~_/、，,。.：:"'“”‘’()（）]+|[\s|｜·•\-—–~_、，,：:"'“”‘’()（）]+$/g;

/** 视频/短链：贴错了给一句能执行的提示 */
const VIDEO_URL = /bilibili\.com\/video\/|b23\.tv\/|\/?BV[0-9A-Za-z]{10}/i;

export interface BiliCleanMeta {
  /** 原始视频标题（原样进 tracks.raw_title，用户还能查得到） */
  raw: string;
  /** 清洗后的曲名 */
  title: string;
  /** 清洗后的艺人（拆不出来时是「未知艺人」，等校准补） */
  artist: string;
  /** 艺人从哪儿来的：标题拆出 / UP 主 / 未知 */
  artistFrom: 'title' | 'uploader' | 'unknown';
  /** 曲名跟原始标题不一样（前端「校对」列表据此标出改了什么） */
  titleChanged: boolean;
}

/** 含中日韩文字？ */
function hasCJK(s: string): boolean {
  return /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(s);
}

function tidy(s: string): string {
  return String(s || '')
    .replace(TAIL_NOISE, '')
    .replace(EDGE_JUNK, '')
    // 只有右括号、没有左括号的前导残片（`】ROTH BART BARON` / `音质】哭泣少女乐队`）剥掉前缀
    .replace(/^[^【\[（(「『]*?[】\]）)」』]+/, '')
    // 只有左括号、没有右括号的残片（`Sunset Glow (红霞` 这种）整段丢掉
    .replace(/\s*[（(\[【「『][^）)\]】」』]*$/, '')
    .replace(/[【\[（(「『]$/, '') // 剪到只剩左括号时一起丢掉
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** 《》「」『』里的候选（带原文长度，便于精确切掉） */
function bracketed(s: string): Array<{ text: string; index: number; len: number }> {
  const out: Array<{ text: string; index: number; len: number }> = [];
  const re = /《([^》]{1,80})》|「([^」]{1,80})」|『([^』]{1,80})』/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const text = (m[1] || m[2] || m[3] || '').trim();
    if (text) out.push({ text, index: m.index, len: m[0].length });
  }
  return out;
}

/** 括号候选里挑曲名：有主题曲标记取离标记最近的，否则取最长的那个 */
function pickTitleCandidate(raw: string): { title: string; from: number; to: number } | null {
  const cands = bracketed(raw);
  if (!cands.length) return null;
  const mark = THEME_MARK.exec(raw);
  const chosen = mark
    ? [...cands].sort((a, b) => Math.abs(a.index - mark.index) - Math.abs(b.index - mark.index))[0]
    : [...cands].sort((a, b) => b.text.length - a.text.length)[0];
  return { title: chosen.text, from: chosen.index, to: chosen.index + chosen.len };
}

/**
 * 括号外的剩余片段按分隔符切段（`曲名 - 艺人 - 视听`、`曲名 — 艺人`、`艺人 | 曲名`）。
 * 连字符只在至少一侧有空白时才算分隔符 —— 否则 `A-Lin`、`BIGBANG-歌` 这类名字会被切断。
 */
function splitSegments(rest: string): string[] {
  return rest
    .split(/\s*(?:[|｜]|\s+[-–—~]+\s*|\s*[-–—~]+\s+)\s*/)
    .map((x) => tidy(x))
    .filter(Boolean);
}

/** 一段文字像不像「艺人名」：短、没有句子标点、不是噪音词、不是括号残片 */
function looksLikeArtist(seg: string, opts: { fromPrefix?: boolean } = {}): boolean {
  const s = seg.trim();
  if (!s || s.length > 24) return false;
  if (/[。！？!?]/.test(s)) return false;
  if (/[《》「」『』]/.test(s)) return false;
  PREFIX_NOISE.lastIndex = 0;
  if (PREFIX_NOISE.test(s)) return false;
  if (LANG_TOKEN.test(s)) return false;
  if (/^(?:版权|高清|自制|转载|侵删|仅供|from|via)/i.test(s)) return false;
  // 括号前的长中文片段基本是「安利文案」而不是艺人
  if (opts.fromPrefix && s.length > 6 && !/[A-Za-z]/.test(s)) return false;
  return stripNoise(s) === s;
}

/**
 * 前缀文案里最后一个噪音词之后剩下的短片段就是歌手名：
 * `在百万豪装录音棚大声听孙燕姿` → `孙燕姿`。
 */
function artistFromPrefix(prefix: string): string {
  PREFIX_NOISE.lastIndex = 0;
  let last = -1;
  let m: RegExpExecArray | null;
  while ((m = PREFIX_NOISE.exec(prefix))) last = m.index + m[0].length;
  if (last < 0) return '';
  const rest = prefix.slice(last).replace(EDGE_JUNK, '').trim();
  if (rest.length < 2 || rest.length > 20) return '';
  PREFIX_NOISE.lastIndex = 0;
  if (PREFIX_NOISE.test(rest)) return '';
  if (LANG_TOKEN.test(rest)) return '';
  if (/[。！？!?《》「」『』]/.test(rest)) return '';
  return rest;
}

function uploaderUsable(uploader: string): boolean {
  const u = tidy(uploader);
  if (!u) return false;
  if (UPLOADER_HINT.test(u)) return false;
  return true;
}

/**
 * 繁转简只给中文标题用：日文题名里的汉字（`傷つき傷つけ痛くて辛い`）一过 tradToSimp
 * 就变成 `伤つき伤つけ痛くて辛い`——展示的字面被改坏，而且 lrclib/网易云按歌名搜索时
 * 也搜不到（实测 `傷…` 6 条、`伤…` 0 条）。含假名就整串不转。
 */
function simpUnlessJapanese(s: string): string {
  return /[\u3040-\u30ff]/.test(s) ? s : tradToSimp(s);
}

/**
 * 主体：B 站视频标题 + UP 主 → 曲名 / 艺人。
 *
 * 纯函数，不联网。前端「解析」预览与导入落库用的是同一个函数，两边口径不会漂。
 */
export function cleanBiliTrack(rawTitle: string, uploader = ''): BiliCleanMeta {
  const raw = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  const norm = tidy(simpUnlessJapanese(toHalfWidth(decodeEntities(raw)))).replace(LEAD_JUNK, '');
  const up = tidy(simpUnlessJapanese(toHalfWidth(uploader)));

  let title = '';
  let artist = '';
  let artistFrom: BiliCleanMeta['artistFrom'] = 'unknown';

  const cand = pickTitleCandidate(norm);
  if (cand) {
    title = tidy(cand.title);
    // 括号后（`- 艺人 - 视听`）先找，找不到再看括号前的安利文案
    const before = norm.slice(0, Math.max(0, cand.from));
    const after = norm.slice(Math.min(norm.length, cand.to));
    for (const seg of splitSegments(after)) {
      if (!looksLikeArtist(seg)) continue;
      artist = primaryArtist(seg);
      artistFrom = 'title';
      break;
    }
    if (!artist) {
      const fromPrefix = artistFromPrefix(before);
      if (fromPrefix) {
        artist = primaryArtist(fromPrefix);
        artistFrom = 'title';
      }
    }
    if (!artist) {
      for (const seg of splitSegments(before)) {
        if (!looksLikeArtist(seg, { fromPrefix: true })) continue;
        artist = primaryArtist(seg);
        artistFrom = 'title';
        break;
      }
    }
  }

  if (!title) {
    // 没有书名号：先去噪音括号再切，第一段当曲名，后面第一段像艺人的当艺人
    const base = stripNoise(norm) || norm;
    const segs = splitSegments(base);
    const cleaned = segs.map((s) => stripNoise(s) || tidy(s)).filter(Boolean);
    title = cleaned[0] || base;
    for (const seg of cleaned.slice(1)) {
      if (!looksLikeArtist(seg)) continue;
      artist = primaryArtist(seg);
      artistFrom = 'title';
      break;
    }
    // `A-Lin - 给我一个理由忘记`（艺人在前）：曲名全是拉丁、艺人带中文 → 换过来
    // 但若右侧已是已知 CJK 艺人（如 `Lemon - 米津玄师` / `First Love - 宇多田光`），绝不能对调
    if (artist && !hasCJK(title) && hasCJK(artist) && title.length <= 14 && !matchArtistDict(artist)) {
      const swapped = title;
      title = artist;
      artist = swapped;
    }
  }

  title = stripNoise(title) || tidy(title) || base0(norm);
  // 切过头（只剩一个字符）说明分隔符猜错了，退回整段标题
  if (title.length <= 1) title = stripNoise(norm) || norm;
  if (!artist && uploaderUsable(up)) {
    artist = primaryArtist(up);
    artistFrom = 'uploader';
  }
  if (!artist) artistFrom = 'unknown';

  return {
    raw,
    title: title || raw || '未知曲目',
    artist: artist || '未知艺人',
    artistFrom,
    titleChanged: Boolean(raw) && title !== raw,
  };
}

/** 兜底：norm 可能被削成空串（整条标题都是噪音标签） */
function base0(norm: string): string {
  return norm || '未知曲目';
}

/** 贴错成视频链接时的一句话（前端解析失败直接展示） */
export function videoLinkHint(input: string): string {
  return VIDEO_URL.test(String(input || '').trim())
    ? '这是视频链接，不是收藏夹。请在 B 站「我的 → 收藏夹」里点开要导入的那张，复制地址栏里带 favlist?fid=… 的链接。'
    : '';
}
