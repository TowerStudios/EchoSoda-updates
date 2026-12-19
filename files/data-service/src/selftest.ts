/**
 * 自检：把「数据服务」当黑盒跑一遍，覆盖读模型 + 写接口 + 历史联动。
 * 用临时库文件 + 临时端口 + 临时缓存/元数据/内核/备份目录，不碰正式数据
 * （ECHOSODA_DB / ECHOSODA_AUDIO_CACHE / ECHOSODA_META_CACHE / ECHOSODA_MIHOMO_DIR /
 *  ECHOSODA_BACKUP_DIR / ECHOSODA_AUTH_FILE 全部指向 tmpdir——出厂重置用例会真删目录，
 *  任何一条没隔离就等于拿真实数据做实验）。
 *
 *   node src/selftest.ts
 */
import { rmSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const TMP_DB = join(tmpdir(), `echosoda-selftest-${process.pid}.db`);

process.env.ECHOSODA_DB = TMP_DB;
// 0 = 让系统分配空闲端口，避免和本机其它服务撞车
process.env.ECHOSODA_PORT = '0';
// 自检不碰外网：代理探测/订阅拉取全部跳过（ECHOSODA_SKIP_PROBE 由 server.ts 读）
process.env.ECHOSODA_SKIP_PROBE = '1';

/** 5GB 缓存池指到临时目录，别污染真实缓存 */
const TMP_AUDIO_CACHE = mkdtempSync(join(tmpdir(), 'echosoda-selftest-cache-'));
process.env.ECHOSODA_AUDIO_CACHE = TMP_AUDIO_CACHE;
process.env.ECHOSODA_AUTH_FILE = join(tmpdir(), `echosoda-selftest-auth-${process.pid}.json`);

/**
 * 元数据缓存（封面 / 歌词 / 单曲歌词偏移）也必须隔离。
 * 出厂重置用例会 `rm -rf` 整个 meta-cache 目录再重建 —— 不指到临时目录，
 * 自检就会把真实的 `data/meta-cache` 清空（2026-12-12 实际发生过一次）。
 */
const TMP_META_CACHE = mkdtempSync(join(tmpdir(), 'echosoda-selftest-meta-'));
process.env.ECHOSODA_META_CACHE = TMP_META_CACHE;

/** 代理内核落地文件（config.yaml 含节点凭据 / mihomo.log）：重置用例同样会删，必须隔离 */
const TMP_MIHOMO_DIR = mkdtempSync(join(tmpdir(), 'echosoda-selftest-mihomo-'));
process.env.ECHOSODA_MIHOMO_DIR = TMP_MIHOMO_DIR;

/** 重置前的自动备份目录：别把自检产生的库快照写进真实 data/backups */
const TMP_BACKUP_DIR = mkdtempSync(join(tmpdir(), 'echosoda-selftest-backup-'));
process.env.ECHOSODA_BACKUP_DIR = TMP_BACKUP_DIR;

/** 造一个「1 秒静音 WAV」，用来测本地文件夹导入（不弹系统选择框，走 picker 的 stub 分支） */
function makeWavDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'echosoda-selftest-music-'));
  const rate = 8000;
  const data = Buffer.alloc(rate * 2); // 1 秒 16bit 单声道
  const head = Buffer.alloc(44);
  head.write('RIFF', 0, 'latin1');
  head.writeUInt32LE(36 + data.length, 4);
  head.write('WAVE', 8, 'latin1');
  head.write('fmt ', 12, 'latin1');
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20); // PCM
  head.writeUInt16LE(1, 22); // 单声道
  head.writeUInt32LE(rate, 24);
  head.writeUInt32LE(rate * 2, 28); // byteRate
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write('data', 36, 'latin1');
  head.writeUInt32LE(data.length, 40);
  writeFileSync(join(dir, '自检音轨.wav'), Buffer.concat([head, data]));
  return dir;
}

const TMP_MUSIC = makeWavDir();
process.env.ECHOSODA_PICKER_STUB = TMP_MUSIC;

/**
 * 造一个带 ID3v2.3 APIC 内嵌封面的 MP3（1×1 PNG 填充到 2KB）。
 * 只用于验证「封面链第 2 级：本地内嵌封面」的字节提取，不需要真的能解码。
 */
function writeMp3WithApic(file: string): void {
  const png = Buffer.concat([
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    ),
    Buffer.alloc(2000, 0),
  ]);
  const payload = Buffer.concat([
    Buffer.from([0x03]), // utf8
    Buffer.from('image/png\u0000', 'latin1'),
    Buffer.from([0x03]), // front cover
    Buffer.from('cover\u0000', 'latin1'),
    png,
  ]);
  const frameHead = Buffer.alloc(10);
  frameHead.write('APIC', 0, 'latin1');
  frameHead.writeUInt32BE(payload.length, 4);
  const frame = Buffer.concat([frameHead, payload]);
  const tagHead = Buffer.alloc(10);
  tagHead.write('ID3', 0, 'latin1');
  tagHead[3] = 3; // v2.3
  const size = frame.length;
  tagHead[6] = (size >> 21) & 0x7f;
  tagHead[7] = (size >> 14) & 0x7f;
  tagHead[8] = (size >> 7) & 0x7f;
  tagHead[9] = size & 0x7f;
  writeFileSync(file, Buffer.concat([tagHead, frame, Buffer.alloc(4096, 0)]));
}

function statSyncSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

const results: Array<{ ok: boolean; name: string; extra?: string }> = [];
function check(name: string, ok: boolean, extra?: string): void {
  results.push({ ok, name, extra });
}

