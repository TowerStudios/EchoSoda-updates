/**
 * 「纯伴奏」判定与「非原版」负面词（规格书 v2 第一节 / 第二节）
 *
 * 各平台都没有统一的 `isInstrumental` 布尔字段，只能靠一串**印记**追溯：
 *   · 网易云：`name` / `alia[]` 别名 / `tns[]` 译名，或歌词接口 `nolyric: true`
 *   · QQ：`name` + `subtitle` 副标题
 *   · B 站 / YouTube Music：视频或音轨 `title`
 *   · 本地文件：ID3 `title` / `genre` / 文件名
 *
 * 判定结果落库到 `tracks.is_instrumental`，寻源时据此**硬剔除/加权**（见 match.ts）。
 */
import type { Db } from './db.ts';

/** 伴奏印记（导入与搜索共用） */
export const INSTRUMENTAL_RE = new RegExp(
  [
    'instrumental',
    'インストゥルメンタル',
    'インスト',
    'off[\\s_-]?vocal',
    '\\binst\\.?\\b',
    'karaoke',
    'backing\\s*track',
    'minus\\s*one',
    'no\\s*vocal',
    // 器乐翻奏的常见写法（music box / オルゴール / 八音盒 / 钢琴 / 音乐盒）：
    // 平台常把它们当「同一首歌」，时长与原曲一致，不认出来就会顶替原唱。
    'music\\s*box',
    'オルゴール',
    'ピアノ',
    '八音盒',
    // 韩语同一批印记：오르골（八音盒）/ 노래방（卡拉 OK）/ 반주（伴奏）/
    // 피아노（钢琴）/ 인스트루멘탈（instrumental）。韩语歌单同样会撞上这类器乐版。
    '오르골',
    '노래방',
    '반주',
    '피아노',
    '인스트루멘탈',
    '伴奏',
    '纯伴奏',
    '消音',
    '无人声',
    '去人声',
    '卡拉\\s*ok',
    'カラオケ',
    'オフボーカル',
    'インスト',
  ].join('|'),
  'i'
);

/**
 * 非原版负面词（翻唱 / 演奏 / 二创 / 改版 / 裁剪）。
 * 逐条用 RegExp 存起来，是为了做「例外保护」：目标曲名本身就带这个词时放行那一个词。
 */
export const NON_ORIGINAL_TERMS: RegExp[] = [
  // 翻唱 / 乐器演奏 / 二创
  /\bcover\b/i,
  /covered\s*by/i,
  /翻唱/,
  /歌ってみた/,
  /弾いてみた/,
  /piano\s*(ver|cover)?/i,
  /guitar\s*(ver|cover)?/i,
  /violin/i,
  /music\s*box/i,
  /8[\s-]?bit/i,
  /钢琴版?/,
  /吉他版?/,
  /八音盒/,
  // 日文 / 英文翻奏标记：オルゴール（八音盒）、ピアノ（钢琴）、カバー（翻唱）、
  // originally performed by（翻唱艺人自述）、in the style of / tribute（改写演奏）。
  /オルゴール/,
  /ピアノ/,
  /ギター/,
  /弾き語り/,
  /アレンジ/,
  /歌枠/,
  /アコースティック/,
  /カバー/,
  // 韩文翻奏标记：오르골（八音盒）、노래방（卡拉 OK）、반주（伴奏）、피아노（钢琴）、
  // 커버（翻唱）、기타 연주（吉他演奏）、인스트루멘탈（instrumental）。
  /오르골/,
  /노래방/,
  /반주/,
  /피아노/,
  /커버/,
  /기타\s*(?:연주|버전|ver)/,
  /인스트루멘탈/,
  /(?:originally\s+performed|in\s+the\s+style\s+of|made\s+famous\s+by|tribute)/i,
  // 盗传 / Bootleg（把原唱名写进标题、艺人却是「少爷」这类）
  /\bbootleg\b/i,
  // 中文二创 / 重制（B 站标题最常见：`[重混] YOASOBI - アイドル`）
  /重混/,
  /混音/,
  /改编/,
  /重置版?/,
  /二次创作?/,
  /翻奏/,
  // 语言版本错配：韩语歌单里最常撞的坑 —— 原曲是韩语版，却匹配到 Japanese ver.
  /japanese\s*(?:ver|version)/i,
  /korean\s*(?:ver|version)/i,
  /english\s*(?:ver|version)/i,
  /chinese\s*(?:ver|version)/i,
  /日本語\s*(?:ver|版)/i,
  /韓国語\s*(?:ver|版)/i,
  /中文版/,
  /日文版/,
  /韩文版/,
  /한국어\s*(?:ver|버전)/i,
  /일본어\s*(?:ver|버전)/i,
  /영어\s*(?:ver|버전)/i,
  /first\s*take/i,
  /教学/,
  /\bamv\b/i,
  /\bmad\b/i,
  /reaction/i,
  // 非原版改版 / 裁剪版
  /\blive\b/i,
  /现场版?/,
  /演唱会/,
  /acoustic/i,
  /unplugged/i,
  /remix/i,
  /mashup/i,
  /\bdj\b/i,
  /nightcore/i,
  /slowed/i,
  /sped\s*up/i,
  /0\.8x/i,
  /1\.2x/i,
  /降调/,
  /升调/,
  /加速版?/,
  /tv[\s_-]?size/i,
  /short[\s_-]?ver/i,
  /game[\s_-]?size/i,
  /pv\s*ver/i,
];

