/**
 * 音源匹配的公共口径：标题清洗 / 归一 / 查询阶梯 / 候选打分。
 *
 * 这里只做「字符串与打分」的纯函数，不发网络请求 —— bili.ts（B 站搜索）与
 * audio-source.ts（多源解析）都从这里取同一套判断，避免两边口径漂移。
 *
 * 三级阶梯查询（解决「搜不到」）：
 *   L1 `${主标题} ${主艺人}`      —— 精确查询
 *   L2 `${主标题} 音频 / Hi-Res`  —— L1 没有高分结果时才触发
 *   L3 简繁归一 + 全角半角归一后再搜 —— 日韩 / 港台曲目
 *
 * 候选打分（解决「匹配错」）：标题相关性 + 时长硬匹配 + 分区加权，
 * 黑名单词硬剔除（伴奏/教学/鬼畜…）或降权（翻唱/cover/reaction…）。
 */

import { INSTRUMENTAL_RE, hasInstrumentalTag, hitsInstrumental, hitsNonOriginal } from './instrumental.ts';

/* ------------------------------ 文本归一 ------------------------------ */

/** 全角 → 半角（顺带把非 ASCII 兼容字符归一，`（）` 变 `()`） */
export function toHalfWidth(s: string): string {
  return String(s || '').normalize('NFKC');
}

/** 常用繁体 → 简体（只收标题里真正会出现的字，不是完整转换表） */
const TRAD_SIMP: Record<string, string> = {
  愛: '爱', 別: '别', 這: '这', 個: '个', 們: '们', 時: '时', 間: '间', 過: '过', 對: '对',
  開: '开', 關: '关', 從: '从', 來: '来', 說: '说', 話: '话', 聽: '听', 聲: '声', 記: '记',
  憶: '忆', 夢: '梦', 願: '愿', 讓: '让', 誰: '谁', 麼: '么', 點: '点', 還: '还', 裡: '里',
  裏: '里', 邊: '边', 際: '际', 現: '现', 實: '实', 樣: '样', 種: '种', 會: '会', 後: '后',
  頭: '头', 東: '东', 負: '负', 擔: '担', 無: '无', 為: '为', 與: '与', 給: '给', 終: '终',
  於: '于', 內: '内', 經: '经', 歷: '历', 戀: '恋', 嗎: '吗', 幾: '几', 張: '张', 華: '华',
  語: '语', 樂: '乐', 團: '团', 隊: '队', 陽: '阳', 風: '风', 雲: '云', 電: '电', 車: '车',
  門: '门', 紅: '红', 綠: '绿', 藍: '蓝', 黃: '黄', 貝: '贝', 頁: '页', 韓: '韩', 國: '国',
  專: '专', 輯: '辑', 單: '单', 詞: '词', 編: '编', 錄: '录', 製: '制', 藝: '艺', 術: '术',
  視: '视', 頻: '频', 網: '网', 絡: '络', 線: '线', 級: '级', 標: '标', 準: '准', 質: '质',
  響: '响', 應: '应', 變: '变', 轉: '转', 運: '运', 動: '动', 靜: '静', 熱: '热', 溫: '温',
  長: '长', 遠: '远', 傷: '伤', 淚: '泪', 魚: '鱼', 鳥: '鸟', 飛: '飞', 龍: '龙', 鳳: '凤',
  寶: '宝', 劍: '剑', 戰: '战', 爭: '争', 軍: '军', 師: '师', 眾: '众', 親: '亲', 屬: '属',
  歲: '岁', 數: '数', 億: '亿', 萬: '万', 興: '兴', 舉: '举', 舊: '旧', 歸: '归', 鄉: '乡',
  盡: '尽', 緊: '紧', 鬆: '松', 遲: '迟', 錯: '错', 驚: '惊', 歡: '欢', 氣: '气',
  滿: '满', 濕: '湿', 燈: '灯', 燒: '烧', 煩: '烦', 惱: '恼', 極: '极', 場: '场',
  畫: '画', 髮: '发', 發: '发', 醜: '丑', 諸: '诸', 讚: '赞', 稱: '称', 獎: '奖',
  慣: '惯', 學: '学', 讀: '读', 寫: '写', 詩: '诗', 靈: '灵',
  獸: '兽', 奪: '夺', 聖: '圣', 敘: '叙', 殘: '残', 麗: '丽', 艷: '艳', 豔: '艳',
};

/** 繁体 → 简体（逐字查表，表外原样保留） */
export function tradToSimp(s: string): string {
  let out = '';
  for (const ch of String(s || '')) out += TRAD_SIMP[ch] ?? ch;
  return out;
}