let base = '';
async function api(path: string, init?: RequestInit): Promise<any> {
  const res = await fetch(base + path, {
    ...init,
    headers: { 'content-type': 'application/json', ...(init?.headers || {}) },
  });
  const text = await res.text();
  let body: any = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

/**
 * 裸 HTTP 请求：Host 头必须能自定义。
 * fetch 是禁止改 Host 的，而 DNS 重绑定探针正是「Host/Origin 都被改成攻击者域名」，
 * 所以这条防线只能用 node:http 手写请求来验。
 */
function rawReq(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((res, rej) => {
    const u = new URL(base);
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: Number(u.port),
        path,
        method: init.method || 'GET',
        headers: init.headers || {},
      },
      (resp) => {
        const chunks: Buffer[] = [];
        resp.on('data', (c: Buffer) => chunks.push(c));
        resp.on('end', () =>
          res({ status: resp.statusCode || 0, headers: resp.headers, body: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    req.on('error', rej);
    if (init.body) req.write(init.body);
    req.end();
  });
}

async function main(): Promise<void> {
  // 1) 先建库并导入 seed
  const { openDb } = await import('./db.ts');
  const { importSeed } = await import('./importer.ts');
  const { RESOLVER_VERSION: RV_SEED } = await import('./repo.ts');
  const seedDb = openDb(TMP_DB);
  importSeed(seedDb);
  // 预置一条「有效」的音源缓存（ti=0），让 /api/stream 的缓存命中路径可以离线断言
  seedDb
    .prepare(
      `INSERT INTO audio_cache (ti, bvid, cid, stream_url, quality, expires_at, failed_reason, source, resolver_version, updated_at)
       VALUES (0, 'BV1xx411c7mD', 1, 'https://upos-sz-mirror.bilivideo.com/self-test.m4s', '128K', ?, NULL, 'bili', ?, datetime('now','localtime'))`
    )
    .run(new Date(Date.now() + 3_600_000).toISOString(), RV_SEED);
  seedDb.close();

  // 预置一条 5GB 缓存池索引（文件放临时缓存目录），让「缓存直出 + Range」可离线断言
  const wavBytes = readFileSync(join(TMP_MUSIC, '自检音轨.wav'));
  mkdirSync(TMP_AUDIO_CACHE, { recursive: true });
  writeFileSync(join(TMP_AUDIO_CACHE, '1-selftest.wav'), wavBytes);
  // 音频体也带规则版本（v3）：种子必须写成当前版本，否则会被「脏缓存作废」逻辑判掉
  const seedDb2 = openDb(TMP_DB);
  seedDb2
    .prepare(
      `INSERT INTO audio_blobs (ti, file, size, source, quality, mime, url, resolver_version, cached_at)
       VALUES (1, '1-selftest.wav', ?, 'bili', '128K', 'audio/wav', '', ?, datetime('now','localtime'))`
    )
    .run(wavBytes.length, RV_SEED);
  seedDb2.close();

  // 2) 起服务
  const { server } = await import('./server.ts');
  await new Promise<void>((resolve) => {
    if (server.listening) return resolve();
    server.once('listening', () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    const r = await api('/api/health').catch(() => null);
    if (r && r.status === 200) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  const health = await api('/api/health');
  check('服务存活 /api/health', health.status === 200 && health.body.ok === true, JSON.stringify(health.body));

  /* ---- 自检隔离守卫（回归：出厂重置用例曾把真实 data/meta-cache 清空）---- */
  const metaModTop = await import('./metacache.ts');
  const mhModTop = await import('./mihomo.ts');
  const bkModTop = await import('./backup.ts');
  const underTmp = (p: string): boolean => resolve(p).toLowerCase().startsWith(resolve(tmpdir()).toLowerCase());
  check(
    '自检隔离：库 / meta-cache / mihomo / backup 全部落在临时目录（不碰真实 data/）',
    underTmp(TMP_DB) && underTmp(metaModTop.metaCacheDir()) && underTmp(mhModTop.mihomoDir()) && underTmp(bkModTop.backupRoot()),
    `db=${TMP_DB} meta=${metaModTop.metaCacheDir()} mihomo=${mhModTop.mihomoDir()} backup=${bkModTop.backupRoot()}`
  );

  /* ---- Host 白名单：DNS 重绑定防线（旧逻辑只比 Origin===Host，重绑定天然通过）---- */
  const np = String(port);
  const evilGet = await rawReq('/api/health', { headers: { host: `evil.example:${np}`, origin: `http://evil.example:${np}` } });
  check(
    'DNS 重绑定：Host=evil.example:端口 + 同名 Origin 的 GET → 403 且不回 ACAO',
    evilGet.status === 403 && !evilGet.headers['access-control-allow-origin'],
    `status=${evilGet.status} acao=${evilGet.headers['access-control-allow-origin'] ?? '(无)'} body=${evilGet.body.slice(0, 60)}`
  );
  const evilReset = await rawReq('/api/user-data/reset', {
    method: 'POST',
    headers: { host: `evil.example:${np}`, origin: `http://evil.example:${np}`, 'content-type': 'application/json' },
    body: '{}',
  });
  check(
    'DNS 重绑定：同源伪造的 POST /api/user-data/reset 被挡在入口（403，清空动作没执行）',
    evilReset.status === 403,
    `status=${evilReset.status} body=${evilReset.body.slice(0, 60)}`
  );
  const evilOpts = await rawReq('/api/health', {
    method: 'OPTIONS',
    headers: { host: `evil.example:${np}`, origin: `http://evil.example:${np}`, 'access-control-request-method': 'POST' },
  });
  check('DNS 重绑定：OPTIONS 预检同样 403（不给预检通过）', evilOpts.status === 403, `status=${evilOpts.status}`);
  const loopGet = await rawReq('/api/health', { headers: { host: `127.0.0.1:${np}` } });
  check('Host 白名单：Host=127.0.0.1:实际端口 → 200', loopGet.status === 200, `status=${loopGet.status}`);
  const localGet = await rawReq('/api/health', {
    headers: { host: `localhost:${np}`, origin: `http://localhost:${np}` },
  });
  check(
    'Host 白名单：Host=localhost:端口（同源 Origin）→ 200 且回 ACAO',
    localGet.status === 200 && localGet.headers['access-control-allow-origin'] === `http://localhost:${np}`,
    `status=${localGet.status} acao=${localGet.headers['access-control-allow-origin'] ?? '(无)'}`
  );
  const v6Get = await rawReq('/api/health', { headers: { host: `[::1]:${np}` } });
  check('Host 白名单：Host=[::1]:端口（IPv6 回环写法）→ 200', v6Get.status === 200, `status=${v6Get.status}`);
  const wrongPort = await rawReq('/api/health', { headers: { host: '127.0.0.1:1234' } });
  check('Host 白名单：Host=127.0.0.1:错端口 → 403（端口必须是本连接真实端口）', wrongPort.status === 403, `status=${wrongPort.status}`);
  const ipGet = await rawReq('/api/health', { headers: { host: `192.168.1.9:${np}` } });
  check('Host 白名单：Host=局域网 IP → 403（默认只认回环名）', ipGet.status === 403, `status=${ipGet.status}`);

  const boot = await api('/api/bootstrap');
  const b = boot.body;
  check('bootstrap 返回整包', boot.status === 200 && !!b.tracks, `status=${boot.status}`);
  check('曲目 785 首', b.stats.tracks === 785, `tracks=${b.stats.tracks}`);
  const names = b.playlists.map((p: any) => p.name).join('|');
  check('歌单 3 个（导入的三张，不再有「最近播放」）', b.playlists.length === 3, names);
  check(
    '歌单曲目 音乐 141 / 英. 371 / 日.韩. 254',
    b.playlists.map((p: any) => p.list.length).join('/') === '141/371/254',
    b.playlists.map((p: any) => p.list.length).join('/')
  );
  check('艺人 474 位（2026-12-15：合作曲拆给每位艺人后从 411 涨到 474）', b.stats.artists === 474, `artists=${b.stats.artists}`);
  /* 艺人分组键：同一个团的不同写法必须归一（B 站导入会写成 `BIGBANG` / `BIGBANG (빅뱅)`） */
  const { artistKeyOf } = await import('./clean.ts');
  check(
    '艺人分组键：BIGBANG / BIGBANG (빅뱅) / IVE (아이브) 归一，且不会把合作拆成单个字母（K/DA 不变成 K）',
    artistKeyOf('BIGBANG (빅뱅)') === artistKeyOf('BIGBANG') &&
      artistKeyOf('IVE (아이브)') === artistKeyOf('IVE') &&
      artistKeyOf('Aimer, EGOIST') !== artistKeyOf('Aimer') &&
      artistKeyOf('K/DA, 英雄联盟').includes('k/da') &&
      artistKeyOf('K/DA, 英雄联盟') !== 'k',
    `${artistKeyOf('BIGBANG (빅뱅)')} | ${artistKeyOf('K/DA, 英雄联盟')}`
  );
  /* 2026-12-15：合作曲 `A / B`、`A、B`、`A;B` 拆给每位艺人各自一页（以前整串算一个「艺人」 → 歌手页只有 1 首） */
  const { artistList } = await import('./match.ts');
  const splitKeys = new Set<string>();
  for (const t of b.tracks) {
    const parts = artistList(t.a);
    for (const p of parts.length ? parts : [t.a]) {
      const k = artistKeyOf(p) || p;
      if (k) splitKeys.add(k);
    }
  }
  check(
    '艺人列表口径：合作曲按 artistList 拆开（K/DA 不拆），艺人条数 = 拆分后去重键数；曲目都还带 ak',
    b.tracks.every((t: any) => typeof t.ak === 'string' && t.ak.length > 0) && b.artists.length === splitKeys.size,
    `${b.artists.length} / ${splitKeys.size}`
  );
  check(
    '合作曲的艺人是拆开的：`Selena Gomez / Marshmello` 这种说法不会单独成一个「艺人」',
    !b.artists.some((a: any) => / \/ |、|;/.test(a.name)),
    b.artists.filter((a: any) => / \/ |、|;/.test(a.name)).map((a: any) => a.name).slice(0, 5).join(' | ') || '(none)'
  );
  /* ---- 歌曲表 / 歌手表（catalog.ts）：tracks.song_id → songs.id → artists.id ---- */
  {
    const { openDb: openDbCat } = await import('./db.ts');
    const cdb = openDbCat(TMP_DB);
    const one = (sql: string) => Number((cdb.prepare(sql).get() as { c?: number } | undefined)?.c ?? 0);
    const total = one(`SELECT COUNT(*) c FROM tracks`);
    const linked = one(`SELECT COUNT(*) c FROM tracks WHERE song_id IS NOT NULL`);
    const songs = one(`SELECT COUNT(*) c FROM songs`);
    const artistsN = one(`SELECT COUNT(*) c FROM artists`);
    const rel = one(`SELECT COUNT(*) c FROM song_artists`);
    const orphan = one(`SELECT COUNT(*) c FROM tracks t LEFT JOIN songs s ON s.id = t.song_id WHERE t.song_id IS NOT NULL AND s.id IS NULL`);
    const noArtist = one(`SELECT COUNT(*) c FROM songs s LEFT JOIN artists a ON a.id = s.artist_id WHERE a.id IS NULL`);
    cdb.close();
    check(
      '歌曲表 / 歌手表：每首歌都挂在 songs 上（tracks.song_id → songs.id → artists.id），歌手表是实体表、不是「歌手页上的歌」',
      linked === total && songs > 0 && artistsN > 0 && rel >= total && orphan === 0 && noArtist === 0,
      JSON.stringify({ total, linked, songs, artists: artistsN, rel, orphan, noArtist })
    );
  }
  check('专辑 541 张', b.stats.albums === 541, `albums=${b.stats.albums}`);
  check('喜欢 38 首', b.liked.length === 38, `liked=${b.liked.length}`);
  check('历史 77 条 / 5 个日期分组', b.stats.history === 77 && b.stats.historyDays === 5,
    `${b.stats.history}/${b.stats.historyDays}`);
  check('曲目带色相与渐变', typeof b.tracks[0].hue === 'number' && /^rgb\(/.test(b.tracks[0].c[0]), `${b.tracks[0].hue} ${b.tracks[0].c[0]}`);
  check('每日推荐 15 首', b.daily.tracks.length === 15, `daily=${b.daily.tracks.length}`);
  const dailyRebuild = await api('/api/daily/rebuild', { method: 'POST', body: JSON.stringify({}) });
  check(
    'POST /api/daily/rebuild：自检没登录网易云 → 本机曲库兜底，照样 15 首',
    dailyRebuild.status === 200 &&
      dailyRebuild.body?.ok === true &&
      dailyRebuild.body?.source === 'library' &&
      dailyRebuild.body?.count === 15,
    JSON.stringify({ status: dailyRebuild.status, source: dailyRebuild.body?.source, count: dailyRebuild.body?.count, notes: dailyRebuild.body?.notes })
  );
  check('画像标签非空', Array.isArray(b.profile.tags) && b.profile.tags.length > 0, JSON.stringify(b.profile.tags));

  const t1 = await api('/api/tracks/0');
  check('GET /api/tracks/0', t1.status === 200 && t1.body.t === b.tracks[0].t, t1.body.t);
  const t404 = await api('/api/tracks/999999');
  check('不存在的曲目返回 404', t404.status === 404, `status=${t404.status}`);

  const pl = b.playlists[1];
  const plGet = await api(`/api/playlists/${pl.id}`);
  check('GET /api/playlists/:id', plGet.status === 200 && plGet.body.list.length === pl.list.length, `${plGet.body.list.length}`);
  const pl404 = await api('/api/playlists/999999');
  check('不存在的歌单返回 404', pl404.status === 404, `status=${pl404.status}`);

  const s1 = await api('/api/search?q=King%20Gnu');
  check('搜索「King Gnu」出曲目与艺人', s1.body.tracks.length > 0 && s1.body.artists.length > 0,
    `tracks=${s1.body.tracks.length} artists=${s1.body.artists.length}`);

  // 喜欢：加 / 删
  const likeTi = 5;
  const likeRes = await api('/api/likes', { method: 'POST', body: JSON.stringify({ ti: likeTi }) });
  check('POST /api/likes 生效', likeRes.body.liked.includes(likeTi), `liked=${likeRes.body.liked.length}`);
  const unlikeRes = await api(`/api/likes/${likeTi}`, { method: 'DELETE' });
  check('DELETE /api/likes 生效', !unlikeRes.body.liked.includes(likeTi), `liked=${unlikeRes.body.liked.length}`);

  // 历史：推一条 → 出现在历史里；「最近播放」歌单已废弃，不应该再出现
  const before = (await api('/api/bootstrap')).body.history.length;
  const histRes = await api('/api/history', { method: 'POST', body: JSON.stringify({ ti: 700, trigger: 'user_initiated' }) });
  check('POST /api/history 成功', histRes.status === 200, `status=${histRes.status}`);
  const boot2 = (await api('/api/bootstrap')).body;
  check('播放历史写入并置顶', boot2.history[0].ti === 700 && boot2.history.length === before + 1, `len ${before}→${boot2.history.length}`);
  check(
    '「最近播放」歌单已废弃（不再出现在歌单列表）',
    !boot2.playlists.some((p: any) => p.source === 'history'),
    `playlists=${boot2.playlists.length}`
  );

  // 歌单：建 / 加歌 / 删歌 / 改名 / 删除
  const created = await api('/api/playlists', { method: 'POST', body: JSON.stringify({ title: '自检歌单' }) });
  check('POST /api/playlists 建歌单', created.status === 200 && !!created.body.id, JSON.stringify(created.body.id));
  const pid = created.body.id;
  await api(`/api/playlists/${pid}/tracks`, { method: 'POST', body: JSON.stringify({ ti: 1 }) });
  await api(`/api/playlists/${pid}/tracks`, { method: 'POST', body: JSON.stringify({ ti: 2 }) });
  const withTracks = await api(`/api/playlists/${pid}`);
  check('加歌到歌单（2 首）', withTracks.body.list.length === 2, `${withTracks.body.list.length}`);
  await api(`/api/playlists/${pid}/tracks/0`, { method: 'DELETE' });
  const afterDel = await api(`/api/playlists/${pid}`);
  check('按位置删歌并重排', afterDel.body.list.length === 1 && afterDel.body.list[0] === 2, JSON.stringify(afterDel.body.list));
  const renamed = await api(`/api/playlists/${pid}`, { method: 'PATCH', body: JSON.stringify({ title: '改名后的歌单' }) });
  check('PATCH 改名', renamed.body.name === '改名后的歌单', renamed.body.name);
  const delRes = await api(`/api/playlists/${pid}`, { method: 'DELETE' });
  check('DELETE 歌单', delRes.status === 200, `status=${delRes.status}`);
  const gone = (await api('/api/playlists')).body.some((p: any) => p.id === pid);
  check('删掉的歌单不再出现在列表里', !gone, `gone=${!gone}`);

  const stream = await api('/api/audio/999999/info');
  check('不存在的曲目音源信息 available=false', stream.status === 200 && stream.body.available === false,
    JSON.stringify(stream.body).slice(0, 80));

  const audio404 = await api('/api/audio/999999');
  check('不存在的曲目音频流 404', audio404.status === 404, `status=${audio404.status}`);

  /* ---- B 站后端接口（对齐 serve.py / backend 语义，这里只断言不用外网的部分） ---- */
  const ping = await api('/api/bs/ping');
  check('B 站直连口探活 /api/bs/ping', ping.status === 200 && ping.body.ok === 1, JSON.stringify(ping.body).slice(0, 80));

  const badBvid = await api('/api/bs/cid?bvid=notabvid');
  check('/api/bs/cid 非法 bvid → 400', badBvid.status === 400, `status=${badBvid.status}`);

  const badProxy = await api('/api/audio-proxy?bvid=xx');
  check('/api/audio-proxy 非法 bvid → 400', badProxy.status === 400, `status=${badProxy.status}`);

  const account = await api('/api/bs/login/status');
  check('/api/bs/login/status 返回账号形状', account.status === 200 && typeof account.body.account?.loggedIn === 'boolean',
    JSON.stringify(account.body.account));

  const emptySearch = await api('/api/bilibili/search', { method: 'POST', body: JSON.stringify({ query: '' }) });
  check('/api/bilibili/search 空 query → 400', emptySearch.status === 400, `status=${emptySearch.status}`);

  const stat404 = await api('/api/tracks/999999/stat');
  check('/api/tracks/:ti/stat 不存在曲目 → 404', stat404.status === 404, `status=${stat404.status}`);

  const badQr = await api('/api/bs/qr?u=' + encodeURIComponent('https://example.com/x.png'));
  check('/api/bs/qr 非白名单域名 → 400', badQr.status === 400, `status=${badQr.status}`);

  const bootTracks = (await api('/api/bootstrap')).body.tracks;
  check('曲目 src 指向本服务音频代理', bootTracks[0].src === '/api/audio/0', bootTracks[0].src);

  /* ---- 本地文件夹导入（临时目录里放一个 1 秒 WAV） ---- */
  const pickRes = await api('/api/fs/pick-folder', { method: 'POST', body: '{}' });
  check('选择文件夹接口可用（stub 注入路径）', pickRes.status === 200 && pickRes.body.path === TMP_MUSIC, JSON.stringify(pickRes.body));

  const pv = await api('/api/import/folder/preview', { method: 'POST', body: JSON.stringify({ path: TMP_MUSIC }) });
  check('文件夹预览找到 1 首', pv.status === 200 && pv.body.files === 1 && pv.body.reused === 0,
    `files=${pv.body.files} reused=${pv.body.reused} sample=${JSON.stringify(pv.body.sample)}`);

  const imp = await api('/api/import/folder', { method: 'POST', body: JSON.stringify({ path: TMP_MUSIC }) });
  check('文件夹导入成新歌单', imp.status === 200 && imp.body.tracks === 1 && imp.body.added === 1,
    JSON.stringify({ id: imp.body.id, tracks: imp.body.tracks, added: imp.body.added, merged: imp.body.merged }));
  const imp2 = await api('/api/import/folder', { method: 'POST', body: JSON.stringify({ path: TMP_MUSIC }) });
  check(
    '同一个文件夹重复导入：认领同一张歌单，不新建、也不重复加行',
    imp2.status === 200 && imp2.body.merged === true && imp2.body.id === imp.body.id &&
      imp2.body.added === 0 && imp2.body.existingSkipped === 1,
    JSON.stringify({ first: imp.body.id, again: imp2.body.id, merged: imp2.body.merged, added: imp2.body.added,
      existing: imp2.body.existingSkipped })
  );
  const folderPl = (await api(`/api/playlists/${imp.body.id}`)).body;
  check('重复导入后歌单里还是 1 首（没有重复行）', folderPl.list.length === 1, `len=${folderPl.list.length}`);

  /* ---- 转移（移动/复制）+ 锚点不丢 + 移出墓碑 + 重导入不加回来 ---- */
  const SRC_PL = imp.body.id as number;
  const srcTi = folderPl.list[0] as number;
  const tgt = (await api('/api/playlists', { method: 'POST', body: JSON.stringify({ title: '转移目标' }) })).body.id as number;

  // 先给这首上 bvid 锚点，再「移动」到另一张歌单：锚点必须跟着走
  const lockSrc = await api(`/api/tracks/${srcTi}/lock`, { method: 'POST', body: JSON.stringify({ bvid: 'BV1aa411c7mD' }) });
  check('转移前：源曲目已锁 bvid', lockSrc.body.locked === true, JSON.stringify(lockSrc.body.source ?? null));
  const tr1 = await api(`/api/playlists/${tgt}/transfer`, {
    method: 'POST',
    body: JSON.stringify({ ti: srcTi, fromPlaylistId: SRC_PL, fromPosition: 0, move: true }),
  });
  check(
    '转移（移动）：目标加了 1 行、源歌单移出了 1 行',
    tr1.status === 200 && tr1.body.inserted === true && tr1.body.removed === 1,
    JSON.stringify({ inserted: tr1.body.inserted, removed: tr1.body.removed })
  );
  check('转移后锚点还在（bvid 跟随 ti，与歌单无关）',
    tr1.body.anchor?.locked === true && tr1.body.anchor?.bvid === 'BV1aa411c7mD',
    JSON.stringify(tr1.body.anchor));
  const lockAfter = await api(`/api/tracks/${srcTi}/lock`);
  check('转移后锁表仍然是锁定态', lockAfter.body.locked === true, JSON.stringify(lockAfter.body.source ?? null));
  const srcAfter = (await api(`/api/playlists/${SRC_PL}`)).body;
  const tgtAfter = (await api(`/api/playlists/${tgt}`)).body;
  check('移动后：源歌单 = 0 首 / 目标歌单 = 1 首',
    srcAfter.list.length === 0 && tgtAfter.list.length === 1 && tgtAfter.list[0] === srcTi,
    `src=${srcAfter.list.length} tgt=${JSON.stringify(tgtAfter.list)}`);

  const rem = await api(`/api/playlists/${SRC_PL}/removals`);
  check('移出的曲目记了墓碑（重导入会跳过它）', rem.body.count === 1 && rem.body.removals[0]?.ti === srcTi,
    JSON.stringify(rem.body.removals));

  const imp3 = await api('/api/import/folder', { method: 'POST', body: JSON.stringify({ path: TMP_MUSIC }) });
  const srcAfterReimport = (await api(`/api/playlists/${SRC_PL}`)).body;
  check(
    '重新导入同一个文件夹：不新建歌单、被移出的那首也不加回来',
    imp3.body.merged === true && imp3.body.id === SRC_PL && imp3.body.removedSkipped === 1 && srcAfterReimport.list.length === 0,
    JSON.stringify({ id: imp3.body.id, merged: imp3.body.merged, removedSkipped: imp3.body.removedSkipped,
      len: srcAfterReimport.list.length })
  );

  const restored = await api(`/api/playlists/${SRC_PL}/removals/restore`, { method: 'POST', body: '{}' });
  const srcRestored = (await api(`/api/playlists/${SRC_PL}`)).body;
  check('恢复移出：曲目回到源歌单、墓碑清零、锚点还在',
    restored.body.restored === 1 && restored.body.count === 0 && srcRestored.list.includes(srcTi),
    JSON.stringify({ restored: restored.body.restored, count: restored.body.count, list: srcRestored.list }));

  const trDup = await api(`/api/playlists/${tgt}/transfer`, {
    method: 'POST',
    body: JSON.stringify({ ti: srcTi, fromPlaylistId: SRC_PL, fromPosition: 0, move: false }),
  });
  const tgtDup = (await api(`/api/playlists/${tgt}`)).body;
  check('同一首再转一次：去重不重复加行', trDup.body.deduped === true && tgtDup.list.length === 1,
    JSON.stringify({ deduped: trDup.body.deduped, len: tgtDup.list.length }));

  /* ---- 重复曲目：同一首被两次导入留下的行 → /api/library/duplicates + /api/library/dedupe ---- */
  {
    const { openDb: openDbDup } = await import('./db.ts');
    const ddb = openDbDup(TMP_DB);
    const dTi = Number((ddb.prepare(`SELECT COALESCE(MAX(ti), -1) + 1 AS n FROM tracks`).get() as any).n ?? 0);
    const insDup = ddb.prepare(
      `INSERT INTO tracks (ti, id, title, artist, album, duration, cover, hue, tags_json, clean_title, clean_artist, artist_src)
       VALUES (?, ?, '重复自检曲', '重复自检艺人', ?, ?, '', 12, '[]', '重复自检曲', '重复自检艺人', 'platform')`
    );
    insDup.run(dTi, '', '重复自检专辑', 200);
    insDup.run(dTi + 1, 'bili_BV1dup411c7m', '', 201); // 后一条有 bvid、没专辑 → keeper 应该选它
    ddb.prepare(`INSERT INTO playlist_tracks (playlist_id, position, ti) VALUES (?, 99, ?)`).run(tgt, dTi);
    ddb.prepare(`INSERT INTO playlist_tracks (playlist_id, position, ti) VALUES (?, 100, ?)`).run(tgt, dTi + 1);
    ddb.close();

    const dupList = await api('/api/library/duplicates');
    const myGroup = dupList.body.groups.find((g: any) => g.tis.includes(dTi) && g.tis.includes(dTi + 1));
    check(
      'GET /api/library/duplicates：清洗曲名+清洗艺人相同、时长差 ≤8s → 归一组',
      myGroup?.tis?.length === 2,
      JSON.stringify(myGroup || null)
    );

    const ded = await api('/api/library/dedupe', { method: 'POST', body: JSON.stringify({ tis: [[dTi, dTi + 1]] }) });
    const afterDed = (await api(`/api/playlists/${tgt}`)).body;
    const dedGone = (await api(`/api/tracks/${dTi}`)).status;
    const dedLeft = (await api(`/api/tracks/${dTi + 1}`)).body;
    check(
      'POST /api/library/dedupe：合并 1 组、删 1 行，歌单指向 keeper（有 bvid 那条）且不重复',
      ded.body.ok === true && ded.body.merged === 1 && ded.body.removed === 1 &&
        dedGone === 404 && dedLeft?.ti === dTi + 1 &&
        afterDed.list.filter((x: number) => x === dTi || x === dTi + 1).length === 1,
      JSON.stringify({ merged: ded.body.merged, removed: ded.body.removed, gone: dedGone, left: dedLeft?.ti, tail: afterDed.list.slice(-2) })
    );
  }

  // 老库路径：歌单改过名、又没有上游身份记录 → 重新导入按「内容重合」认领它（不新建重名歌单）
  const { openDb: openDb2 } = await import('./db.ts');
  const rdb = openDb2(TMP_DB);
  rdb.prepare(`DELETE FROM playlist_origin WHERE playlist_id = ?`).run(SRC_PL);
  rdb.prepare(`UPDATE playlists SET title = '改过名的本地歌单' WHERE id = ?`).run(SRC_PL);
  rdb.close();
  const imp4 = await api('/api/import/folder', { method: 'POST', body: JSON.stringify({ path: TMP_MUSIC }) });
  const folderPls = (await api('/api/playlists')).body.filter((p: any) => p.source === 'folder');
  check(
    '改过名又没有上游身份的老歌单：重新导入按内容重合认领它，不新建重名歌单',
    imp4.body.id === SRC_PL && imp4.body.merged === true && folderPls.length === 1,
    JSON.stringify({ id: imp4.body.id, src: SRC_PL, merged: imp4.body.merged, folders: folderPls.map((p: any) => p.name) })
  );

  /* 同名不同文件夹：不许按名字认领（B 站「默认收藏夹」人人同名，按名认会并错内容） */
  const wavBytes2 = readFileSync(join(TMP_MUSIC, '自检音轨.wav'));
  const dirA = join(mkdtempSync(join(tmpdir(), 'es-dup-a-')), 'Music');
  const dirB = join(mkdtempSync(join(tmpdir(), 'es-dup-b-')), 'Music');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  writeFileSync(join(dirA, '甲.wav'), wavBytes2);
  writeFileSync(join(dirB, '乙.wav'), wavBytes2);
  const impA = await api('/api/import/folder', { method: 'POST', body: JSON.stringify({ path: dirA }) });
  const impB = await api('/api/import/folder', { method: 'POST', body: JSON.stringify({ path: dirB }) });
  check(
    '同名不同文件夹：各建各的，不按歌单名认领',
    impA.body.id !== impB.body.id && impA.body.merged === false && impB.body.merged === false,
    JSON.stringify({ a: impA.body.id, b: impB.body.id, mergedA: impA.body.merged, mergedB: impB.body.merged })
  );

  /* 同名不同 ti：目标里先有一条无锚点的，转入带 bvid 的那条 → 换过去，不判「已存在」丢掉锚点 */
  const { openDb: openDbForSeed } = await import('./db.ts');
  const wdb = openDbForSeed(TMP_DB);
  const baseTi = Number((wdb.prepare(`SELECT COALESCE(MAX(ti), -1) + 1 AS n FROM tracks`).get() as any).n ?? 0);
  const insTrackSql = `INSERT INTO tracks (ti, id, title, artist, album, duration, cover, hue, tags_json) VALUES (?, ?, '同名曲', '同一艺人', '', 200, '', 12, '[]')`;
  wdb.prepare(insTrackSql).run(baseTi, '');
  wdb.prepare(insTrackSql).run(baseTi + 1, 'bili_BV1aa411c7mD');
  wdb.prepare(insTrackSql).run(baseTi + 2, 'bili_BV1bb411c7mD'); // 后面测「锚点校准」用，先不锁
  wdb.close();

  const tgt2 = (await api('/api/playlists', { method: 'POST', body: JSON.stringify({ title: '同名去重目标' }) })).body.id as number;
  await api(`/api/playlists/${tgt2}/tracks`, { method: 'POST', body: JSON.stringify({ ti: baseTi }) });
  const trUp = await api(`/api/playlists/${tgt2}/transfer`, { method: 'POST', body: JSON.stringify({ ti: baseTi + 1, move: false }) });
  const tgt2After = (await api(`/api/playlists/${tgt2}`)).body;
  check(
    '同名不同 ti：把目标里无锚点的那行换成带 bvid 的 ti（不判「已存在」）',
    trUp.body.upgraded === true && tgt2After.list.length === 1 && tgt2After.list[0] === baseTi + 1,
    JSON.stringify({ upgraded: trUp.body.upgraded, list: tgt2After.list })
  );

  /* 锚点校准：库里 bili_<bvid> 但锁表没记录的曲目，一次补齐 */
  const heal = await api('/api/locks/heal', { method: 'POST', body: '{}' });
  const healedLock = await api(`/api/tracks/${baseTi + 2}/lock`);
  check('锚点校准：bili_ 曲目补锁成功',
    heal.status === 200 && heal.body.locked >= 1 && healedLock.body.locked === true,
    JSON.stringify({ scanned: heal.body.scanned, locked: heal.body.locked, total: heal.body.lockedTotal }));
  // 用户主动「搜索其他版本」过的 bili_ 曲目（锁行 locked=0）：校准不许硬塞回来
  await api(`/api/tracks/${baseTi + 1}/lock`, { method: 'POST', body: JSON.stringify({ clear: true }) });
  const heal2 = await api('/api/locks/heal', { method: 'POST', body: '{}' });
  const stillClear = await api(`/api/tracks/${baseTi + 1}/lock`);
  check('锚点校准尊重用户换源：locked=0 的 bili_ 曲目不会被重新锁上',
    heal2.status === 200 && stillClear.body.locked === false,
    JSON.stringify({ locked: stillClear.body.locked, healedNow: heal2.body.locked }));

  const localTrack = (await api('/api/bootstrap')).body.tracks.find((t: any) => /local-audio/.test(t.src || ''));
  check('本地曲目 src 指向 /api/local-audio', !!localTrack, localTrack ? localTrack.src : 'no local track');
  if (localTrack) {
    const range = await fetch(`${base}/api/local-audio/${localTrack.ti}`, { headers: { range: 'bytes=0-99' } });
    check('本地音源支持 Range（206 + content-range）', range.status === 206 && !!range.headers.get('content-range'),
      `${range.status} ${range.headers.get('content-range')}`);
    await range.arrayBuffer();
  }

  const badFolder = await api('/api/import/folder/preview', { method: 'POST', body: JSON.stringify({ path: join(TMP_MUSIC, '没有这个子目录') }) });
  check('不存在的文件夹给出可读错误', badFolder.status === 400 && /不存在|没有访问权限/.test(badFolder.body.error || ''),
    badFolder.body.error);

  const bad = await api('/api/nope');
  check('未知路由 404', bad.status === 404, `status=${bad.status}`);

  const missing = await api('/api/playlists/abc');
  check('非法 id 返回 400', missing.status === 400, `status=${missing.status}`);

  /* ---- 音源链路：/api/stream（预解析 / 备用档 / 绑定音源） ---- */
  const s404 = await api('/api/stream/999999');
  check('/api/stream 不存在的曲目 → 404', s404.status === 404, `status=${s404.status}`);

  const s0 = await api('/api/stream/0');
  check(
    '/api/stream/0 命中缓存、返回可播地址',
    s0.status === 200 && s0.body.ok === true && s0.body.cached === true && /^\/api\/audio\/0\?v=/.test(s0.body.url || ''),
    JSON.stringify({ cached: s0.body.cached, url: s0.body.url, source: s0.body.source })
  );

  const pref = await api('/api/stream/0?prefetch=1');
  check(
    '/api/stream?prefetch=1 立刻返回 pending、已缓存的不重复解析',
    pref.status === 200 && pref.body.pending === true && pref.body.cached === true,
    JSON.stringify(pref.body)
  );

  const bindBad = await api('/api/tracks/0/bind-source', { method: 'POST', body: JSON.stringify({ bvid: 'xx' }) });
  check('绑定音源：非法 bvid → 400', bindBad.status === 400, `status=${bindBad.status}`);

  const bind404 = await api('/api/tracks/999999/bind-source', {
    method: 'POST',
    body: JSON.stringify({ bvid: 'BV1xx411c7mD' }),
  });
  check('绑定音源：不存在曲目 → 404', bind404.status === 404, `status=${bind404.status}`);

  const unbind = await api('/api/tracks/0/bind-source', { method: 'POST', body: JSON.stringify({ clear: true }) });
  check('解绑音源：clear=true 清掉绑定', unbind.status === 200 && unbind.body.cleared === true, JSON.stringify(unbind.body));

  /* ---- 匹配口径纯函数（不上网）：三级查询阶梯 + 候选打分 ---- */
  const { buildQueryLadder, scoreCandidate, tradToSimp } = await import('./match.ts');
  const ladder = buildQueryLadder('夜に駆ける (feat. 幾田りら)', 'YOASOBI / Ayase');
  check(
    '阶梯查询：L1 精确（去括号按主艺人）→ L2 宽泛',
    ladder[0] === '夜に駆ける YOASOBI' && ladder.includes('夜に駆ける 音频') && ladder.length <= 4,
    ladder.join(' | ')
  );
  const ladderTrad = buildQueryLadder('愛をこめて', '米津玄師');
  check('阶梯查询：繁体标题归一成简体', tradToSimp('愛をこめて') === '爱をこめて' && ladderTrad.some((q) => q.includes('爱')), ladderTrad.join(' | '));

  const candBase = { title: '夜に駆ける', artist: 'YOASOBI', duration: 261 };
  const okScore = scoreCandidate('夜に駆ける', 'YOASOBI', 261, candBase);
  const coverScore = scoreCandidate('夜に駆ける', 'YOASOBI', 261, { ...candBase, title: '夜に駆ける 翻唱' });
  const instScore = scoreCandidate('夜に駆ける', 'YOASOBI', 261, { ...candBase, title: '夜に駆ける 伴奏' });
  const longScore = scoreCandidate('夜に駆ける', 'YOASOBI', 261, { ...candBase, title: '夜に駆ける MV 完整版', duration: 420 });
  const otherTitle = scoreCandidate('夜に駆ける', 'YOASOBI', 261, { title: '群青', artist: 'YOASOBI', duration: 261 });
  check(
    '打分：正片高分 / 伴奏硬剔除 / 翻唱降权 / 超长 MV 扣分 / 他曲淘汰',
    (okScore ?? 0) >= 9 &&
      instScore === null &&
      (coverScore ?? 0) < (okScore ?? 0) &&
      (longScore ?? 0) < (okScore ?? 0) &&
      otherTitle === null,
    `ok=${okScore} cover=${coverScore} inst=${instScore} long=${longScore} other=${otherTitle}`
  );

  /* ---- 方案 B：语种判定 / 顺位表 / 30s 试听硬拦截（纯函数，不上网） ---- */
  const planb = await import('./planb.ts');
  check(
    '语种判定：汉字→zh / 假名→jk / 谚文→jk / 纯拉丁→en（曲名优先，歌手兜底）',
    planb.classifyRouteLanguage('千千阙歌', '陈慧娴') === 'zh' &&
      planb.classifyRouteLanguage('夜に駆ける', 'YOASOBI') === 'jk' &&
      planb.classifyRouteLanguage('봄날', '방탄소년단') === 'jk' &&
      planb.classifyRouteLanguage('Dynamite', '방탄소년단') === 'en' &&
      planb.classifyRouteLanguage('Shape of You', 'Ed Sheeran') === 'en',
    [
      planb.classifyRouteLanguage('千千阙歌', '陈慧娴'),
      planb.classifyRouteLanguage('夜に駆ける', 'YOASOBI'),
      planb.classifyRouteLanguage('봄날', '방탄소년단'),
      planb.classifyRouteLanguage('Dynamite', '방탄소년단'),
      planb.classifyRouteLanguage('Shape of You', 'Ed Sheeran'),
    ].join(' ')
  );
  const zhPlan = planb.planFor('zh');
  const enPlan = planb.planFor('en');
  check(
    '顺位表：中文 = 缓存→网易云→QQ→酷我→咪咕→B站→YT',
    zhPlan.join('>') === 'cache>netease>qq>kuwo>migu>bili>ytmusic',
    zhPlan.join('>')
  );
  check(
    '顺位表：英文 = 缓存→网易云→QQ→YT→B站（YT 在 B 站之前）',
    enPlan.join('>') === 'cache>netease>qq>ytmusic>bili',
    enPlan.join('>')
  );
  check(
    '30s 试听硬拦截：<50s + 标准>90s 判残片；正常长度放行',
    planb.isPreviewFragment(planb.estimateSeconds(400_000), 260) === true &&
      planb.isPreviewFragment(planb.estimateSeconds(4_000_000), 260) === false &&
      planb.isPreviewFragment(planb.estimateSeconds(400_000), 60) === false,
    `10s/260→${planb.isPreviewFragment(planb.estimateSeconds(400_000), 260)} 100s/260→${planb.isPreviewFragment(planb.estimateSeconds(4_000_000), 260)}`
  );
  const planApi = await api('/api/route/plan?t=' + encodeURIComponent('夜に駆ける') + '&a=YOASOBI');
  check(
    'GET /api/route/plan：返回语种 + 顺位标签',
    planApi.status === 200 && planApi.body.lang === 'jk' && planApi.body.ladder.length === 5,
    JSON.stringify(planApi.body.ladder?.map((x: any) => x.label))
  );

  /* ---- 曲目语种（langdet.ts）：歌单列表 / 语种校对读的就是它 ---- */
  const langdet = await import('./langdet.ts');
  /** 用户截图里的四首错判 + 汉字/假名/谚文/英文的基准用例 */
  const langCases: Array<[string, string, string, string]> = [
    ['Sunset Glow (红霞)', 'BIGBANG', 'ko', '拉丁标题 + 括号中文译名 → 韩语（旧口径判中文）'],
    ['GiiiRIP', 'BIGBANG', 'ko', '拉丁标题 + 韩团 → 韩语（旧口径判英语）'],
    ['CRAZY 官方MV—LE SSERAFIM(2024)(AI 高清修复)', 'LE SSERAFIM', 'ko', '搬运噪声里的汉字不算语种证据'],
    ['Looks Can Kill', 'IVE', 'ko', '拉丁标题 + 韩团 → 韩语（旧口径判英语）'],
    ['Automatic', '宇多田ヒカル', 'ja', '艺人假名 → 日语'],
    ['Beautiful World', '宇多田光', 'ja', '艺人中文写法命中词典 → 日语'],
    ['泡', 'King Gnu', 'ja', '汉字标题 + 日团 → 日语'],
    ['The Boys', "Girls' Generation", 'ko', '少女时代（全称）→ 韩语'],
    ['眼鼻嘴', '太阳TAEYANG', 'ko', '汉字标题 + 中文写法的韩团成员'],
    ['咆哮', 'EXO', 'ko', '汉字标题 + 韩团'],
    ['天黑黑', '孙燕姿', 'zh', '纯中文'],
    ['Yellow', 'Coldplay', 'en', '纯英文'],
    ['Falling Up', 'Dean Lewis', 'en', '短词 key（dean）不能误伤 Dean Lewis'],
    ['1999', 'Charli xcx, Troye Sivan', 'en', '纯数字标题退回艺人字段'],
    ['퇴사할게여I\'m gonna TOESA', '田小娟', 'ko', '谚文标题'],
    ['君の名は', 'RADWIMPS', 'ja', '假名标题'],
    ['ピースサイン 伴奏', '米津玄師', 'instrumental', '伴奏印记优先'],
    ['未知艺人占位', '未知艺人', 'zh', '未知艺人不能当语种证据'],
  ];
  const langWrong = langCases.filter(([t, a, want]) => langdet.detectLanguage({ title: t, artist: a }).lang !== want);
  check(
    `曲目语种判定：${langCases.length} 条用例（含截图里的 4 首错判）`,
    langWrong.length === 0,
    langWrong.length
      ? langWrong
          .map(([t, a, want]) => `${t}／${a} 期望 ${want} 实得 ${langdet.detectLanguage({ title: t, artist: a }).lang}`)
          .join(' ; ')
      : langCases.map(([t, , want]) => `${t.slice(0, 8)}=${want}`).join(' ')
  );

  /* ---- 平台语种 / 歌词证据 / 证据等级（截图问题：平台有权威语种，别只靠字符集猜） ---- */
  const qqMap: Record<number, string | null> = { 0: 'zh', 1: 'zh', 2: 'zh', 3: 'ja', 4: 'ko', 5: 'en', 6: 'other', 9: 'instrumental', 7: null, 8: null };
  const qqWrong = Object.entries(qqMap).filter(([code, want]) => langdet.languageFromQqCode(Number(code)) !== want);
  check(
    'QQ 语种编码映射：0/1/2→zh · 3→ja · 4→ko · 5→en · 6→other · 9→instrumental · 未收录→null',
    qqWrong.length === 0,
    qqWrong.map(([c]) => `${c}→${langdet.languageFromQqCode(Number(c))}`).join(',') || 'ok'
  );

  const lrcKo = '[00:01.00]이제 너 없이도 잘 지낼 것 같아\n[00:03.20]I am fine';
  const lrcJa = '[00:01.00]君の名前を呼ぶよ\n[00:02.00]la la la';
  const lrcZh = '[00:01.00]天黑黑 欲落雨\n[00:02.00]我爱上让我奋不顾身的一个人';
  const lrcEn = '[00:01.00]Look at the stars, look how they shine for you';
  const lrcCredit = '[ti:测试]\n[00:00.000]作词 : 某某\n[00:01.00]이별';
  check(
    '歌词证据：谚文→ko / 假名→ja / 汉字→zh / 拉丁→en；制作信息行不参与；空歌词→null',
    langdet.languageFromLyrics(lrcKo) === 'ko' &&
      langdet.languageFromLyrics(lrcJa) === 'ja' &&
      langdet.languageFromLyrics(lrcZh) === 'zh' &&
      langdet.languageFromLyrics(lrcEn) === 'en' &&
      langdet.languageFromLyrics(lrcCredit) === 'ko' &&
      langdet.languageFromLyrics('') === null,
    [
      langdet.languageFromLyrics(lrcKo),
      langdet.languageFromLyrics(lrcJa),
      langdet.languageFromLyrics(lrcZh),
      langdet.languageFromLyrics(lrcEn),
      langdet.languageFromLyrics(lrcCredit),
      langdet.languageFromLyrics(''),
    ].join(' ')
  );

  /* 证据等级：手改 > 平台 > 歌词 > 规则（用一行的真实写库来验，验完复位） */
  const { serverDb: sdbx } = await import('./server.ts');
  const rankTi = 3;
  const rankLog: string[] = [];
  const rank = (label: string, ret: boolean) => rankLog.push(`${label}:${ret ? 'Y' : 'n'}`);
  const rankRow = () => sdbx.prepare(`SELECT language, language_src FROM tracks WHERE ti = ?`).get(rankTi) as { language: string; language_src: string };
  langdet.resetLanguage(sdbx, rankTi);
  rank('rule', langdet.applyLanguage(sdbx, rankTi, 'ko', 'platform'));
  rank('lyric', langdet.applyLanguage(sdbx, rankTi, 'ja', 'lyric'));
  rank('auto', langdet.applyLanguage(sdbx, rankTi, 'en', 'auto'));
  const afterPlatform = rankRow();
  langdet.setUserLanguage(sdbx, rankTi, 'ja');
  rank('platform-over-user', langdet.applyLanguage(sdbx, rankTi, 'en', 'platform'));
  const afterUser = rankRow();
  langdet.resetLanguage(sdbx, rankTi);
  const afterReset = rankRow();
  check(
    '证据等级：平台语种盖过规则/歌词，手改最高（平台也盖不动），reset 回到规则',
    afterPlatform.language === 'ko' &&
      afterPlatform.language_src === 'platform' &&
      afterUser.language === 'ja' &&
      afterUser.language_src === 'user' &&
      afterReset.language_src === 'auto' &&
      rankLog.join(' ') === 'rule:Y lyric:n auto:n platform-over-user:n',
    `${rankLog.join(' ')} | 平台后 ${afterPlatform.language}/${afterPlatform.language_src} | 手改后 ${afterUser.language}/${afterUser.language_src} | reset 后 ${afterReset.language_src}`
  );

  const langUser = await api('/api/tracks/0/language', { method: 'POST', body: JSON.stringify({ language: 'ko' }) });  const langAfter = await api('/api/tracks/0');
  check(
    'POST /api/tracks/:ti/language 手改语种：lang=ko + langSrc=user（bootstrap 里读得到）',
    langUser.status === 200 && langUser.body.lang === 'ko' && langAfter.body.lang === 'ko' && langAfter.body.langSrc === 'user',
    JSON.stringify({ api: langUser.body.lang, dto: langAfter.body.lang, src: langAfter.body.langSrc })
  );
  const langBad = await api('/api/tracks/0/language', { method: 'POST', body: JSON.stringify({ language: 'klingon' }) });
  check('手改语种：非法取值 → 400', langBad.status === 400, `status=${langBad.status}`);
  const langReset = await api('/api/tracks/0/language', { method: 'POST', body: JSON.stringify({ reset: true }) });
  check(
    '取消手改：reset=true 回到规则判定（langSrc 回到 auto）',
    langReset.status === 200 && langReset.body.langSrc === 'auto' && langReset.body.track.langSrc === 'auto',
    JSON.stringify({ lang: langReset.body.lang, src: langReset.body.langSrc })
  );
  const rescan = await api(`/api/playlists/${pl.id}/language/rescan`, { method: 'POST', body: JSON.stringify({}) });
  check(
    'POST /api/playlists/:id/language/rescan：整单重判 + 语种分布',
    rescan.status === 200 &&
      rescan.body.total > 0 &&
      typeof rescan.body.changed === 'number' &&
      Object.values(rescan.body.counts).reduce((a: number, b: any) => a + Number(b), 0) === rescan.body.total,
    JSON.stringify(rescan.body.counts)
  );

  /* ---- 手工校正曲目（校对结果卡片里的「就地改」） ---- */
  const beforeManual = (await api('/api/tracks/1')).body;
  const patched = await api('/api/tracks/1', {
    method: 'PATCH',
    body: JSON.stringify({ title: '手工改的曲名', artist: '手工改的艺人' }),
  });
  const afterManual = (await api('/api/tracks/1')).body;
  check(
    'PATCH /api/tracks/:ti：改曲名/艺人 → artSrc=user、clean_* 跟着重算、语种重判',
    patched.status === 200 &&
      patched.body.track.t === '手工改的曲名' &&
      patched.body.track.a === '手工改的艺人' &&
      afterManual.artSrc === 'user' &&
      afterManual.ct === '手工改的曲名' &&
      typeof afterManual.lang === 'string' &&
      afterManual.lang.length > 0,
    JSON.stringify({ t: afterManual.t, a: afterManual.a, ct: afterManual.ct, artSrc: afterManual.artSrc, lang: afterManual.lang })
  );
  // 改回去，别影响后面的用例
  await api('/api/tracks/1', { method: 'PATCH', body: JSON.stringify({ title: beforeManual.t, artist: beforeManual.a }) });
  const patchBad = await api('/api/tracks/1', { method: 'PATCH', body: JSON.stringify({}) });
  check('PATCH /api/tracks/:ti：一个字段都不给 → 400', patchBad.status === 400, `status=${patchBad.status}`);
  const patch404 = await api('/api/tracks/999999', { method: 'PATCH', body: JSON.stringify({ title: 'x' }) });
  check('PATCH /api/tracks/:ti：不存在的曲目 → 404', patch404.status === 404, `status=${patch404.status}`);

  /* ---- 艺人来历（artist_src）：这一列决定「校对能不能拿艺人去搜」 ---- */
  const cleanProbe = (await import('./clean.ts')) as typeof import('./clean.ts');
  check(
    '艺人来历推断：未知艺人→unknown · 频道号→uploader · 有原文→title · 其余→seed，且只有可信来源才允许进搜索词',
    cleanProbe.inferArtistSrc('未知艺人') === 'unknown' &&
      cleanProbe.inferArtistSrc('XX音乐频道') === 'uploader' &&
      cleanProbe.inferArtistSrc('BIGBANG', '【Hi-Res】BIGBANG - FANTASTIC BABY') === 'title' &&
      cleanProbe.inferArtistSrc('BIGBANG') === 'seed' &&
      !cleanProbe.artistTrusted('uploader') &&
      !cleanProbe.artistTrusted('unknown') &&
      cleanProbe.artistTrusted('title'),
    JSON.stringify({
      unknown: cleanProbe.inferArtistSrc('未知艺人'),
      channel: cleanProbe.inferArtistSrc('XX音乐频道'),
      title: cleanProbe.inferArtistSrc('BIGBANG', '【Hi-Res】BIGBANG - FANTASTIC BABY'),
      seed: cleanProbe.inferArtistSrc('BIGBANG'),
    })
  );
  check(
    'bootstrap 每首曲目都带 artSrc（老库由 artist_src_v1 回填）',
    b.tracks.every((t: any) => typeof t.artSrc === 'string') && b.tracks.some((t: any) => t.artSrc === 'seed'),
    `${b.tracks.filter((t: any) => t.artSrc === 'seed').length} 首 seed`
  );

  /* ---- 五维标签（tagdim.ts）：语种 · 风格 · 场景 · 情感 · 主题 ---- */
  const tg = await import('./tagdim.ts');
  // 纯函数：一维一值不乱来（语种单源）、纯音乐不靠标签也判得出、标签归位认得老写法
  const dNoise = tg.deriveTags({ title: 'Sunset Glow (红霞)', artist: 'BIGBANG', language: '' });
  check(
    '五维推导：语种单源（BIGBANG 的拉丁标题判 ko，且只有一条 lang）',
    dNoise.filter((t) => t.dim === 'lang').length === 1 &&
      dNoise.find((t) => t.dim === 'lang')?.value === 'ko' &&
      dNoise.some((t) => t.dim === 'style' && t.value === 'kpop'),
    JSON.stringify(dNoise)
  );
  const dInst = tg.deriveTags({ title: 'Merry Christmas Mr. Lawrence (Instrumental)', artist: '坂本龍一' });
  check(
    '五维推导：伴奏印记 → 语种·纯音乐 + 风格·器乐 + 情感·平静',
    dInst.some((t) => t.dim === 'lang' && t.value === 'instrumental') &&
      dInst.some((t) => t.dim === 'style' && t.value === 'instrumental') &&
      dInst.some((t) => t.dim === 'mood' && t.value === 'calm'),
    JSON.stringify(dInst)
  );
  const dPl = tg.deriveTags({ title: 'Automatic', artist: '宇多田ヒカル', playlistTags: ['ACG', '日语', '现场'] });
  check(
    '五维推导：歌单标签落到曲目（theme·acg / scene·live 记 playlist 级），但语种仍只吃判定不吃标签',
    dPl.some((t) => t.dim === 'theme' && t.value === 'acg' && t.src === 'playlist') &&
      dPl.some((t) => t.dim === 'scene' && t.value === 'live' && t.src === 'playlist') &&
      dPl.filter((t) => t.dim === 'lang').length === 1 &&
      dPl.find((t) => t.dim === 'lang')?.src === 'lang',
    JSON.stringify(dPl)
  );
  check(
    '五维推导：老标签归位（日语→lang.ja · ACG→theme.acg · 现场→scene.live · 粤语→zh+cantopop）',
    JSON.stringify(tg.mapLegacyTag('日语')) === '[["lang","ja"]]' &&
      JSON.stringify(tg.mapLegacyTag('ACG')) === '[["theme","acg"]]' &&
      JSON.stringify(tg.mapLegacyTag('现场')) === '[["scene","live"]]' &&
      tg.mapLegacyTag('粤语').some(([d, v]) => d === 'lang' && v === 'zh') &&
      tg.mapLegacyTag('粤语').some(([d, v]) => d === 'style' && v === 'cantopop') &&
      tg.mapLegacyTag('totally-unknown-tag').length === 0,
    JSON.stringify(tg.mapLegacyTag('粤语'))
  );

  const tagStats = await api('/api/tag/stats');
  const tagDims = tagStats.body?.dims || [];
  check(
    'GET /api/tag/stats：5 个维度齐全且顺序固定（语种/风格/场景/情感/主题）',
    tagStats.status === 200 &&
      tagDims.length === 5 &&
      tagDims.map((d: any) => d.dim).join(',') === 'lang,style,scene,mood,theme' &&
      tagStats.body.portrait.length === 5,
    tagDims.map((d: any) => `${d.dim}:${d.covered}/${d.total}`).join(' ')
  );
  const langDim = tagDims.find((d: any) => d.dim === 'lang');
  check(
    '五维统计：语种维接近满覆盖（回填顺手补空语种，歌单列表/校对/统计同一列）',
    langDim &&
      langDim.total > 0 &&
      langDim.covered / langDim.total >= 0.98 &&
      langDim.rows.every((r: any) => r.srcs.includes('lang')),
    `${langDim?.covered}/${langDim?.total} 未标注=${langDim?.unlabeled}`
  );
  const styleDim = tagDims.find((d: any) => d.dim === 'style');
  check(
    '五维统计：风格维有值且有可播放队列（每行 list 非空、来源可追）',
    !!styleDim &&
      styleDim.rows.length > 0 &&
      styleDim.rows.every((r: any) => Array.isArray(r.list) && r.list.length > 0 && r.srcs.length > 0),
    styleDim ? styleDim.rows.map((r: any) => `${r.label}(${r.srcs.join('+')})`).join(' ') : 'no style dim'
  );
  // 用户口径：平台/导入给的歌单标签要直接算进曲目维度（不是只列在归位表里）
  check(
    '五维统计：歌单标签已落到曲目（风格/场景/主题三维都能看到 playlist 依据）',
    ['style', 'scene', 'theme'].every((dim) => {
      const d = tagDims.find((x: any) => x.dim === dim);
      return d && d.covered > 0 && d.rows.some((r: any) => r.srcs.includes('playlist'));
    }),
    tagDims.map((d: any) => `${d.dim}:${d.covered}/${d.total}`).join(' ')
  );
  const inv = tagStats.body.inventory;
  check(
    'GET /api/tag/stats：现有自由标签归位（每个写法落到一维，认不出的单列不丢）',
    !!inv &&
      inv.totalTags > 0 &&
      inv.dims.length === 5 &&
      inv.dims.every((d: any) => Array.isArray(d.tags)) &&
      Array.isArray(inv.unmapped) &&
      inv.dims.some((d: any) => d.tags.length > 0),
    `${inv?.totalTags} 个写法 / 认不出 ${inv?.unmapped?.length}`
  );
  // 集合级歌单标签 → 曲目（记住它是 user 级，重建不能抹掉）
  const sampleTi = pl.list[0];
  const applyRes = await api('/api/tags/apply', {
    method: 'POST',
    body: JSON.stringify({ dim: 'theme', value: '二次元', playlistId: pl.id }),
  });
  const tagApplied = applyRes.body.tagged as number;
  check(
    'POST /api/tags/apply：整张歌单落到「主题·二次元」（tagged ≈ 歌单曲目数，库里不存在的 ti 跳过）',
    applyRes.status === 200 && tagApplied > 0 && tagApplied <= pl.list.length && applyRes.body.value === 'acg',
    JSON.stringify({ tagged: tagApplied, len: pl.list.length, value: applyRes.body.value })
  );
  const themeAfter = (applyRes.body.stats?.dims || []).find((d: any) => d.dim === 'theme');
  check(
    '落标签后主题维立刻涨（acg 曲目数 ≥ 落下的曲目数，统计同一口径）',
    !!themeAfter && (themeAfter.rows.find((r: any) => r.value === 'acg')?.tracks || 0) >= tagApplied,
    themeAfter?.rows.map((r: any) => `${r.value}:${r.tracks}`).join(' ')
  );
  const rebuildRes = await api('/api/tags/rebuild', { method: 'POST', body: JSON.stringify({}) });
  const afterRebuild = await api(`/api/tracks/${sampleTi}/tags`);
  check(
    'POST /api/tags/rebuild：全量重建保留手工标签 + 汇报歌单标签的区分度过滤结果',
    rebuildRes.status === 200 &&
      rebuildRes.body.rows > 0 &&
      typeof rebuildRes.body.playlistTagsUsed === 'number' &&
      rebuildRes.body.playlistTagsUsed > 0 &&
      typeof rebuildRes.body.playlistTagsSkipped === 'number' &&
      afterRebuild.body.tags.some((t: any) => t.dim === 'theme' && t.value === 'acg' && t.src === 'user'),
    JSON.stringify({
      rows: rebuildRes.body.rows,
      filled: rebuildRes.body.languageFilled,
      used: rebuildRes.body.playlistTagsUsed,
      skipped: rebuildRes.body.playlistTagsSkipped,
      ms: rebuildRes.body.tookMs,
    })
  );
  const removeRes = await api('/api/tags/remove', {
    method: 'POST',
    body: JSON.stringify({ dim: 'theme', value: 'acg', playlistId: pl.id }),
  });
  const afterRemove = await api(`/api/tracks/${sampleTi}/tags`);
  check(
    'POST /api/tags/remove：撤销批量手工标签（撤完不再有 user 行）',
    removeRes.status === 200 &&
      removeRes.body.removed === tagApplied &&
      !afterRemove.body.tags.some((t: any) => t.src === 'user' && t.dim === 'theme' && t.value === 'acg'),
    JSON.stringify({ removed: removeRes.body.removed, tags: afterRemove.body.tags })
  );
  const singleTag = await api(`/api/tracks/${sampleTi}/tags`, { method: 'POST', body: JSON.stringify({ dim: 'mood', value: '治愈' }) });
  check(
    'POST /api/tracks/:ti/tags：单曲手打中文标签（「治愈」→ mood.healing，src=user）',
    singleTag.status === 200 &&
      singleTag.body.tag.value === 'healing' &&
      singleTag.body.tags.some((t: any) => t.dim === 'mood' && t.value === 'healing' && t.src === 'user'),
    JSON.stringify(singleTag.body.tag)
  );
  const badTag = await api(`/api/tracks/${sampleTi}/tags`, { method: 'POST', body: JSON.stringify({ dim: 'color', value: '蓝' }) });
  check('手打标签：非法维度 → 400/500（抛错由统一错误层转出）', badTag.status >= 400, `status=${badTag.status}`);
  await api(`/api/tracks/${sampleTi}/tags/mood/healing`, { method: 'DELETE' });

  /* ---- Agent 简报（/api/agent/brief）：统计的机器可读版，口径必须与统计页一致 ---- */
  const brief = await api('/api/agent/brief');
  const bb = brief.body || {};
  // 用「同一时刻」的 bootstrap 对齐口径（前面几条用例往库里加过曲目）
  const freshBoot = await api('/api/bootstrap');
  check(
    'GET /api/agent/brief：schema/headline/五维/硬约束 齐全，曲库数与 bootstrap.stats 一致',
    brief.status === 200 &&
      bb.schema === 'echosoda.agent-brief/1' &&
      typeof bb.headline === 'string' &&
      bb.headline.length > 0 &&
      Array.isArray(bb.dimensions) &&
      bb.dimensions.length === 5 &&
      bb.dimensions.every((d: any) => typeof d.coverage === 'number' && Array.isArray(d.top)) &&
      Array.isArray(bb.rules) &&
      bb.rules.length >= 5 &&
      bb.library?.tracks === freshBoot.body.stats.tracks &&
      bb.library?.liked === freshBoot.body.liked.length,
    `${bb.library?.tracks}/${freshBoot.body.stats.tracks} 首 · rules=${bb.rules?.length} · dims=${bb.dimensions?.length}`
  );
  check(
    'Agent 简报：候选池可点名（未听池 + 每维 pick 都是库里真实 ti）',
    Array.isArray(bb.pool?.unheard?.sample) &&
      typeof bb.pool?.unheard?.count === 'number' &&
      Array.isArray(bb.pool?.byDim) &&
      bb.pool.byDim.every((g: any) => Array.isArray(g.pick) && g.pick.every((t: any) => typeof t.ti === 'number' && !!b.tracks[t.ti])),
    `unheard=${bb.pool?.unheard?.count} groups=${bb.pool?.byDim?.length}`
  );
  check(
    'Agent 简报：覆盖率不足的维度被点名（coverageWarnings 与 <30% 维度一致）',
    Array.isArray(bb.coverageWarnings) &&
      bb.coverageWarnings.length === bb.dimensions.filter((d: any) => d.coverage < 0.3).length,
    (bb.coverageWarnings || []).map((w: any) => `${w.label}${Math.round(w.coverage * 100)}%`).join(' ')
  );
  const mdRes = await fetch(base + '/api/agent/brief.md');
  const mdText = await mdRes.text();
  check(
    'GET /api/agent/brief.md：text/markdown + 含一句话画像/五维表/硬约束/接口清单',
    mdRes.status === 200 &&
      String(mdRes.headers.get('content-type') || '').includes('text/markdown') &&
      mdText.includes('一句话画像') &&
      mdText.includes('五维偏好') &&
      mdText.includes('硬约束') &&
      mdText.includes('/api/tag/stats'),
    `${(mdText.length / 1024).toFixed(1)} KB content-type=${mdRes.headers.get('content-type')}`
  );

  /* ---- 内置 mihomo：订阅本地解析 + 配置红线（不上网） ---- */
  const mh = await import('./mihomo.ts');
  const nodeList = [
    'ss://YWVzLTEyOC1nY206cGFzcw@1.2.3.4:8388#%E9%A6%99%E6%B8%AF',
    'trojan://pw@example.com:443?sni=x.example.com#%E6%97%A5%E6%9C%AC',
    'vmess://' + Buffer.from(JSON.stringify({ v: 2, ps: 'us', add: '5.6.7.8', port: '443', id: 'uuid-1', aid: '0', net: 'ws' })).toString('base64'),
  ].join('\n');
  const parsedSub = mh.parseSubscription(Buffer.from(nodeList).toString('base64'));
  check('订阅：Base64 节点列表本地解析（ss/trojan/vmess）', parsedSub.kind === 'nodes' && parsedSub.count === 3, `${parsedSub.kind}/${parsedSub.count} ${parsedSub.note}`);
  const yamlSub = mh.parseSubscription('mixed-port: 7890\nproxies:\n  - name: a\n    type: ss\n');
  check('订阅：标准 Clash YAML 走 proxy-providers', yamlSub.kind === 'yaml', yamlSub.note);
  const genCfg = mh.buildConfig(parsedSub, 'https://sub.example.com/x');
  check(
    'mihomo 配置红线：回环端口 + url-test 目标 music.youtube.com/generate_204 + 600s + 无 TUN',
    /mixed-port: 17892/.test(genCfg) &&
      /external-controller: 127\.0\.0\.1:19092/.test(genCfg) &&
      /url: https:\/\/music\.youtube\.com\/generate_204/.test(genCfg) &&
      /interval: 600/.test(genCfg) &&
      !/^\s*tun:/m.test(genCfg) &&
      !/allow-lan: true/.test(genCfg),
    `len=${genCfg.length}`
  );

  /* ---- 5GB 缓存池：统计 / 直出 / Range / 清空 ---- */
  const cs1 = await api('/api/cache/audio/stats');
  check(
    '缓存池：索引统计（fileCount/usedBytes/limitBytes=5GB/overflow）',
    cs1.status === 200 && cs1.body.fileCount === 1 && cs1.body.usedBytes === wavBytes.length && cs1.body.limitBytes === 5 * 1024 ** 3 && cs1.body.overflow === false,
    JSON.stringify(cs1.body)
  );
  const streamCached = await api('/api/stream/1');
  check(
    '缓存命中：/api/stream 直接指向本站音频（cached + fromDisk）',
    streamCached.status === 200 && streamCached.body.cached === true && streamCached.body.fromDisk === true && streamCached.body.url === '/api/audio/1',
    JSON.stringify(streamCached.body)
  );
  const rangeRes = await fetch(base + '/api/audio/1', { headers: { range: 'bytes=0-99' } });
  const rangeBody = await rangeRes.arrayBuffer();
  check(
    '缓存 Range：206 + Content-Range + 100 字节',
    rangeRes.status === 206 && /^bytes 0-99\//.test(rangeRes.headers.get('content-range') || '') && rangeBody.byteLength === 100,
    `status=${rangeRes.status} cr=${rangeRes.headers.get('content-range')} n=${rangeBody.byteLength}`
  );

  /* ---- 音频池规则版本闸门（回归：STYX HELIX 被八音盒版粘在 5GB 池里，换规则也换不掉） ---- */
  const blobMod = await import('./audio-cache.ts');
  const { existsSync: existsSyncMod } = await import('node:fs');
  const staleFile = join(TMP_AUDIO_CACHE, '99-selftest.wav');
  writeFileSync(staleFile, wavBytes);
  const { serverDb: sdbBlob } = await import('./server.ts');
  sdbBlob
    .prepare(
      `INSERT INTO audio_blobs (ti, file, size, source, quality, mime, url, resolver_version, cached_at)
       VALUES (99, '99-selftest.wav', ?, 'netease', '标准', 'audio/wav', 'http://m10.music.126.net/styx-instrumental.mp3', 0, datetime('now','localtime'))`
    )
    .run(wavBytes.length);
  const staleBlob = blobMod.cachedBlob(sdbBlob, 99);
  blobMod.invalidateBlob(sdbBlob, 99);
  const goneBlob = blobMod.cachedBlob(sdbBlob, 99);
  check(
    'v3 音频池版本闸门：resolver_version 落后的音频体被识别为脏缓存，索引 + 磁盘文件一起作废',
    staleBlob?.resolverVersion === 0 && goneBlob === null && !existsSyncMod(staleFile),
    JSON.stringify({ v: staleBlob?.resolverVersion, gone: goneBlob, file: existsSyncMod(staleFile) })
  );

  /* ---- 统一登录状态 / 代理状态与配置 ---- */
  const authStat = await api('/api/auth/status');
  check(
    'GET /api/auth/status：网易云 + B 站双平台字段齐备',
    authStat.status === 200 &&
      typeof authStat.body.netease?.loggedIn === 'boolean' &&
      typeof authStat.body.bilibili?.loggedIn === 'boolean' &&
      'avatar' in authStat.body.netease,
    JSON.stringify(authStat.body)
  );
  check(
    'GET /api/auth/status：B 站也带头像字段（「我的」页可以沿用 B 站头像）',
    authStat.status === 200 && typeof authStat.body.bilibili?.avatar === 'string',
    JSON.stringify(authStat.body.bilibili)
  );

  /* ---- 网易云「我的歌单」与收藏夹校对接口（未登录/错参数走本地分支，不联网） ---- */
  const nePl = await api('/api/auth/netease/playlists');
  check(
    'GET /api/auth/netease/playlists：未登录回 loggedIn=false + 空列表（不报错、不联网）',
    nePl.status === 200 && nePl.body.code === 0 && nePl.body.data?.loggedIn === false && Array.isArray(nePl.body.data?.playlists) && nePl.body.data.playlists.length === 0,
    JSON.stringify(nePl.body)
  );
  const neImportBad = await api('/api/import/netease-playlist', { method: 'POST', body: JSON.stringify({ id: 'abc' }) });
  check('POST /api/import/netease-playlist：非数字 id 直接 400', neImportBad.status === 400, `${neImportBad.status} ${JSON.stringify(neImportBad.body)}`);
  const favPreviewVideo = await api('/api/import/bili-favorites/preview', {
    method: 'POST',
    body: JSON.stringify({ url: 'https://www.bilibili.com/video/BV1xx411c7mD' }),
  });
  check(
    'POST /api/import/bili-favorites/preview：贴成视频链接时 400 并给出可执行提示',
    favPreviewVideo.status === 400 && /收藏夹/.test(String(favPreviewVideo.body.error || '')),
    `${favPreviewVideo.status} ${JSON.stringify(favPreviewVideo.body)}`
  );
  const favPreviewEmpty = await api('/api/import/bili-favorites/preview', { method: 'POST', body: JSON.stringify({ url: '' }) });
  check('POST /api/import/bili-favorites/preview：空输入 400（不联网）', favPreviewEmpty.status === 400, `${favPreviewEmpty.status}`);
  const bsFolders = await api('/api/bs/fav/folders');
  check(
    'GET /api/bs/fav/folders：未登录回 loggedIn=false + 空列表 + 说明（不联网、不报错）',
    bsFolders.status === 200 &&
      bsFolders.body.code === 0 &&
      bsFolders.body.loggedIn === false &&
      Array.isArray(bsFolders.body.folders) &&
      bsFolders.body.folders.length === 0 &&
      /登录/.test(String(bsFolders.body.note || '')),
    JSON.stringify(bsFolders.body)
  );
  const pStat = await api('/api/proxy/status');
  check(
    'GET /api/proxy/status：未配置订阅时 mode=off/missing-binary 且字段齐备',
    pStat.status === 200 &&
      ['off', 'missing-binary', 'error', 'system'].includes(pStat.body.mode) &&
      typeof pStat.body.directOk === 'boolean' &&
      typeof pStat.body.proxyOk === 'boolean' &&
      typeof pStat.body.running === 'boolean',
    JSON.stringify({ mode: pStat.body.mode, running: pStat.body.running, endpoint: pStat.body.endpoint })
  );
  const pCfg = await api('/api/proxy/config');
  check('GET /api/proxy/config：默认无订阅 + 兜底关闭', pCfg.status === 200 && pCfg.body.subscriptionUrl === '' && pCfg.body.systemFallback === false, JSON.stringify(pCfg.body));
  const pPut = await api('/api/proxy/config', { method: 'PUT', body: JSON.stringify({ subscriptionUrl: '', systemFallback: false }) });
  check('PUT /api/proxy/config：保存成功并回读状态', pPut.status === 200 && pPut.body.ok === true && typeof pPut.body.status?.mode === 'string', JSON.stringify(pPut.body.applied));

  /* ---- 事件通道：SSE 头 + 环形缓冲 ---- */
  let sseOk = false;
  let sseType = '';
  try {
    const ctl = new AbortController();
    const sse = await fetch(base + '/api/events', { signal: ctl.signal });
    sseType = sse.headers.get('content-type') || '';
    const reader = sse.body?.getReader();
    const first = await reader?.read();
    sseOk = !!first && !!first.value && first.value.length > 0;
    ctl.abort();
  } catch {
    sseOk = false;
  }
  check('GET /api/events：text/event-stream + 首帧', /text\/event-stream/.test(sseType) && sseOk, `type=${sseType}`);
  const ev0 = await api('/api/events/recent');
  check('GET /api/events/recent：事件环形缓冲可用', ev0.status === 200 && Array.isArray(ev0.body.events), `n=${ev0.body.events?.length}`);

  /* ---- 5GB 上限：超限时拒绝写入并推 cache.overflow（不删旧缓存） ---- */
  const cacheMod = await import('./audio-cache.ts');
  const { serverDb } = await import('./server.ts');
  const refused = cacheMod.beginCapture(serverDb, {
    ti: 424242,
    source: 'ytmusic',
    quality: 'AAC 128K',
    mime: 'audio/mp4',
    url: 'https://rr1.googlevideo.com/videoplayback?x=1',
    expectedBytes: 6 * 1024 ** 3,
  });
  const evOverflow = await api('/api/events/recent');
  check(
    '缓存超限：新缓存写入被拒（返回 null）并推 cache.overflow 常驻告警',
    refused === null && evOverflow.body.events.some((e: any) => e.type === 'cache.overflow'),
    `refused=${refused} events=${evOverflow.body.events.map((e: any) => e.type).join(',')}`
  );

  /* ---- 清空缓存 + 事件复位 ---- */  const delCache = await api('/api/cache/audio', { method: 'DELETE' });
  check(
    'DELETE /api/cache/audio：文件与索引清零、overflow 复位',
    delCache.status === 200 && delCache.body.stats.fileCount === 0 && delCache.body.stats.usedBytes === 0 && delCache.body.stats.overflow === false,
    JSON.stringify({ removed: delCache.body.removed, freed: delCache.body.freedBytes, stats: delCache.body.stats })
  );
  const ev1 = await api('/api/events/recent');
  check(
    '清空缓存后推送 cache.cleared 事件（双端告警靠它复位）',
    ev1.body.events.some((e: any) => e.type === 'cache.cleared'),
    ev1.body.events.map((e: any) => e.type).join(',')
  );

  /* ---- 增量补丁（echosoda_b）：清洗 / P0 本地优先 / P1 直链锁定 / 校准红线 / 元数据分家 / 封面 4 级链 ---- */
  const { serverDb: sdb } = await import('./server.ts');
  const cleanMod = await import('./clean.ts');
  const localMod = await import('./localmatch.ts');
  const lockMod = await import('./locks.ts');
  const coversMod = await import('./covers.ts');
  const metaMod = await import('./metacache.ts');
  const favMod = await import('./favimport.ts');

  const cm = cleanMod.cleanMetaOf('千千阙歌【Hi-Res 无损】', '陈慧娴 / 梅艳芳');
  check(
    'cleanMeta：剥掉【Hi-Res 无损】噪音并只取主艺人，displayTitle 原样保留',
    cm.cleanTitle === '千千阙歌' && cm.cleanArtist === '陈慧娴' && cm.displayTitle.includes('Hi-Res'),
    JSON.stringify(cm)
  );

  /* ---- B 站收藏夹：链接种类识别 + 投稿标题清洗（纯函数，不联网） ---- */
  const biliMetaMod = await import('./bilimeta.ts');
  const bc = biliMetaMod.cleanBiliTrack("| 《Sunset Glow 》- BIGBANG - 視听'", '歌威赛_grey');
  check(
    'B 站标题清洗：`| 《曲名》- 艺人 - 视听` → 曲名/艺人都干净（原串留 raw）',
    bc.title === 'Sunset Glow' && bc.artist === 'BIGBANG' && bc.raw.includes('視听') && bc.titleChanged,
    JSON.stringify(bc)
  );
  const bc2 = biliMetaMod.cleanBiliTrack('在百万豪装录音棚大声听孙燕姿《天黑黑》', 'JLRS-LeoFM');
  check(
    'B 站标题清洗：前缀安利文案里抠出歌手，搬运号不当艺人',
    bc2.title === '天黑黑' && bc2.artist === '孙燕姿',
    JSON.stringify(bc2)
  );
  const bc3 = biliMetaMod.cleanBiliTrack('百万级装备 Wolves - Selena Gomez,', 'JLRS日落fm');
  check('B 站标题清洗：`百万级装备` 前缀与结尾逗号都剪掉', bc3.title === 'Wolves' && bc3.artist === 'Selena Gomez', JSON.stringify(bc3));
  const bc4 = biliMetaMod.cleanBiliTrack('千千阙歌【Hi-Res 无损】', '陈慧娴');
  check('B 站标题清洗：括号里的 Hi-Res 噪音不残留半个括号', bc4.title === '千千阙歌' && bc4.artist === '陈慧娴', JSON.stringify(bc4));
  const bc5 = biliMetaMod.cleanBiliTrack('CRAZY — LE SSERAFIM', '浩瀚星空FM');
  check('B 站标题清洗：破折号分隔且 UP 主是电台号', bc5.title === 'CRAZY' && bc5.artist === 'LE SSERAFIM', JSON.stringify(bc5));
  const bc6 = biliMetaMod.cleanBiliTrack(
    '《少女乐队的呐喊》官方MV「傷つき傷つけ痛くて辛い」中文字幕（互相伤害 痛苦交加）',
    '少女乐队的呐喊官方'
  );
  check(
    'B 站标题清洗：尾巴「中文字幕」不当艺人（以前削完字幕剩「中文」）；日文歌名不被繁转简（傷 不变 伤）',
    bc6.title === '傷つき傷つけ痛くて辛い' && bc6.artist === '少女乐队的呐喊' && bc6.artistFrom === 'uploader',
    JSON.stringify(bc6)
  );

  const lkFav = favMod.parseFavLink('https://space.bilibili.com/1234567/favlist?fid=987654&ftype=create');  const lkSpace = favMod.parseFavLink('https://space.bilibili.com/1234567/favlist');
  const lkVideo = favMod.parseFavLink('https://www.bilibili.com/video/BV1xx411c7mD');
  const lkId = favMod.parseFavLink('987654');
  check(
    '收藏夹链接识别：带 fid 的链接 / 只有主页的收藏夹列表页 / 视频链接 / 纯数字 id 各自区分',
    lkFav.kind === 'favlist' &&
      lkFav.mediaId === '987654' &&
      lkSpace.kind === 'space' &&
      lkSpace.mid === '1234567' &&
      lkSpace.mediaId === '' &&
      lkVideo.kind === 'video' &&
      lkId.kind === 'favlist' &&
      lkId.mediaId === '987654',
    JSON.stringify({ lkFav, lkSpace, lkVideo, lkId })
  );

  /* ---- 收藏夹音乐相关度排序（纯函数：名称 + 抽样内容） ---- */
  const favFoldersMod = await import('./favfolders.ts');
  const musicSamples = Array.from({ length: 10 }, (_, i) => ({
    title: i % 2 ? `| 《曲目${i}》- 某歌手 - 视听'` : `Song ${i} - Artist ${i}`,
    duration: 210,
  }));
  const nonMusicSamples = Array.from({ length: 10 }, (_, i) => ({
    title: `第${i}讲 会计分录与凭证`,
    duration: 2400,
  }));
  const scName = favFoldersMod.scoreFolder({ title: '音乐', count: 166 });
  const scHidden = favFoldersMod.scoreFolder({ title: '我的宝藏', count: 40, samples: musicSamples });
  const scAccounting = favFoldersMod.scoreFolder({ title: '初级会计', count: 3, samples: nonMusicSamples });
  check(
    '收藏夹排序：名称直接叫「音乐」的给高分并推荐',
    scName.score >= 60 && scName.recommend === true,
    JSON.stringify(scName)
  );
  check(
    '收藏夹排序：名字看不出是音乐（我的宝藏）也能靠抽样内容判成音乐（≥0.6 比例 + 推荐）',
    scHidden.musicRatio >= 0.6 && scHidden.recommend === true && scHidden.score >= 45,
    JSON.stringify(scHidden)
  );
  check(
    '收藏夹排序：教程类抽样不像歌 → 不推荐、分数压下去',
    scAccounting.recommend === false && scAccounting.score < 40 && /不是歌曲/.test(scAccounting.reasons.join('')),
    JSON.stringify(scAccounting)
  );

  const nextTi = (): number => Number((sdb.prepare(`SELECT COALESCE(MAX(ti), -1) + 1 AS n FROM tracks`).get() as { n: number }).n);
  const insertTrack = (
    ti: number,
    title: string,
    artist: string,
    extra: { cover?: string; localPath?: string | null } = {}
  ): void => {
    const m = cleanMod.cleanMetaOf(title, artist);
    sdb
      .prepare(
        `INSERT INTO tracks (ti, id, title, artist, album, duration, cover, hue, tags_json, hist_only, stream_url, local_path, clean_title, clean_artist)
         VALUES (?, '', ?, ?, '', 1, ?, 100, '[]', 0, NULL, ?, ?, ?)`
      )
      .run(ti, title, artist, extra.cover || '', extra.localPath ?? null, m.cleanTitle, m.cleanArtist);
  };

  // P0：本地索引里放一首「自检音轨」，曲目名故意带噪音标签，仍应双命中
  const localWav = join(TMP_MUSIC, '自检音轨.wav');
  const lwSize = statSyncSize(localWav);
  sdb
    .prepare(
      `INSERT INTO local_index (path, title, artist, album, duration, size, mtime_ms, norm_title, norm_artist)
       VALUES (?, '自检音轨', '未知艺人', '', 1, ?, 0, ?, ?)
       ON CONFLICT(path) DO UPDATE SET norm_title = excluded.norm_title, norm_artist = excluded.norm_artist`
    )
    .run(localWav, lwSize, localMod.normLocalTitle('自检音轨'), localMod.normLocalArtist('未知艺人'));

  const tiLocal = nextTi();
  insertTrack(tiLocal, '自检音轨【高音质】', '未知艺人');
  const stLocal = await api(`/api/stream/${tiLocal}`);
  check(
    'P0：标题带噪音也按 cleanMeta 双命中本地文件（via=local-index、0 网络）',
    stLocal.status === 200 && stLocal.body.via === 'local-index' && stLocal.body.cached === true && stLocal.body.source === 'local',
    JSON.stringify({ via: stLocal.body.via, source: stLocal.body.source, hit: stLocal.body.localHit?.path })
  );
  const audioLocal = await fetch(base + `/api/audio/${tiLocal}`, { headers: { range: 'bytes=0-99' } });
  const audioLocalBytes = await audioLocal.arrayBuffer();
  check(
    'P0：/api/audio 直出本地文件（206 + 100 字节）',
    audioLocal.status === 206 && audioLocalBytes.byteLength === 100,
    `status=${audioLocal.status} bytes=${audioLocalBytes.byteLength}`
  );
  const wrongArtist = await api(`/api/local/match?t=${encodeURIComponent('自检音轨')}&a=${encodeURIComponent('别的歌手')}`);
  check(
    'P0 防误撞：只有歌名对上、艺人不对 → 不命中（严禁只按歌名匹配）',
    wrongArtist.status === 200 && wrongArtist.body.hit === null,
    JSON.stringify(wrongArtist.body.hit)
  );

  // P1：锁定后 P0 仍然优先（判定顺位：本地 > 锁定 > 方案 B）
  await api(`/api/tracks/${tiLocal}/lock`, { method: 'POST', body: JSON.stringify({ bvid: 'BV1xx411c7mD' }) });
  const stLocalLocked = await api(`/api/stream/${tiLocal}`);
  check(
    '顺位：本地命中 > 直链锁定（锁定后播放仍走本地文件）',
    stLocalLocked.body.via === 'local-index' && stLocalLocked.body.locked === true,
    JSON.stringify({ via: stLocalLocked.body.via, locked: stLocalLocked.body.locked })
  );
  const lockGet = await api(`/api/tracks/${tiLocal}/lock`);
  check('P1：锁定态可读回（bvid 持久化在 source_lock）', lockGet.body.locked === true && lockGet.body.source?.bvid === 'BV1xx411c7mD', JSON.stringify(lockGet.body.source));
  const lockClear = await api(`/api/tracks/${tiLocal}/lock`, { method: 'POST', body: JSON.stringify({ clear: true }) });
  check('P1：用户主动换源 → 解锁', lockClear.body.locked === false && lockClear.body.cleared === true, JSON.stringify(lockClear.body));

  // 校准红线：只改 artist/album/cover/clean_*，不许碰 local_path 与锁定
  const tiCal = nextTi();
  insertTrack(tiCal, '自检音轨', '未知艺人', { localPath: localWav });
  lockMod.setLock(sdb, { ti: tiCal, bvid: 'BV1xx411c7mD' });
  const plCal = Number(
    (sdb.prepare(`INSERT INTO playlists (title, source, description, tags_json, plays, owner, sort_index) VALUES ('校准自检', 'folder', '', '[]', 0, 'selftest', 999)`).run()
      .lastInsertRowid as number) || 0
  );
  sdb.prepare(`INSERT INTO playlist_tracks (playlist_id, position, ti) VALUES (?, 0, ?)`).run(plCal, tiCal);
  const calMod = await import('./calibrate.ts');
  const prog = await calMod.calibratePlaylist(sdb, plCal, {
    force: true,
    throttleMs: 0,
    searchFn: async () => [
      { source: 'netease' as const, id: '1', title: '自检音轨', artist: '真歌手', album: '真专辑', duration: 1, cover: 'https://p1.music.126.net/selftest.jpg' },
    ],
  });
  const afterCal = sdb.prepare(`SELECT artist, album, cover, local_path, clean_artist FROM tracks WHERE ti = ?`).get(tiCal) as {
    artist: string;
    album: string;
    cover: string;
    local_path: string | null;
    clean_artist: string;
  };
  const lockAfterCal = lockMod.readLockRow(sdb, tiCal);
  check(
    '校准：艺人/专辑被换成标准元数据（封面只在原本没有时才补，走在线 1:1）',
    prog.updated >= 1 && afterCal.artist === '真歌手' && afterCal.album === '真专辑',
    JSON.stringify({ updated: prog.updated, artist: afterCal.artist, album: afterCal.album, cover: afterCal.cover })
  );
  check(
    '校准红线：local_path 与 bvid 锁定一个字都没被改（锁仍在）',
    afterCal.local_path === localWav && lockAfterCal?.bvid === 'BV1xx411c7mD' && lockAfterCal?.locked === true,
    JSON.stringify({ local_path: afterCal.local_path, lock: lockAfterCal })
  );
  check('校准：cleanMeta 跟着更新（clean_artist = 真歌手）', afterCal.clean_artist === '真歌手', afterCal.clean_artist);

  /* ---- 校准：B 站投稿「歌手 - 歌名」写反时，按反向比对把曲名/艺人一起纠正 ---- */
  const tiSwap = nextTi();
  sdb
    .prepare(
      `INSERT INTO tracks (ti, id, title, artist, album, duration, cover, hue, tags_json, hist_only, stream_url, local_path, clean_title, clean_artist, raw_title)
       VALUES (?, 'bili_BV1xx411c7mE', 'LE SSERAFIM', 'CRAZY', '', 178, 'https://p1.music.126.net/swap-selftest.jpg', 100, '[]', 0, NULL, NULL, 'LE SSERAFIM', 'CRAZY', 'LE SSERAFIM - CRAZY (高清修复)')`
    )
    .run(tiSwap);
  const plSwap = Number(
    (sdb
      .prepare(`INSERT INTO playlists (title, source, description, tags_json, plays, owner, sort_index) VALUES ('洗反自检', 'bilibili_fav', '', '[]', 0, 'selftest', 999)`)
      .run().lastInsertRowid as number) || 0
  );
  sdb.prepare(`INSERT INTO playlist_tracks (playlist_id, position, ti) VALUES (?, 0, ?)`).run(plSwap, tiSwap);
  const swapProg = await calMod.calibratePlaylist(sdb, plSwap, {
    force: true,
    throttleMs: 0,
    // 正向查询（按洗出来的顺序 LE SSERAFIM CRAZY）只给一条不相干结果；反向查询才命中真曲目
    searchFn: async (q: string) =>
      q.trim().startsWith('CRAZY')
        ? [
            {
              source: 'netease' as const,
              id: '9',
              title: 'CRAZY',
              artist: 'LE SSERAFIM',
              album: 'CRAZY',
              duration: 178,
              cover: 'https://p1.music.126.net/swap.jpg',
            },
          ]
        : [
            {
              source: 'netease' as const,
              id: '8',
              title: '月亮代表我的心',
              artist: '邓丽君',
              album: '',
              duration: 200,
              cover: '',
            },
          ],
  });
  const afterSwap = sdb.prepare(`SELECT title, artist, album, raw_title, clean_title, clean_artist FROM tracks WHERE ti = ?`).get(tiSwap) as {
    title: string;
    artist: string;
    album: string;
    raw_title: string;
    clean_title: string;
    clean_artist: string;
  };
  check(
    '校准反向比对：投稿「歌手 - 歌名」写反时，曲名/艺人都纠正（原投稿标题仍在 raw_title）',
    swapProg.updated >= 1 &&
      afterSwap.title === 'CRAZY' &&
      afterSwap.artist === 'LE SSERAFIM' &&
      afterSwap.clean_title === 'CRAZY' &&
      afterSwap.clean_artist === 'LE SSERAFIM' &&
      afterSwap.raw_title.includes('LE SSERAFIM - CRAZY'),
    JSON.stringify({ prog: swapProg.updated, afterSwap })
  );

  /* ---- 外部歌单导入：曲目用自己的专辑封面（不再整单共用歌单封面）＋ 再次导入会修旧封面 ---- */
  const shareMod = await import('./shareimport.ts');
  const mkSong = (title: string, artist: string, cover: string) => ({
    title,
    artist,
    album: `${title} 专辑`,
    duration: 200,
    cover,
  });
  const plFake = {
    provider: 'netease' as const,
    id: 'selftest-pl-1',
    name: '封面自检歌单',
    cover: 'https://p1.music.126.net/selftest-playlist-cover.jpg',
    songs: [
      mkSong('封面歌 A', '歌手甲', 'https://p1.music.126.net/selftest-song-a.jpg'),
      mkSong('封面歌 B', '歌手乙', 'https://p1.music.126.net/selftest-song-b.jpg'),
    ],
    total: 2,
  };
  const impCover1 = shareMod.importShared(sdb, plFake);
  const coverA = (sdb.prepare(`SELECT cover FROM tracks WHERE title = '封面歌 A'`).get() as { cover: string }).cover;
  const coverB = (sdb.prepare(`SELECT cover FROM tracks WHERE title = '封面歌 B'`).get() as { cover: string }).cover;
  check(
    '外部歌单导入：每首用自己的专辑封面（两张不同歌单不再共用一张封面）',
    coverA === plFake.songs[0].cover && coverB === plFake.songs[1].cover && coverA !== coverB,
    JSON.stringify({ added: impCover1.added, coverA, coverB })
  );

  // 模拟老数据：曲目封面被批量写成歌单封面 → 再次导入应当修成各自的专辑封面
  sdb.prepare(`UPDATE tracks SET cover = ? WHERE title IN ('封面歌 A', '封面歌 B')`).run(plFake.cover);
  const impCover2 = shareMod.importShared(sdb, plFake);
  const fixed = sdb
    .prepare(`SELECT title AS clean_title, cover FROM tracks WHERE title IN ('封面歌 A', '封面歌 B') ORDER BY title`)
    .all() as Array<{ clean_title: string; cover: string }>;
  check(
    '再次导入 = 更新：老数据里「整单共用歌单封面」的曲目被修回各自的专辑封面',
    impCover2.merged === true && impCover2.coversFixed === 2 && fixed[0].cover === plFake.songs[0].cover && fixed[1].cover === plFake.songs[1].cover,
    JSON.stringify({ merged: impCover2.merged, coversFixed: impCover2.coversFixed, fixed })
  );

  const origins = await api('/api/import/origins');
  const originRow = (origins.body.items || []).find((x: any) => x.extId === 'netease:selftest-pl-1');
  check(
    'GET /api/import/origins：回得上游身份（登录窗据此标「已导入」并改成「更新」）',
    origins.status === 200 && !!originRow && originRow.source === 'netease' && originRow.tracks === 2,
    JSON.stringify(originRow)
  );

  /* ---- B 站导入行必走校对：UP 主当艺人 → 只按曲名也能命中；封面从视频缩略图换成专辑图 ---- */
  const tiBiliCal = nextTi();
  sdb
    .prepare(
      `INSERT INTO tracks (ti, id, title, artist, album, duration, cover, hue, tags_json, hist_only, stream_url, local_path, clean_title, clean_artist, raw_title, artist_src)
       VALUES (?, 'bili_BV1xx411c7mF', 'GiiiRIP', '歌威赛_grey', '', 165, 'https://i0.hdslb.com/bfs/archive/selftest-thumb.jpg', 100, '[]', 0, NULL, NULL, 'GiiiRIP', '歌威赛_grey', '【Hi-Res】| 《GiiiRIP》- BIGBANG - 视听', 'uploader')`
    )
    .run(tiBiliCal);
  const plBiliCal = Number(
    (sdb
      .prepare(`INSERT INTO playlists (title, source, description, tags_json, plays, owner, sort_index) VALUES ('B站校对自检', 'bilibili_fav', '', '[]', 0, 'selftest', 999)`)
      .run().lastInsertRowid as number) || 0
  );
  sdb.prepare(`INSERT INTO playlist_tracks (playlist_id, position, ti) VALUES (?, 0, ?)`).run(plBiliCal, tiBiliCal);
  const realHit = {
    source: 'netease' as const,
    id: '77',
    title: 'GiiiRIP',
    artist: 'BIGBANG',
    album: 'GiiiRIP',
    duration: 165,
    cover: '',
  };
  /** 记下所有查询词：用来证明「艺人不可信时不会把 UP 主名塞进搜索词」 */
  const biliQueries: string[] = [];
  const biliProg = await calMod.calibratePlaylist(sdb, plBiliCal, {
    force: true,
    throttleMs: 0,
    // 带 UP 主名的查询都搜不到；只有「纯曲名」那一轮能命中
    searchFn: async (q: string) => {
      biliQueries.push(q.trim());
      return q.trim() === 'GiiiRIP' ? [realHit] : [];
    },
    coverFn: async () => 'https://p1.music.126.net/selftest-bili-album.jpg',
  });
  const afterBiliCal = sdb
    .prepare(`SELECT title, artist, album, cover, tags_json, artist_src FROM tracks WHERE ti = ?`)
    .get(tiBiliCal) as {
    title: string;
    artist: string;
    album: string;
    cover: string;
    tags_json: string;
    artist_src: string;
  };
  check(
    'B 站导入行校对：UP 主不是歌手也能靠「纯曲名」命中，艺人/专辑/封面一起补齐（封面不再用视频缩略图）',
    biliProg.updated >= 1 &&
      biliProg.coversFixed >= 1 &&
      afterBiliCal.artist === 'BIGBANG' &&
      afterBiliCal.album === 'GiiiRIP' &&
      afterBiliCal.cover === 'https://p1.music.126.net/selftest-bili-album.jpg',
    JSON.stringify({ prog: { updated: biliProg.updated, coversFixed: biliProg.coversFixed }, afterBiliCal })
  );
  check(
    '校对：艺人不可信（artist_src=uploader）时不把 UP 主名塞进搜索词，且结果里报 suspect',
    biliProg.suspect === 1 &&
      biliQueries.length > 0 &&
      !biliQueries.some((q) => q.includes('歌威赛')) &&
      biliQueries[0] === 'GiiiRIP',
    `suspect=${biliProg.suspect} queries=${JSON.stringify(biliQueries)}`
  );
  check(
    '校对：艺人被平台校正后 artist_src 升级为 platform（界面据此不再标「待确认」）',
    afterBiliCal.artist_src === 'platform',
    `artist_src=${afterBiliCal.artist_src}`
  );

  /* ---- 校对账本（track_calibration）：内容身份 + 口径版本决定「跳过 / 重跑」 ---- */
  const ledgerMod = await import('./calibration-ledger.ts');
  const ledgerRow = sdb
    .prepare(`SELECT key_kind, id_key, status, engine, tier, hit_artist FROM track_calibration WHERE ti = ?`)
    .all(tiBiliCal) as Array<{ key_kind: string; id_key: string; status: string; engine: number; tier: string; hit_artist: string }>;
  check(
    '账本：核对完落一条命中记录——键是 bvid（不是 ti），带 tier 与命中的平台艺人',
    ledgerRow.length === 1 &&
      ledgerRow[0].key_kind === 'bvid' &&
      ledgerRow[0].id_key === 'BV1xx411c7mF' &&
      ledgerRow[0].status === 'matched' &&
      ledgerRow[0].engine === ledgerMod.CAL_ENGINE &&
      ledgerRow[0].tier === 'title-only' &&
      ledgerRow[0].hit_artist === 'BIGBANG',
    JSON.stringify(ledgerRow)
  );
  check(
    '账本：不再把 "calibrated" 写进 tags_json（标签维度不再被校对标记污染）',
    !afterBiliCal.tags_json.includes('calibrated'),
    afterBiliCal.tags_json
  );

  // 同口径第二次校准（不带 force）：账本说「已按当前口径命中」→ 一条都不联网
  const secondQueries: string[] = [];
  const biliProg2 = await calMod.calibratePlaylist(sdb, plBiliCal, {
    throttleMs: 0,
    searchFn: async (q: string) => {
      secondQueries.push(q);
      return [realHit];
    },
  });
  check(
    '账本：同口径第二次校准直接跳过，0 次联网（「校对过的自动跳过」就是这条）',
    biliProg2.checked === 0 &&
      biliProg2.skipped >= 1 &&
      (biliProg2.skippedFresh ?? 0) >= 1 &&
      secondQueries.length === 0,
    JSON.stringify({ checked: biliProg2.checked, skipped: biliProg2.skipped, fresh: biliProg2.skippedFresh, queries: secondQueries })
  );

  // 口径升版（把记录 engine 改旧）→ 不 force 也会重跑一次
  sdb.prepare(`UPDATE track_calibration SET engine = 0 WHERE ti = ?`).run(tiBiliCal);
  const thirdQueries: string[] = [];
  const biliProg3 = await calMod.calibratePlaylist(sdb, plBiliCal, {
    throttleMs: 0,
    searchFn: async (q: string) => {
      thirdQueries.push(q);
      return [realHit];
    },
  });
  check(
    '账本：判定口径升版后旧记录自动重跑一次（rerunStale）——不再需要人手动 force',
    (biliProg3.rerunStale ?? 0) >= 1 && biliProg3.checked >= 1 && thirdQueries.length > 0,
    JSON.stringify({ rerunStale: biliProg3.rerunStale, checked: biliProg3.checked, queries: thirdQueries })
  );

  // 未匹配 → unmatched + 退避；紧接着再跑不会重复撞平台（force 才越过）
  const tiMiss = nextTi();
  insertTrack(tiMiss, '搜不到的自检歌', '谁也不认识', {});
  const plMiss = Number(
    (sdb
      .prepare(`INSERT INTO playlists (title, source, description, tags_json, plays, owner, sort_index) VALUES ('未匹配自检', 'netease', '', '[]', 0, 'selftest', 999)`)
      .run().lastInsertRowid as number) || 0
  );
  sdb.prepare(`INSERT INTO playlist_tracks (playlist_id, position, ti) VALUES (?, 0, ?)`).run(plMiss, tiMiss);
  const missQ: string[] = [];
  const missSearch = async (q: string) => {
    missQ.push(q);
    return [];
  };
  const miss1 = await calMod.calibratePlaylist(sdb, plMiss, { throttleMs: 0, searchFn: missSearch });
  const missQAfterFirst = missQ.length;
  const missRow = sdb
    .prepare(`SELECT status, tries, next_try_at FROM track_calibration WHERE ti = ?`)
    .all(tiMiss) as Array<{ status: string; tries: number; next_try_at: string | null }>;
  const miss2 = await calMod.calibratePlaylist(sdb, plMiss, { throttleMs: 0, searchFn: missSearch });
  const missQAfterBackoff = missQ.length;
  const miss3 = await calMod.calibratePlaylist(sdb, plMiss, { throttleMs: 0, force: true, searchFn: missSearch });
  check(
    '账本：未匹配记 unmatched + next_try_at 退避，紧接着再跑不重复联网，force 才越过',
    miss1.unmatched === 1 &&
      missRow.length === 1 &&
      missRow[0].status === 'unmatched' &&
      missRow[0].tries === 1 &&
      !!missRow[0].next_try_at &&
      miss2.checked === 0 &&
      (miss2.skippedBackoff ?? 0) === 1 &&
      missQAfterBackoff === missQAfterFirst &&
      // force 越过退避：会重新联网、重新记一次未匹配（checked 只统计「有命中」的行，这里看 unmatched）
      miss3.unmatched === 1 &&
      missQ.length > missQAfterBackoff,
    JSON.stringify({
      unmatched1: miss1.unmatched,
      row: missRow,
      checked2: miss2.checked,
      backoff2: miss2.skippedBackoff,
      unmatched3: miss3.unmatched,
      queries: missQ.length,
      queriesBeforeForce: missQAfterBackoff,
    })
  );

  /* ---- 判决等级表（caljudge）：曲名完全一致也要过时长门槛 ---- */
  const judgeMod = await import('./caljudge.ts');
  const jFar = judgeMod.judgeHits(
    { title: 'Victory', artist: '未知艺人', duration: 200, artistOk: false },
    [{ source: 'qq' as const, id: '1', title: 'Victory', artist: 'Two Steps From Hell', album: 'Battlecry', duration: 320, cover: '' }]
  );
  check(
    '等级表：曲名完全一致但时长差 >3s 且艺人不可信 → 不采信（旧实现会白拿这条的专辑/封面）',
    jFar === null,
    JSON.stringify(jFar)
  );
  const jNear = judgeMod.judgeHits(
    { title: 'Victory', artist: '未知艺人', duration: 200, artistOk: false },
    [{ source: 'qq' as const, id: '1', title: 'Victory', artist: 'Two Steps From Hell', album: 'Battlecry', duration: 201, cover: '' }]
  );
  check(
    '等级表：曲名一致 + 时长吻合（≤3s）→ 采信为 title-only（只按曲名的合法路径）',
    jNear?.tier === 'title-only' && jNear?.durDiff === 1,
    JSON.stringify(jNear && { tier: jNear.tier, durDiff: jNear.durDiff })
  );
  const rivals = [
    { source: 'netease' as const, id: '1', title: 'Victory', artist: 'Two Steps From Hell', album: '', duration: 200, cover: '' },
    { source: 'netease' as const, id: '2', title: 'Victory', artist: '某翻唱团', album: '', duration: 201, cover: '' },
  ];
  const jr = judgeMod.judgeHits({ title: 'Victory', artist: '未知艺人', duration: 200, artistOk: false }, rivals);
  const picked = judgeMod.arbitrateWithRecognition(
    [jr!.hit, ...jr!.rivals],
    { title: 'Victory', artist: '某翻唱团' }
  );
  check(
    '等级表：同名同长不同艺人 → 判为并列候选（rivals），识曲结果能仲裁出对应那条',
    (jr?.rivals.length ?? 0) === 1 && jr?.hit.id === '1' && picked?.id === '2',
    JSON.stringify({ rivals: jr?.rivals.length, best: jr?.hit.id, picked: picked?.id })
  );

  /* ---- 用户手改保护：artist_src='user' 的行，校对只补专辑/封面，曲名/艺人一个字不改 ---- */
  const tiUser = nextTi();
  insertTrack(tiUser, '用户改过的曲名', '用户改过的艺人', {});
  sdb.prepare(`UPDATE tracks SET artist_src = 'user' WHERE ti = ?`).run(tiUser);
  const plUser = Number(
    (sdb
      .prepare(`INSERT INTO playlists (title, source, description, tags_json, plays, owner, sort_index) VALUES ('用户手改自检', 'netease', '', '[]', 0, 'selftest', 999)`)
      .run().lastInsertRowid as number) || 0
  );
  sdb.prepare(`INSERT INTO playlist_tracks (playlist_id, position, ti) VALUES (?, 0, ?)`).run(plUser, tiUser);
  const userProg = await calMod.calibratePlaylist(sdb, plUser, {
    throttleMs: 0,
    force: true,
    searchFn: async () => [
      {
        source: 'netease' as const,
        id: '5',
        title: '用户改过的曲名',
        artist: '平台艺人',
        album: '平台专辑',
        duration: 1,
        cover: 'https://p1.music.126.net/user-guard.jpg',
      },
    ],
  });
  const afterUserGuard = sdb
    .prepare(`SELECT title, artist, album, cover, artist_src FROM tracks WHERE ti = ?`)
    .get(tiUser) as { title: string; artist: string; album: string; cover: string; artist_src: string };
  check(
    '用户手改保护：artist_src=user 的行，校对只补专辑/封面，曲名与艺人一个字都不改（改完还能再校对）',
    userProg.updated >= 1 &&
      afterUserGuard.title === '用户改过的曲名' &&
      afterUserGuard.artist === '用户改过的艺人' &&
      afterUserGuard.album === '平台专辑' &&
      afterUserGuard.artist_src === 'user',
    JSON.stringify({ prog: userProg.updated, afterUserGuard })
  );

  // 封面 4 级链：ID3 内嵌 / 在线已有 / B 站原图 / 无 → 占位
  const mp3WithCover = join(TMP_MUSIC, '带封面自检.mp3');
  writeMp3WithApic(mp3WithCover);
  const emb = coversMod.embeddedCover(mp3WithCover);
  check(
    '封面链 ②：ID3v2.3 APIC 解析出内嵌 PNG（mime + 字节数）',
    !!emb && emb.mime === 'image/png' && emb.buf.length > 1024 && emb.buf.subarray(0, 4).toString('hex') === '89504e47',
    emb ? `${emb.mime} ${emb.buf.length}B` : 'null'
  );
  const tiId3 = nextTi();
  insertTrack(tiId3, '内嵌封面自检', '自检歌手', { localPath: mp3WithCover });
  const id3Info = await api(`/api/cover/${tiId3}/info?offline=1`);
  check('封面链 ②：本地文件没有在线条目时用 ID3 内嵌封面', id3Info.body.kind === 'id3', JSON.stringify({ kind: id3Info.body.kind, url: id3Info.body.url }));
  const id3Img = await fetch(base + `/api/cover/${tiId3}?offline=1`);
  const id3Buf = Buffer.from(await id3Img.arrayBuffer());
  check(
    '封面链 ②：/api/cover 真的吐出图片字节（image/png，PNG 头正确）',
    id3Img.status === 200 &&
      /image\/png/.test(id3Img.headers.get('content-type') || '') &&
      id3Buf.length > 1024 &&
      id3Buf.subarray(0, 4).toString('hex') === '89504e47',
    `status=${id3Img.status} type=${id3Img.headers.get('content-type')} bytes=${id3Buf.length}`
  );
  const tiOnline = nextTi();
  insertTrack(tiOnline, '在线封面自检', '某歌手', { cover: 'https://p1.music.126.net/online-selftest.jpg' });
  const onlineInfo = await api(`/api/cover/${tiOnline}/info?offline=1`);
  check('封面链 ①：库里已有的在线 1:1 封面直接用（不打网络）', onlineInfo.body.kind === 'online', JSON.stringify({ kind: onlineInfo.body.kind }));
  const tiBili = nextTi();
  insertTrack(tiBili, 'B站封面自检', '某UP', { cover: 'https://i0.hdslb.com/bfs/archive/selftest.jpg' });
  const biliInfo = await api(`/api/cover/${tiBili}/info?offline=1`);
  check('封面链 ③：只有 B 站图时退回 B 站原图（wide=true 交给前端 cover 裁切）', biliInfo.body.kind === 'bilibili' && biliInfo.body.wide === true, JSON.stringify({ kind: biliInfo.body.kind, wide: biliInfo.body.wide }));
  const tiNone = nextTi();
  insertTrack(tiNone, '无封面自检', '某歌手');
  const noneInfo = await api(`/api/cover/${tiNone}/info?offline=1`);
  const noneImg = await fetch(base + `/api/cover/${tiNone}?offline=1`);
  check('封面链 ④：什么都没有 → kind=none 且 404（前端画默认渐变）', noneInfo.body.kind === 'none' && noneImg.status === 404, `${noneInfo.body.kind}/${noneImg.status}`);

  // 元数据分家：清空音频缓存不能动 meta-cache（封面/歌词/偏移量）
  await api('/api/meta/offset', { method: 'PUT', body: JSON.stringify({ ti: tiId3, offset: 0.5 }) });
  metaMod.writeImgCache('selftest:keep', Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'image/png', 'selftest');
  metaMod.writeLyricCache('selftest:keep', '[00:00.00]自检歌词');
  const metaBefore = metaMod.metaCacheInventory();
  const delAgain = await api('/api/cache/audio', { method: 'DELETE' });
  const offAfter = await api(`/api/meta/offset?ti=${tiId3}`);
  const metaAfter = metaMod.metaCacheInventory();
  check(
    '边界 3：清空音频缓存后，封面缓存 / 歌词文本 / 单曲偏移量全部健在',
    delAgain.status === 200 &&
      offAfter.body.offset === 0.5 &&
      metaAfter.img >= metaBefore.img &&
      metaAfter.lyrics >= metaBefore.lyrics &&
      metaAfter.offsetCount >= metaBefore.offsetCount,
    JSON.stringify({ before: metaBefore, after: metaAfter, offset: offAfter.body.offset })
  );

  // 收藏夹链接解析（纯函数）
  check(
    'B 站收藏夹链接 → media_id（favlist / fid / 纯数字三种写法）',
    favMod.parseMediaId('https://space.bilibili.com/1234567/favlist?fid=987654&ftype=create') === '987654' &&
      favMod.parseMediaId('987654') === '987654' &&
      favMod.parseMediaId('https://www.bilibili.com/medialist/detail/ml123456') === '123456',
    [
      favMod.parseMediaId('https://space.bilibili.com/1234567/favlist?fid=987654&ftype=create'),
      favMod.parseMediaId('987654'),
      favMod.parseMediaId('https://www.bilibili.com/medialist/detail/ml123456'),
    ].join(',')
  );

  /* ---- 规格书 v2：纯伴奏判定 / 非原版硬剔除 / 歌手强校验 / 解析缓存版本 ---- */
  const instMod = await import('./instrumental.ts');
  const matchMod = await import('./match.ts');
  check(
    'v2 伴奏判定：Instrumental / Off Vocal / カラオケ 命中，普通标题不命中',
    instMod.detectInstrumental({ title: '夜に駆ける (Instrumental)' }) === true &&
      instMod.detectInstrumental({ title: '群青', subtitle: 'Off Vocal' }) === true &&
      instMod.detectInstrumental({ title: '残酷な天使のテーゼ カラオケ' }) === true &&
      instMod.detectInstrumental({ title: '夜に駆ける', alias: ['YOASOBI'] }) === false,
    ''
  );
  const baseCand = { title: '夜に駆ける', artist: 'YOASOBI', duration: 261 };
  const instCand = { title: '夜に駆ける (Instrumental)', artist: 'YOASOBI', duration: 261 };
  const liveCand = { title: '夜に駆ける (Live)', artist: 'YOASOBI', duration: 261 };
  const coverCand = { title: '夜に駆ける 翻唱', artist: '别人', duration: 261 };
  check(
    'v2 硬剔除：非伴奏目标下，伴奏 / Live / 翻唱候选一律 null（伴奏时长一致也顶不掉原唱）',
    matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, instCand) === null &&
      matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, liveCand) === null &&
      matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, coverCand) === null &&
      (matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, baseCand) ?? 0) >= 9,
    `inst=${matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, instCand)} live=${matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, liveCand)} cover=${matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, coverCand)}`
  );
  check(
    'v2 伴奏目标：isInstrumental=true 时放行并加权伴奏候选',
    (matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, instCand, { instrumental: true }) ?? 0) >= 9,
    String(matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, instCand, { instrumental: true }))
  );
  check(
    'v2 例外保护：原曲名本身带 Live 时不把 Live 当负面词',
    matchMod.scoreCandidate('Live Forever', 'Oasis', 285, { title: 'Live Forever', artist: 'Oasis', duration: 285 }) !== null,
    ''
  );
  check(
    'v2 歌手强校验：同名但歌手完全不符 → 不达可信分（拒收）',
    (matchMod.scoreCandidate('Light Infection', 'Prague', 240, { title: 'Light Infection', artist: 'Some Other Band', duration: 240 }) ?? 0) < 5,
    String(matchMod.scoreCandidate('Light Infection', 'Prague', 240, { title: 'Light Infection', artist: 'Some Other Band', duration: 240 }))
  );
  // 《STYX HELIX》现场事故回归：网易云原版全部 404（无免费版权）后，顺位下探到
  // 「STYX HELIX (Originally Performed by MYTH & ROID …) -オルゴール-」/ 艺人「オルゴール ミドリ」
  // 的八音盒版——时长 296s 与原曲 291s 只差 5s，标题洗括号后与原名完全相等，于是被当原唱播成纯伴奏。
  const orgelCand = {
    title: 'STYX HELIX (Originally Performed by MYTH & ROID 「Re:ゼロから始める異世界生活」より) -オルゴール-',
    artist: 'オルゴール ミドリ',
    duration: 296,
  };
  check(
    'v3 翻奏印记：オルゴール（八音盒）/ originally performed 的候选一律拒收',
    matchMod.scoreCandidate('STYX HELIX', 'MYTH & ROID', 291, orgelCand) === null,
    String(matchMod.scoreCandidate('STYX HELIX', 'MYTH & ROID', 291, orgelCand))
  );
  check(
    'v3 歌手核实缺口：候选写了纯片假名艺人名（归一后为空串）→ 按不符拒收，不当「没给歌手」放行',
    matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, { title: '夜に駆ける', artist: 'オルゴール ミドリ', duration: 261 }) === null,
    String(matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, { title: '夜に駆ける', artist: 'オルゴール ミドリ', duration: 261 }))
  );
  check(
    'v3 不误伤原版：真正的原唱候选仍然高分通过',
    (matchMod.scoreCandidate('STYX HELIX', 'MYTH & ROID', 291, { title: 'STYX HELIX', artist: 'MYTH & ROID', duration: 291 }) ?? 0) >= 11,
    String(matchMod.scoreCandidate('STYX HELIX', 'MYTH & ROID', 291, { title: 'STYX HELIX', artist: 'MYTH & ROID', duration: 291 }))
  );
  check(
    'v3 例外保护延续：目标曲名本身就叫「Piano Man」时不受 piano 负面词影响',
    matchMod.scoreCandidate('Piano Man', 'Billy Joel', 339, { title: 'Piano Man', artist: 'Billy Joel', duration: 339 }) !== null,
    String(matchMod.scoreCandidate('Piano Man', 'Billy Joel', 339, { title: 'Piano Man', artist: 'Billy Joel', duration: 339 }))
  );
  check(
    'v3 韩文器乐印记：오르골 / 노래방 / 반주 / 피아노 / 커버 一律拒收（韩语歌单同款事故）',
    matchMod.scoreCandidate('Ditto', 'NewJeans', 186, { title: 'Ditto (오르골)', artist: 'NewJeans', duration: 186 }) === null &&
      matchMod.scoreCandidate('Ditto', 'NewJeans', 186, { title: 'Ditto 노래방', artist: 'NewJeans', duration: 186 }) === null &&
      matchMod.scoreCandidate('Ditto', 'NewJeans', 186, { title: 'Ditto 반주', artist: 'NewJeans', duration: 186 }) === null &&
      matchMod.scoreCandidate('Ditto', 'NewJeans', 186, { title: 'Ditto 피아노', artist: 'NewJeans', duration: 186 }) === null &&
      matchMod.scoreCandidate('Ditto', 'NewJeans', 186, { title: 'Ditto 커버', artist: 'NewJeans', duration: 186 }) === null,
    ''
  );
  check(
    'v3 日文器乐/翻奏印记：ピアノ / 弾き語り / アレンジ 一律拒收',
    matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, { title: '夜に駆ける ピアノ', artist: 'YOASOBI', duration: 261 }) === null &&
      matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, { title: '夜に駆ける 弾き語り', artist: 'YOASOBI', duration: 261 }) === null &&
      matchMod.scoreCandidate('夜に駆ける', 'YOASOBI', 261, { title: '夜に駆ける アレンジ', artist: 'YOASOBI', duration: 261 }) === null,
    ''
  );
  check(
    'v3 平台别名参与剔除：曲名干净、别名写着「伴奏」的候选也拒收（extra 只进判定不进曲名）',
    matchMod.scoreCandidate('STYX HELIX', 'MYTH & ROID', 291, { title: 'STYX HELIX', artist: 'MYTH & ROID', duration: 291, extra: 'STYX HELIX (伴奏)' }) === null &&
      matchMod.scoreCandidate('STYX HELIX', 'MYTH & ROID', 291, { title: 'STYX HELIX', artist: 'MYTH & ROID', duration: 291, extra: 'TV动画 ED1' }) !== null,
    ''
  );
  check(
    'v3 国内源时长收紧：差 5s 不再拿满档时长分（同时仍可被选中，只是不再压过原唱）',
    (matchMod.scoreCandidate('STYX HELIX', 'MYTH & ROID', 291, { title: 'STYX HELIX', artist: 'MYTH & ROID', duration: 296 }, { tightDur: true }) ?? 0) === 10 &&
      (matchMod.scoreCandidate('STYX HELIX', 'MYTH & ROID', 291, { title: 'STYX HELIX', artist: 'MYTH & ROID', duration: 296 }) ?? 0) === 13,
    `tight=${matchMod.scoreCandidate('STYX HELIX', 'MYTH & ROID', 291, { title: 'STYX HELIX', artist: 'MYTH & ROID', duration: 296 }, { tightDur: true })} loose=${matchMod.scoreCandidate('STYX HELIX', 'MYTH & ROID', 291, { title: 'STYX HELIX', artist: 'MYTH & ROID', duration: 296 })}`
  );
  const planModTop = await import('./planb.ts');
  check(
    'v9 顺位表：网易云之后紧跟 QQ 音乐（网易云 404 就先换 QQ 搜一次）',
    planModTop.LADDER.en.indexOf('qq') === planModTop.LADDER.en.indexOf('netease') + 1 &&
      planModTop.LADDER.jk.indexOf('qq') === planModTop.LADDER.jk.indexOf('netease') + 1 &&
      planModTop.LADDER.zh.indexOf('qq') === planModTop.LADDER.zh.indexOf('netease') + 1 &&
      planModTop.RUNG_LABEL.qq === 'QQ音乐',
    JSON.stringify({ en: planModTop.LADDER.en, zh: planModTop.LADDER.zh })
  );
  const recogMod = await import('./recognize.ts');
  const recogState = await recogMod.recognizerState();
  check(
    'v9 听歌识曲：没配 ACRCloud / AcoustID 时优雅降级（ready=false 且给出配置提示，不抛错）',
    recogState.ready === (recogState.acrcloud || recogState.acoustid) &&
      typeof recogState.ffmpeg === 'boolean' &&
      /识曲/.test(recogState.hint) &&
      (await recogMod.recognizeFile('')) === null,
    JSON.stringify(recogState)
  );
  check(
    'v9 听歌识曲：没有本地音频的曲目返回 null（不会去联网瞎猜）',
    recogMod.audioFileForTrack(serverDb, 999999) === null,
    ''
  );
  check(
    'v3 纯音乐权威判定：pureMusic=true 才算器乐；uncollected / 查不到一律放行',
    planModTop.pureMusicOf({ code: 200, pureMusic: true }) === true &&
      planModTop.pureMusicOf({ code: 200, uncollected: true, lrc: { lyric: '' } }) === false &&
      planModTop.pureMusicOf({ code: 200, lrc: { lyric: '[00:00.00]la la' } }) === false &&
      planModTop.pureMusicOf({ code: 404 }) === false &&
      planModTop.pureMusicOf(null) === false,
    ''
  );
  /* ---- 韩日歌单专项（v4）：归一口径 + 主艺人 + 版本语言 + 跨脚本 ---- */
  check(
    'v7 B 站查询词洗标点：`!` `?` `:` 会让搜索 0 结果，阶梯里必须已洗掉',
    matchMod.querySafe('WHERE IS MY HUSBAND!') === 'WHERE IS MY HUSBAND' &&
      matchMod.buildQueryLadder('WHERE IS MY HUSBAND!', 'RAYE')[0] === 'WHERE IS MY HUSBAND RAYE' &&
      matchMod.buildQueryLadder('TRUST ISSUES?!', 'X').every((q: string) => !/[!?]/.test(q)),
    JSON.stringify(matchMod.buildQueryLadder('WHERE IS MY HUSBAND!', 'RAYE'))
  );
  check(
    'v4 归一口径：假名 / 谚文曲名不再归一成空串（否则五档全部零候选）',
    matchMod.normForMatch('カタオモイ') === 'カタオモイ' &&
      matchMod.normForMatch('마지막처럼') === '마지막처럼' &&
      matchMod.normForMatch('ｶﾀｵﾓｲ') === 'カタオモイ' &&
      (matchMod.scoreCandidate('カタオモイ', 'Aimer', 208, { title: 'カタオモイ', artist: 'Aimer', duration: 208 }) ?? 0) >= 13,
    JSON.stringify([matchMod.normForMatch('カタオモイ'), matchMod.normForMatch('마지막처럼'), matchMod.normForMatch('ｶﾀｵﾓｲ')])
  );
  check(
    'v4 主艺人判定：翻唱者 + 原唱署名（莺 / aimer）不得顶替原唱',
    matchMod.scoreCandidate('カタオモイ', 'Aimer', 257, { title: 'カタオモイ(单相思)', artist: '莺 / aimer', duration: 214 }) === null &&
      matchMod.scoreCandidate('カタオモイ', 'Aimer', 257, { title: 'カタオモイ', artist: 'Aimer', duration: 208 }) !== null,
    ''
  );
  check(
    'v4 盗传 Bootleg：标题写原唱、艺人是盗传号 → 拒收',
    matchMod.scoreCandidate('眼鼻嘴', '太阳TAEYANG', 231, { title: '太阳Taeyang-眼鼻嘴 (皓轩|少爷Bootleg)', artist: '少爷', duration: 236 }) === null,
    ''
  );
  check(
    'v4 语言版本错配：韩语原曲不会被 Japanese ver. / 中文版 顶掉',
    matchMod.scoreCandidate('FEARLESS', 'LE SSERAFIM (르세라핌)', 169, { title: 'FEARLESS (Japanese ver.)', artist: 'LE SSERAFIM', duration: 169 }) === null &&
      matchMod.scoreCandidate('アイドル', 'YOASOBI', 213, { title: 'アイドル 中文版', artist: 'YOASOBI', duration: 213 }) === null,
    ''
  );
  check(
    'v4 多艺人拼盘不当同名：アイドル（七人合唱）这类翻唱合辑拒收',
    matchMod.scoreCandidate('アイドル', 'YOASOBI', 213, {
      title: 'アイドル（七人合唱）',
      artist: '失心少年 / YOASOBI. / HIMEHINA / 朔炭パリカ / セラフィー / 春歌みこと / un:c',
      duration: 212,
    }) === null,
    ''
  );
  check(
    'v6 中文二创词：B 站 [重混] / 混音 / 改编 标题拒收（原唱同名标题仍通过）',
    matchMod.scoreCandidate('アイドル', 'YOASOBI', 213, { title: '[重混] YOASOBI - アイドル', duration: 214 }) === null &&
      matchMod.scoreCandidate('アイドル', 'YOASOBI', 213, { title: '【混音】アイドル', duration: 213 }) === null &&
      matchMod.scoreCandidate('アイドル', 'YOASOBI', 213, { title: 'YOASOBI「アイドル」Official Music Video', duration: 214 }) !== null,
    ''
  );
  check(
    'v4 跨脚本艺人：汉字名 ↔ 谚文名 + 时长 ±3s 内放行（白智英 ↔ 백지영），超窗按不符拒收',
    matchMod.scoreCandidate('총맞은것처럼', '白智英', 239, { title: '총 맞은 것처럼', artist: '백지영', duration: 240 }) !== null &&
      matchMod.scoreCandidate('총맞은것처럼', '白智英', 239, { title: '총 맞은 것처럼', artist: '백지영', duration: 244 }) === null &&
      matchMod.shareScript('白智英', '백지영') === false,
    ''
  );
  /* ---- 听歌识曲（规格书 §4/§5）：WAV 工具 / 会话管理 / 双引擎路由 ---- */
  const wavMod = await import('./recognize/wavUtils.ts');
  const sessMod = await import('./recognize/sessionManager.ts');
  {
    const pcm = new Int16Array(16000); // 1s 静音
    for (let i = 0; i < pcm.length; i++) pcm[i] = (i % 200) - 100;
    const wav = wavMod.encodeWav16(pcm, 16000);
    const parsed = wavMod.parseWav(wav);
    const mono = wavMod.toMono(parsed);
    const up = wavMod.resampleToFloat(mono, 16000, 48000);
    check(
      'v10 识曲 WAV 工具：44 字节头可解析回原 PCM，16k→48k 重采样长度 3 倍',
      parsed.sampleRate === 16000 &&
        parsed.channels === 1 &&
        parsed.durationSec === 1 &&
        mono.length === pcm.length &&
        Math.abs(up.length - 48000) <= 1,
      JSON.stringify({ rate: parsed.sampleRate, dur: parsed.durationSec, n: mono.length, up: up.length })
    );
  }
  {
    const a = sessMod.beginSession('rec-a');
    sessMod.registerChild('rec-a', undefined);
    sessMod.registerTmpDir('rec-a', 'C:\\Windows\\Temp\\echosoda-nonexistent');
    const b = sessMod.beginSession('rec-b'); // 新会话抢占旧会话
    const afterSupersede = sessMod.getSession('rec-a') === null && sessMod.sessionSnapshot().some((x) => x.id === 'rec-b');
    const abortedAll = sessMod.abortAll();
    check(
      'v10 识曲会话：新 sessionId 抢占旧会话、单槽位、abortAll 一次清空',
      b.id === 'rec-b' && afterSupersede && abortedAll === 1 && sessMod.sessionSnapshot().length === 0 && a.ac.signal.aborted,
      JSON.stringify({ afterSupersede, abortedAll })
    );
  }
  const recStatusApi = await api('/api/recognize/status');
  check(
    'v10 GET /api/recognize/status：双引擎状态 + 活跃会话（网易云直连主力 / Shazam 代理兜底）',
    recStatusApi.status === 200 &&
      recStatusApi.body.engines?.netease?.via === 'directClient' &&
      recStatusApi.body.engines?.shazam?.via === 'proxyClient' &&
      Array.isArray(recStatusApi.body.activeSessions) &&
      typeof recStatusApi.body.hint === 'string',
    JSON.stringify(recStatusApi.body?.engines)
  );
  const recBadAudio = await api('/api/recognize/audio', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: 'x',
  });
  check('v10 POST /api/recognize/audio：空/过小的切片回 400（不白跑指纹）', recBadAudio.status === 400, `${recBadAudio.status}`);
  const recAbort = await api('/api/recognize/abort', { method: 'POST', body: JSON.stringify({}) });
  check(
    'v10 POST /api/recognize/abort：无 sessionId 时中止全部并回 ok',
    recAbort.status === 200 && recAbort.body?.ok === true && typeof recAbort.body?.aborted === 'number',
    JSON.stringify(recAbort.body)
  );
  const recOutside = await api('/api/recognize/file', { method: 'POST', body: JSON.stringify({ filePath: 'C:\\Windows\\win.ini' }) });
  check(
    'v10 POST /api/recognize/file：授权目录之外的路径一律 403（防任意路径读取）',
    recOutside.status === 403,
    `${recOutside.status} ${JSON.stringify(recOutside.body)}`
  );

  const staleStream = await api('/api/stream/2');
  check(
    'v2 解析缓存版本：resolver_version=1 的旧缓存视为失效（不直接复用）',
    staleStream.status !== 200 || staleStream.body?.cached !== true || staleStream.body?.resolved === true,
    JSON.stringify({ status: staleStream.status, cached: staleStream.body?.cached, resolved: staleStream.body?.resolved })
  );

  /* ---- 双客户端物理隔离（规格书 5.2）：directClient 恒直连，proxyClient 真走隧道 ---- */
  const netMod = await import('./net.ts');
  const { createServer } = await import('node:http');
  const { connect: netConnect } = await import('node:net');

  // 起一个最小 CONNECT 代理，用来证明隧道实现真的可用
  const proxyServer = createServer((_req, res) => {
    res.writeHead(405);
    res.end();
  });
  proxyServer.on('connect', (req, clientSocket, head) => {
    const [host, port] = String(req.url || '').split(':');
    const upstream = netConnect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('error', () => upstream.destroy());
  });
  await new Promise<void>((r) => proxyServer.listen(0, '127.0.0.1', () => r()));
  const proxyAddr = proxyServer.address();
  const proxyPort = typeof proxyAddr === 'object' && proxyAddr ? proxyAddr.port : 0;

  const directWithBogusProxy = await netMod.withProxyEndpoint({ host: '127.0.0.1', port: 9, kind: 'system' }, async () => {
    const res = await netMod.directFetch(`${base}/api/health`, { timeoutMs: 5000 });
    return res.status;
  });
  check(
    '物理隔离：即使挂着（死）代理端点，directFetch 仍直连成功',
    directWithBogusProxy === 200,
    `status=${directWithBogusProxy}`
  );

  const tunneledStatus = await netMod
    .withProxyEndpoint({ host: '127.0.0.1', port: proxyPort, kind: 'system' }, async () => {
      const r = await netMod.proxyBuffer(`${base}/api/health`, { timeoutMs: 5000 });
      return r.status;
    })
    .catch(() => 0);
  check('proxyClient：经本地 CONNECT 隧道取到目标响应（隧道实现可用）', tunneledStatus === 200, `status=${tunneledStatus}`);

  let deadProxyErr = '';
  try {
    await netMod.withProxyEndpoint({ host: '127.0.0.1', port: 9, kind: 'system' }, () =>
      netMod.proxyBuffer(`${base}/api/health`, { timeoutMs: 2000 })
    );
  } catch (err) {
    deadProxyErr = err instanceof Error ? err.message : String(err);
  }
  check('proxyClient：端点不可用时如实报错（不会静默直连）', deadProxyErr.length > 0, deadProxyErr);
  await new Promise<void>((r) => proxyServer.close(() => r()));

  /* ---- 本地优先：先外部后本地 / 先本地后外部，库与封面口径一致 ---- */
  const localFilesMod = await import('./localfiles.ts');
  const musicSearchMod = await import('./musicsearch.ts');

  // ① 封面：有本地文件（带内嵌封面）+ 库里已有在线封面 → 本地那张优先（改前会用在线图）
  const tiLocalCover = nextTi();
  insertTrack(tiLocalCover, '内嵌封面自检', '自检歌手', {
    cover: 'https://p1.music.126.net/stored-online-cover.jpg',
    localPath: mp3WithCover,
  });
  const coverLocalFirst = await api(`/api/cover/${tiLocalCover}/info?offline=1`);
  check(
    '本地优先：本地文件有内嵌封面时，即使库里存着在线封面也用本地那张（kind=id3）',
    coverLocalFirst.body.kind === 'id3',
    JSON.stringify({ kind: coverLocalFirst.body.kind, source: coverLocalFirst.body.source })
  );
  // ② 反例：本地文件没有内嵌封面 → 仍然用库里那张在线封面
  const tiLocalNoCover = nextTi();
  insertTrack(tiLocalNoCover, '自检音轨', '未知艺人', {
    cover: 'https://p1.music.126.net/stored-online-2.jpg',
    localPath: localWav,
  });
  const coverFallback = await api(`/api/cover/${tiLocalNoCover}/info?offline=1`);
  check(
    '本地优先：本地文件没内嵌封面 → 照旧用在线封面（kind=online，不是 none）',
    coverFallback.body.kind === 'online',
    JSON.stringify({ kind: coverFallback.body.kind })
  );

  // ③ 先外部导入 → 再导入本地文件夹：同一首不新增行，只把 local_path 补到原有那行
  //    用一个全新的空目录 + 一首「歌手 - 曲名」命名的文件，避免受前面已经导入过的文件影响
  const TMP_MERGE = mkdtempSync(join(tmpdir(), 'echosoda-selftest-merge-'));
  const mergeMp3 = join(TMP_MERGE, '自检歌手 - 内嵌封面自检.mp3');
  writeMp3WithApic(mergeMp3);
  const extTi = nextTi();
  sdb
    .prepare(
      `INSERT INTO tracks (ti, id, title, artist, album, duration, cover, hue, tags_json, hist_only, stream_url, local_path, clean_title, clean_artist)
       VALUES (?, 'bili_BV1xx411c7mZ', '内嵌封面自检', '自检歌手', '', 1, 'https://i0.hdslb.com/bfs/archive/selftest-merge.jpg', 100, '[]', 0, NULL, NULL, '内嵌封面自检', '自检歌手')`
    )
    .run(extTi);
  const beforeMerge = Number((sdb.prepare(`SELECT COUNT(*) AS n FROM tracks`).get() as { n: number }).n);
  const mergeFolder = await localFilesMod.importFolder(sdb, TMP_MERGE);
  const mergedRow = sdb.prepare(`SELECT local_path, cover FROM tracks WHERE ti = ?`).get(extTi) as
    | { local_path: string | null; cover: string }
    | undefined;
  const afterMerge = Number((sdb.prepare(`SELECT COUNT(*) AS n FROM tracks`).get() as { n: number }).n);
  check(
    '先外部后本地：同名同艺人的本地文件并进外部那行（不新增曲目，local_path 补上）',
    mergedRow?.local_path === mergeMp3 && mergeFolder.mergedTracks === 1 && mergeFolder.added === 0 && afterMerge === beforeMerge,
    JSON.stringify({ folder: mergeFolder, before: beforeMerge, after: afterMerge, local_path: mergedRow?.local_path })
  );
  check(
    '先外部后本地：并进后封面按本地优先——本地文件有内嵌封面，库里那条在线封面被清掉',
    mergedRow?.cover === '',
    JSON.stringify({ cover: mergedRow?.cover })
  );
  const mergedPlay = await api(`/api/stream/${extTi}`);
  check(
    '先外部后本地：并进后播放直接走本地文件（fromDisk + /api/local-audio，不打网络、不需要 bvid）',
    mergedPlay.status === 200 &&
      mergedPlay.body.fromDisk === true &&
      mergedPlay.body.source === 'local' &&
      String(mergedPlay.body.url || '') === `/api/local-audio/${extTi}`,
    JSON.stringify({ status: mergedPlay.status, url: mergedPlay.body.url, source: mergedPlay.body.source, fromDisk: mergedPlay.body.fromDisk })
  );

  // ④ 先本地 → 再外部导入同一首（在线搜索入库）：复用本地那行，不新增
  const beforeOnline = Number((sdb.prepare(`SELECT COUNT(*) AS n FROM tracks`).get() as { n: number }).n);
  // 标题故意带噪音（【Hi-Res】会被清洗掉）：精确同名去重 miss，靠 cleanMeta 兜住本地那行
  const onlineHit = await musicSearchMod.importOnlineHit(sdb, {
    source: 'netease',
    id: '999',
    title: '内嵌封面自检【Hi-Res】',
    artist: '自检歌手',
    album: '某专辑',
    duration: 1,
    cover: 'https://p1.music.126.net/online-hit.jpg',
  });
  const afterOnline = Number((sdb.prepare(`SELECT COUNT(*) AS n FROM tracks`).get() as { n: number }).n);
  const localRowAfter = sdb.prepare(`SELECT local_path FROM tracks WHERE ti = ?`).get(onlineHit.ti) as
    | { local_path: string | null }
    | undefined;
  check(
    '先本地后外部：在线入库复用「带本地文件」的那行（不新增行、local_path 还在）',
    onlineHit.existed === true && afterOnline === beforeOnline && !!localRowAfter?.local_path,
    JSON.stringify({ ti: onlineHit.ti, existed: onlineHit.existed, local_path: localRowAfter?.local_path, before: beforeOnline, after: afterOnline })
  );
  rmSync(TMP_MERGE, { recursive: true, force: true });
  /* ---- 清空用户数据（出厂重置）---- */
  // 先造点用户数据：建歌单 + 喜欢 + 推历史 + B 站 cookie + 本地目录
  const mkPl = await api('/api/playlists', { method: 'POST', body: JSON.stringify({ title: '重置前歌单' }) });
  check('出厂重置前置：建歌单成功', mkPl.status === 200 && typeof mkPl.body.id === 'number', `status=${mkPl.status}`);
  await api('/api/likes', { method: 'POST', body: JSON.stringify({ ti: 5 }) });
  await api('/api/history', { method: 'POST', body: JSON.stringify({ ti: 6, trigger: 'user_initiated' }) });
  const { serverDb: preDb } = await import('./server.ts');
  preDb
    .prepare(`INSERT INTO meta (key, value) VALUES ('bili_cookie', 'SELFTEST_COOKIE') ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run();
  preDb
    .prepare(`INSERT INTO meta (key, value) VALUES ('music_roots', '["D:\\\\SELFTEST_MUSIC"]') ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .run();
  // 代理内核落地文件（重置要连 config.yaml / mihomo.log 一起删）
  writeFileSync(join(TMP_MIHOMO_DIR, 'config.yaml'), 'mixed-port: 17893\nproxies:\n  - name: selftest-node\n');
  writeFileSync(join(TMP_MIHOMO_DIR, 'mihomo.log'), 'selftest: 模拟内核日志\n');
  // 网易云残留：cookie 已过期（loggedIn=false），但账号信息还留在 auth.json 里
  writeFileSync(
    process.env.ECHOSODA_AUTH_FILE as string,
    JSON.stringify({ netease: { cookie: '', name: '残留账号', avatar: '', uid: 123456, at: '2026-12-01T00:00:00.000Z' } }, null, 2),
    'utf8'
  );
  const backupsBefore = readdirSync(TMP_BACKUP_DIR).length;

  const doReset = await api('/api/user-data/reset', { method: 'POST' });
  check('POST /api/user-data/reset 返回 ok', doReset.status === 200 && doReset.body.ok === true, JSON.stringify(doReset.body));
  const bootAfterReset = await api('/api/bootstrap');
  const br = bootAfterReset.body;
  check(
    '出厂重置后：曲目/歌单/喜欢/历史/艺人/专辑全空',
    br.stats.tracks === 0 && br.stats.playlists === 0 && br.liked.length === 0 && br.stats.history === 0 && br.stats.artists === 0 && br.stats.albums === 0,
    JSON.stringify(br.stats)
  );
  const afterMeta = preDb.prepare(`SELECT COUNT(*) AS c FROM meta`).get() as { c: number };
  const afterMetaKeys = (preDb.prepare(`SELECT key FROM meta`).all() as Array<{ key: string }>).map((k) => k.key);
  /**
   * 只允许留下「启动期自记账」那几个键：inst_backfill_v1 / lang_backfill_v3 / lyric_cache_v2
   * 由维护与回填逻辑在启动/重置后自己写回，跟用户数据无关（严格断言 meta=0 会和后台回填抢时序，
   * 2026-12-12 抖过一次）。用户态/登录态/订阅/收藏夹身份这些必须一个都不剩。
   */
  const BOOKKEEPING = new Set(['inst_backfill_v1', 'lang_backfill_v3', 'lyric_cache_v2', 'song_catalog_sig']);
  const leftovers = afterMetaKeys.filter((k) => !BOOKKEEPING.has(k));
  check(
    '出厂重置后：meta 里的用户态/登录态/订阅/收藏夹身份全没了（只剩启动期自记账键）',
    leftovers.length === 0,
    `meta=${afterMeta.c} keys=${afterMetaKeys.join(',')}`
  );
  const afterLocal = preDb.prepare(`SELECT COUNT(*) AS c FROM local_index`).get() as { c: number };
  check('出厂重置后：本地索引清零', afterLocal.c === 0, `local_index=${afterLocal.c}`);

  // 自动备份：重置前把库快照 + auth.json 落到 data/backups/<时间>/
  const backupsNow = readdirSync(TMP_BACKUP_DIR);
  const newBackupDir = join(TMP_BACKUP_DIR, String(doReset.body.backup?.dir || '').split(/[\\/]/).pop() || '');
  check(
    '出厂重置自动备份：新建了一份备份目录，里面有 library.db 快照',
    backupsNow.length === backupsBefore + 1 && existsSync(join(newBackupDir, 'library.db')) && statSyncSize(join(newBackupDir, 'library.db')) > 0,
    `dirs=${backupsNow.length} files=${(doReset.body.backup?.files || []).join(',')}`
  );
  check(
    '出厂重置自动备份：登录 Cookie（auth.json）一起进备份',
    existsSync(join(newBackupDir, 'auth.json')) && readFileSync(join(newBackupDir, 'auth.json'), 'utf8').includes('残留账号'),
    (doReset.body.backup?.files || []).join(',')
  );
  check(
    '出厂重置自动备份：manifest.json 记录来源库路径',
    existsSync(join(newBackupDir, 'manifest.json')) && readFileSync(join(newBackupDir, 'manifest.json'), 'utf8').includes('library.db'),
    ''
  );

  // mihomo 落地文件（config.yaml 含节点凭据 / mihomo.log）应被删掉
  check(
    '出厂重置清理：mihomo 的 config.yaml 与 mihomo.log 已删除',
    !existsSync(join(TMP_MIHOMO_DIR, 'config.yaml')) && !existsSync(join(TMP_MIHOMO_DIR, 'mihomo.log')),
    `removed=${(doReset.body.mihomo?.removed || []).length}`
  );
  // 网易云无条件清：cookie 已过期（loggedIn=false）时也不能留账号残留
  const authAfter = existsSync(process.env.ECHOSODA_AUTH_FILE as string)
    ? readFileSync(process.env.ECHOSODA_AUTH_FILE as string, 'utf8')
    : '';
  check(
    '出厂重置清理：auth.json 里的网易云残留被无条件清掉（不看 loggedIn）',
    !authAfter.includes('残留账号') && !/"netease"/.test(authAfter),
    authAfter.slice(0, 120).replace(/\s+/g, ' ')
  );

  // 重置后服务还能正常读写（幂等：再来一次也不炸）
  const rePl = await api('/api/playlists', { method: 'POST', body: JSON.stringify({ title: '重置后新建' }) });
  check('出厂重置后：仍可正常新建歌单', rePl.status === 200 && typeof rePl.body.id === 'number', `status=${rePl.status}`);

  /* ---- 自定义歌单封面 + 我喜欢的音乐封面 + 暂无音源标记（2026-12-18 反馈） ---- */
  const TINY_PNG_B64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aU7EAAAAASUVORK5CYII=';
  const TINY_PNG_DATAURL = `data:image/png;base64,${TINY_PNG_B64}`;
  const badCover = await api(`/api/playlists/${rePl.body.id}/cover`, {
    method: 'POST',
    body: JSON.stringify({ dataUrl: 'data:text/plain;base64,aGVsbG8=' }),
  });
  check('自定义封面校验：非图片格式被拒绝（400）', badCover.status === 400, `status=${badCover.status}`);

  const setPlCover = await api(`/api/playlists/${rePl.body.id}/cover`, {
    method: 'POST',
    body: JSON.stringify({ dataUrl: TINY_PNG_DATAURL }),
  });
  const coverUrlPath = String(setPlCover.body.cover || '');
  const getCoverRes = coverUrlPath ? await fetch(base + coverUrlPath) : null;
  const getCoverBytes = getCoverRes ? Buffer.from(await getCoverRes.arrayBuffer()) : Buffer.alloc(0);
  const plWithCover = await api(`/api/playlists/${rePl.body.id}`);
  check(
    '自定义歌单封面上传与读取：POST /cover → GET /api/playlist-cover/:file 返回 PNG 且 customCover=true',
    setPlCover.status === 200 &&
      coverUrlPath.startsWith('/api/playlist-cover/') &&
      getCoverRes?.status === 200 &&
      String(getCoverRes?.headers.get('content-type') || '').includes('image/png') &&
      getCoverBytes.equals(Buffer.from(TINY_PNG_B64, 'base64')) &&
      plWithCover.body.customCover === true &&
      plWithCover.body.cv === coverUrlPath,
    coverUrlPath
  );
  const delPlCover = await api(`/api/playlists/${rePl.body.id}/cover`, { method: 'DELETE' });
  check(
    '自定义歌单封面恢复默认：DELETE /cover 后 customCover 清空且静态图返回 404',
    delPlCover.status === 200 &&
      !delPlCover.body.playlist?.customCover &&
      (await fetch(base + coverUrlPath)).status === 404,
    `customCover=${delPlCover.body.playlist?.customCover}`
  );

  const setLikedCov = await api('/api/liked/cover', {
    method: 'POST',
    body: JSON.stringify({ dataUrl: TINY_PNG_DATAURL }),
  });
  const bootLikedCov = await api('/api/bootstrap');
  const delLikedCov = await api('/api/liked/cover', { method: 'DELETE' });
  const bootLikedCleared = await api('/api/bootstrap');
  check(
    '我喜欢的音乐封面：上传后进入 bootstrap.likedCover，删除后清空',
    setLikedCov.status === 200 &&
      Boolean(setLikedCov.body.likedCover) &&
      bootLikedCov.body.likedCover === setLikedCov.body.likedCover &&
      delLikedCov.status === 200 &&
      !bootLikedCleared.body.likedCover,
    String(setLikedCov.body.likedCover || '')
  );

  // 「暂无音源」状态暴露 + 本地文件覆盖优先级
  const repoMod = await import('./repo.ts');
  preDb
    .prepare(
      `INSERT INTO tracks (ti, id, title, artist, album, duration, cover, hue, tags_json, hist_only)
       VALUES (500, 'noaudio-probe', '无源测试曲', '测试艺人', '', 180, '', 10, '[]', 0)`
    )
    .run();
  preDb
    .prepare(
      `INSERT INTO audio_cache (ti, stream_url, failed_reason, source, resolver_version, updated_at)
       VALUES (500, NULL, '未命中可用音源', 'bilibili', ?, datetime('now','localtime'))`
    )
    .run(repoMod.RESOLVER_VERSION);
  const trFailed = await api('/api/tracks/500');
  preDb.prepare(`UPDATE tracks SET local_path = 'C:/fake/local-song.mp3' WHERE ti = 500`).run();
  const trLocal = await api('/api/tracks/500');
  check(
    '暂无音源状态（GET /api/tracks/:ti）：audio_cache 失败返回 noAudio，有 local_path 时不标无音源',
    trFailed.status === 200 &&
      trFailed.body.noAudio === '未命中可用音源' &&
      trLocal.status === 200 &&
      !trLocal.body.noAudio,
    JSON.stringify({ failed: trFailed.body.noAudio, local: trLocal.body.noAudio })
  );

  // 搜索与歌手单曲参数校验
  const emptyWebQ = await api('/api/search/web?q=');
  const emptyArtistQ = await api('/api/artist/songs');
  check(
    '分页搜歌与歌手曲目接口：缺必填参数返回 400',
    emptyWebQ.status === 400 && emptyArtistQ.status === 400,
    `web=${emptyWebQ.status} artist=${emptyArtistQ.status}`
  );

  const reReset = await api('/api/user-data/reset', { method: 'POST' });
  check('出厂重置幂等：重复执行不报错', reReset.status === 200 && reReset.body.ok === true, `status=${reReset.status}`);
  // 备份保留最近 3 份：再点两次，目录数不应超过 3
  await api('/api/user-data/reset', { method: 'POST' });
  await api('/api/user-data/reset', { method: 'POST' });
  const keptBackups = readdirSync(TMP_BACKUP_DIR).length;
  check(
    '出厂重置备份保留策略：连做 4 次重置后目录只剩最近 3 份',
    keptBackups === 3,
    `dirs=${keptBackups}`
  );


  // 汇总
  const fail = results.filter((r) => !r.ok);
  results.forEach((r) => console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.name}${r.extra ? ` :: ${r.extra}` : ''}`));
  console.log(`\n${results.length - fail.length}/${results.length} 通过`);

  server.close();
  // 库还被本进程持有句柄，Windows 上可能删不掉；删不掉不算失败
  try {
    for (const f of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) if (existsSync(f)) rmSync(f, { force: true });
  } catch {
    console.log(`(临时库保留在 ${TMP_DB}，可手动删除)`);
  }
  try {
    rmSync(TMP_MUSIC, { recursive: true, force: true });
  } catch {
    /* 临时音频目录删不掉无所谓 */
  }
  try {
    rmSync(TMP_AUDIO_CACHE, { recursive: true, force: true });
  } catch {
    /* 临时缓存目录同理 */
  }
  try {
    rmSync(process.env.ECHOSODA_AUTH_FILE || '', { force: true });
  } catch {
    /* ignore */
  }
  for (const dir of [TMP_META_CACHE, TMP_MIHOMO_DIR, TMP_BACKUP_DIR]) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 临时元数据目录删不掉无所谓 */
    }
  }
  process.exit(fail.length ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});