export interface DetectMeta {
  title?: string;
  subtitle?: string;
  alias?: string[];
  genre?: string;
  fileName?: string;
  /** 歌词接口返回 nolyric: true 时，网易云这类纯音乐/伴奏判定成立 */
  nolyric?: boolean;
}

/** 按平台印记判定「是不是纯伴奏」 */
export function detectInstrumental(meta: DetectMeta): boolean {
  const combined = [meta.title, meta.subtitle, ...(meta.alias ?? []), meta.genre, meta.fileName]
    .filter(Boolean)
    .join(' ');
  if (INSTRUMENTAL_RE.test(combined)) return true;
  // nolyric=true 表示平台明确标了无歌词（纯音乐/纯伴奏）
  if (meta.nolyric === true) return true;
  return false;
}

/** 候选文本本身是否带伴奏印记（不看目标曲名，用于目标本身就是伴奏时的 +5 加权） */
export function hasInstrumentalTag(text: string): boolean {
  return Boolean(text) && INSTRUMENTAL_RE.test(String(text));
}

/**
 * 是否命中「非原版」负面词。
 * @param text 候选标题 / 副标题 / 频道名
 * @param targetTitle 目标曲名：它本身带这个词时，那个词不算负面（例外保护）
 * @param targetArtist 目标艺人：艺人名本身含 DJ / Piano / Acoustic / Violin 等词时同样放行
 */
export function hitsNonOriginal(text: string, targetTitle = '', targetArtist = ''): boolean {
  const hay = String(text || '');
  if (!hay) return false;
  const exempt = `${targetTitle || ''} ${targetArtist || ''}`.trim();
  for (const re of NON_ORIGINAL_TERMS) {
    if (!re.test(hay)) continue;
    // 例外保护：原曲名或原艺人名里就有这个词（如《Live Forever》、DJ Snake、The Piano Guys）→ 放行这一个词
    if (exempt && re.test(exempt)) continue;
    return true;
  }
  return false;
}

/** 候选是否带伴奏印记（目标曲名本身带就放行） */
export function hitsInstrumental(text: string, targetTitle = ''): boolean {
  const hay = String(text || '');
  if (!hay) return false;
  const re = new RegExp(INSTRUMENTAL_RE.source, 'i');
  if (!re.test(hay)) return false;
  if (targetTitle) {
    const tre = new RegExp(INSTRUMENTAL_RE.source, 'i');
    if (tre.test(targetTitle)) return false;
  }
  return true;
}

/* ------------------------------ 落库 ------------------------------ */

/** 单曲伴奏标记写库（只写 is_instrumental 一列） */
export function fillInstrumental(db: Db, ti: number, meta: DetectMeta): boolean {
  const v = detectInstrumental(meta);
  db.prepare(`UPDATE tracks SET is_instrumental = ? WHERE ti = ?`).run(v ? 1 : 0, ti);
  return v;
}

/**
 * 老库一次性补齐（靠 meta 里的版本标记只跑一次；detect 是纯正则，几千行也就几毫秒）。
 * 之后新插入的曲目由导入路径 / cleanOf 懒补。
 */
export function backfillInstrumental(db: Db): number {
  try {
    const done = (db.prepare(`SELECT value FROM meta WHERE key = 'inst_backfill_v1'`).get() as { value?: string } | undefined)?.value;
    if (done) return 0;
    const rows = db.prepare(`SELECT ti, title, artist FROM tracks`).all() as Array<{ ti: number; title: string; artist: string }>;
    if (!rows.length) {
      db.prepare(`INSERT INTO meta (key, value) VALUES ('inst_backfill_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run();
      return 0;
    }
    const upd = db.prepare(`UPDATE tracks SET is_instrumental = ? WHERE ti = ?`);
    db.exec('BEGIN');
    try {
      for (const r of rows) upd.run(detectInstrumental({ title: r.title, alias: [r.artist] }) ? 1 : 0, r.ti);
      db.prepare(`INSERT INTO meta (key, value) VALUES ('inst_backfill_v1', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).run();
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