/**
 * 洗标题：去 B 站搜索的 `<em>` 高亮、HTML 实体、括号噪声、常见后缀。
 * 括号里的东西（`(Live)` / `[Official MV]` / `（feat. xxx）` / `【中字】`）整段丢掉。
 */
export function decodeEntities(s: string): string {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ');
}

export function cleanTitle(s: string): string {
  return decodeEntities(s)
    .replace(/<[^>]+>/g, '')
    .replace(/\[[^\]]*\]|【[^】]*】|（[^）]*）|\([^)]*\)/g, ' ')
    .replace(
      /官方|高清|高音质|完整版|无损|原唱|翻唱|现场|纯音乐|伴奏|动态歌词|字幕|合集|中字|\bMV\b|\bOfficial\b|\bRemastered\b|\bHi-?Res\b|\bAudio\b|\bLyric\s*Video\b/gi,
      ' '
    )
    .replace(/\s+/g, ' ')
    .trim();
}

/** 含斜杠的知名团名保护（防 K/DA → K、AC/DC → AC） */
const SLASH_BANDS = /^(K\/DA|AC\/DC|M\/A\/R\/R\/S|A\/B)(?:\b|$)/i;

/** 首艺人：`A / B, C & D feat. E` → `A`（保护 K/DA、AC/DC 等带斜杠团名） */
export function primaryArtist(a: string): string {
  const raw = String(a || '').trim();
  const slashBand = SLASH_BANDS.exec(raw);
  if (slashBand) return slashBand[1];
  return (
    raw
      .split(/\s*(?:\/|,|，|&|、|;|；|\bfeat\.?\b|\bft\.?\b|\bwith\b|\bx\b|\bvs\.?\b)\s*/i)
      .map((x) => x.trim())
      .filter(Boolean)[0] || raw
  );
}

/** 剥离拉丁变音符（Beyoncé → beyonce、Señorita → senorita），保留假名浊音与韩文组合音节 */
function stripLatinDiacritics(s: string): string {
  return s.replace(/[A-Za-z\u00C0-\u024F\u1E00-\u1EFF]+/g, (word) =>
    word.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  );
}

/**
 * 匹配用的强归一：繁简归一 + NFKC + 拉丁去变音符 + 去符号空白，
 * 保留所有 Unicode 字母与数字（含汉字/假名/谚文/拉丁/西里尔/希腊/泰文等）。
 */
export function normForMatch(s: string): string {
  return stripLatinDiacritics(tradToSimp(cleanTitle(s).normalize('NFKC')))
    .toLowerCase()
    .replace(/[\s\-—_·・.,，。!！?？'"“”‘’]/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '');
}

/** 一段文本用到了哪些文字系统（han / kana / hangul / latin），跨脚本比对用 */
export function scriptsOf(s: string): Set<string> {
  const v = String(s || '');
  const out = new Set<string>();
  if (/\p{Script=Han}/u.test(v)) out.add('han');
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(v)) out.add('kana');
  if (/\p{Script=Hangul}/u.test(v)) out.add('hangul');
  if (/[A-Za-z]/.test(v)) out.add('latin');
  return out;
}

/** 两段文本是否有共同文字系统（白智英↔백지영 无共同脚本；太阳TAEYANG↔少爷 有汉字共同） */
export function shareScript(a: string, b: string): boolean {
  const sa = scriptsOf(a);
  for (const x of scriptsOf(b)) if (sa.has(x)) return true;
  return false;
}

/* ------------------------------ 查询阶梯 ------------------------------ */

/**
 * B 站搜索用的查询词清洗：`!` `?` `:` 这类标点会让 B 站搜索**直接返回 0 条**
 * （实测 `WHERE IS MY HUSBAND! RAYE` → 0 条；去掉 `!` → 20 条）。
 * 网易云 / QQ 对这类标点 tolerant，所以只在 B 站这条链路上洗。
 */
export function querySafe(s: string): string {
  return cleanTitle(s)
    .replace(/[!?！？:：;；'‘’"“”、，。·・~～|…]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 三级阶梯查询词（有序、去重、最多 4 条）。
 * 只在需要时才逐级下探（见 audio-source 的 sourceBili）。
 */
export function buildQueryLadder(title: string, artist: string): string[] {
  // B 站对 `!` `?` `:` 零容忍：查询词先洗掉标点（洗空了就退回原文）
  const rawBase = cleanTitle(title);
  const base = querySafe(title) || rawBase;
  const rawArt = primaryArtist(artist);
  const art = querySafe(rawArt) || rawArt;
  const simp = tradToSimp(toHalfWidth(base)).trim();
  const artSimp = tradToSimp(toHalfWidth(art)).trim();
  const raw = [
    `${base} ${art}`, // L1 精确
    `${base} 音频`, // L2 宽泛
    simp && simp !== base ? `${simp} ${artSimp}` : '', // L3 简繁 / 全角归一
    `${base} Hi-Res`, // L2 宽泛（无损）
    base, // L2 只用曲名
    rawBase && rawBase !== base ? `${rawBase} ${rawArt}` : '', // 原样（含标点）兜底
  ];
  const out: string[] = [];
  for (const q of raw) {
    const k = q.trim().replace(/\s+/g, ' ');
    if (!k) continue;
    if (!out.includes(k)) out.push(k);
  }
  return out.slice(0, 4);
}

/* ------------------------------ 候选打分 ------------------------------ */

/** 直接剔除：这类视频不可能是「原曲音源」 */
const HARD_EXCLUDE =
  /串烧|合集|medley|伴奏|instrumental|off\s*vocal|卡拉\s*ok|教学|教程|吉他谱|钢琴谱|钢琴版|鬼畜|0\.(?:5|8)x|1\.25x|dj\s*版|加速版|变速版|remix\s*合集/i;
/** 降权：可能是翻唱/二创，但偶尔只有它有 —— 不剔除，扣分 */
const SOFT_EXCLUDE = /翻唱|cover|reaction|饭拍|现场版|live\s*版|试听|片段|预告|混剪/i;
/** B 站音乐区（音乐 / 原创音乐 / 翻唱 / 演奏 / 音乐综合） */
const MUSIC_TID = new Set([3, 28, 29, 31, 130]);

export interface Candidate {
  title: string;
  artist?: string;
  /** 秒 */
  duration?: number;
  /** B 站分区 id（音乐区加权；非 B 站源不传） */
  typeid?: number | string;
  /**
   * 只参与「剔除 / 负面词」判定的附加文本：平台别名（`alia`）、译名（`tns`）、副标题。
   * 很多伴奏 / 翻奏版的**曲名是干净的**，印记只写在别名里（如「XX (伴奏)」的别名写着「伴奏版」）。
   * 它不参与曲名相等与时长判定 —— 别名里的中文专辑名会污染 normForMatch。
   */
  extra?: string;
}

/**
 * 候选打分。返回 `null` = 直接淘汰；否则返回分数（>= 5 才算「结果正确」）。
 *
 * 打分口径（与规格书 2.3.2 对齐）：
 *   标题完全相等 +6 / 互相包含 +3；都不满足 → 淘汰
 *   时长差 <= 8s +5；<= 45s(精确) / 30s(包含) +2；> 30s 扣 3；> 90s 扣 8（合集/分 P 不扣）
 *   艺人被命中 +2；B 站音乐区 +2；黑名单降权词 -4
 */
export interface ScoreOptions {
  /** 目标曲目本身就是纯伴奏（tracks.is_instrumental=true）：放行并加权伴奏候选 */
  instrumental?: boolean;
  /**
   * 歌手强校验（默认开）：候选给了歌手名却完全对不上就拒收。
   * 只有「歌词 / 封面」这类元数据匹配放宽到 false —— 歌词归错歌手还能用，
   * 音源归错版本会直接放错歌，口径不能一样。
   */
  strictArtist?: boolean;
  /**
   * 时长容差收紧（国内源用）：网易云 / QQ 给的是母带时长，±8s 的宽窗会让
   * 「刻意对齐原曲时长」的伴奏 / 八音盒版和白送分的原唱同分，+5 档收紧到 3s。
   */
  tightDur?: boolean;
}

export function scoreCandidate(
  wantTitle: string,
  wantArtist: string,
  wantDur: number,
  cand: Candidate,
  opts: ScoreOptions = {}
): number | null {
  const rawTitle = String(cand.title || '');
  const rawArtist = String(cand.artist || '');
  // 剔除判定看「曲名 + 歌手 + 别名」，曲名相等与时长只看曲名
  const rawExtra = String(cand.extra || '');
  const hay = `${rawTitle} ${rawArtist} ${rawExtra}`;
  const want = normForMatch(wantTitle);
  const t = normForMatch(rawTitle);
  if (!want || !t) return null;
  // HARD_EXCLUDE 里本来就写着「伴奏 / instrumental / off vocal」这些词：
  // 目标本身就是伴奏时要先把这些词摘掉再判，否则合法伴奏候选永远进不来。
  const hardText = opts.instrumental ? hay.replace(new RegExp(INSTRUMENTAL_RE.source, 'gi'), ' ') : hay;
  if (HARD_EXCLUDE.test(hardText)) return null;

  /**
   * 规格书 v2 2.2「非原版硬剔除」：翻唱 / 演奏 / 二创 / 改版 / 裁剪版直接丢弃。
   * 例外保护：目标曲名或艺人名本身带这个词（《Live Forever》 / DJ Snake / The Piano Guys）时放行；
   * 目标本身是伴奏时先剥离伴奏词再做非原版检测。
   */
  if (hitsNonOriginal(hardText, wantTitle, wantArtist)) return null;

  /**
   * 伴奏硬剔除：目标不是伴奏时，任何带伴奏印记的候选都不得上位；
   * 目标本身是伴奏时反过来给带伴奏印记的候选加权 +5（用 hasInstrumentalTag 避免被 hitsInstrumental 短路）。
   */
  const candInst = hitsInstrumental(hay, wantTitle);
  if (candInst && !opts.instrumental) return null;

  const exact = t === want;
  let score = 0;
  if (exact) score += 6;
  else if (t.includes(want) || want.includes(t)) score += 3;
  else return null;
  if (opts.instrumental && hasInstrumentalTag(hay)) score += 5;

  const candDur = Number(cand.duration || 0);
  if (wantDur && candDur) {
    const d = Math.abs(candDur - wantDur);
    // 合集 / 分 P / 「全N首」这类本来就是多首拼一起，时长对不上是正常的
    const packed = /合集|分\s*P|P\d+\b|全\s*\d+\s*首|合集版/i.test(rawTitle);
    // 国内源（网易云 / QQ）是母带直出，时长应与库内几乎一致；容差放宽到 8s 会让
    // 「时长刻意对齐原曲」的八音盒 / 伴奏版吃到和原唱一样的满分。
    if (d <= (opts.tightDur ? 3 : 8)) score += 5;
    else if (d <= (exact ? 45 : 30)) score += 2;
    else if (!packed) score -= d > 90 ? 8 : 3;
  }

  const a = normForMatch(primaryArtist(wantArtist));
  if (a) {
    // 候选侧也只取主艺人：翻唱 / 盗传条目习惯把原唱挂在第二个位置（「莺 / aimer」）
    const candPrimary = primaryArtist(String(cand.artist || ''));
    const ca = normForMatch(candPrimary);
    const artistHit = Boolean(ca) && (ca.includes(a) || a.includes(ca));
    if (artistHit) score += 2;
    /**
     * 标题里出现目标艺人名 —— 只有在候选**根本没给**歌手名时才算证据（B 站标题就是这种）。
     * 候选给了歌手名却对不上、只是标题里写着原唱名，那正是盗传 / Bootleg 的典型形态
     * （例：「太阳Taeyang-眼鼻嘴 (皓轩|少爷Bootleg)」/ 艺人「少爷」）。
     */
    else if (!ca) {
      if (t.includes(a)) score += 1;
    } else {
      /**
       * 跨文字系统只放行一种已知形态：**同一个名字换一种文字写**（汉字名 ↔ 谚文名，
       * 白智英 ↔ 백지영、少女时代 ↔ 소녀시대），且候选必须是单一艺人 ——
       * 「アイドル（七人合唱）」这类多艺人拼盘正是翻唱 / 合唱版，不能当作同名。
       * 汉字 ↔ 拉丁（失心少年 ↔ YOASOBI）、假名 ↔ 拉丁（オルゴール ミドリ ↔ MYTH）一律按不符处理。
       */
      const ws = scriptsOf(primaryArtist(wantArtist));
      const cs = scriptsOf(candPrimary);
      const hanHangulPair = ws.size === 1 && cs.size === 1 && ((ws.has('han') && cs.has('hangul')) || (ws.has('hangul') && cs.has('han')));
      const candArtistCount = String(cand.artist || '').split(/\s*(?:\/|,|，|&|、|;|；|\bfeat\.?\b|\bft\.?\b|\bwith\b|\bx\b|\bvs\.?\b)\s*/i).filter(Boolean).length;
      const nearDur = Boolean(wantDur && candDur && Math.abs(candDur - wantDur) <= 3);
      if (!(hanHangulPair && candArtistCount <= 1 && nearDur && exact)) {
        if (opts.strictArtist === false) score -= 3;
        else return null;
      }
    }
  }

  const tid = Number(cand.typeid || 0);
  if (tid && MUSIC_TID.has(tid)) score += 2;

  if (SOFT_EXCLUDE.test(rawTitle)) score -= 4;

  return score;
}

/** 兼容旧签名（platform-info / 网易云 / QQ 的调用点）：淘汰返回 0 */
export function matchScore(
  wantTitle: string,
  wantArtist: string,
  durSec: number,
  candTitle: string,
  candArtist: string,
  candDur: number,
  typeid?: number | string,
  opts: ScoreOptions = {}
): number {
  const s = scoreCandidate(
    wantTitle,
    wantArtist,
    durSec,
    { title: candTitle, artist: candArtist, duration: candDur, typeid },
    opts
  );
  return s === null ? 0 : Math.max(0, s);
}
