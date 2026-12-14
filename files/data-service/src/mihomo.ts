/**
 * 内置 mihomo 代理内核（Sidecar 子进程）+ 严格防偷跑分流。
 *
 * 规格书 5.1 的硬约束，逐条落到这里：
 *   · 用户只填订阅 URL；Clash YAML 直接当 proxy-providers 源，Base64 通用节点列表**本地**解析，
 *     绝不调用任何第三方在线订阅转换 API；
 *   · 启动参数里没有 TUN、不改系统代理；只监听 127.0.0.1 的混合端口与控制端口；
 *   · url-test 分组测速目标固定 https://music.youtube.com/generate_204，间隔 600s；
 *   · 随 data-service 退出清理子进程（避免孤儿）。
 *
 * 二进制缺失时**不报崩溃**：status 返回 mode='missing-binary'，代理档自动关闭，
 * 方案 B 里 YouTube Music 这一档降级跳过，国内音源照常播。
 */
import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import type { Db } from './db.ts';
import { PKG_ROOT, scalar } from './db.ts';
import { publishEvent } from './events.ts';
import {
  assertSafeExternalUrl,
  directFetch,
  envProxyUrl,
  getProxyEndpoint,
  portOpen,
  proxyBuffer,
  setProxyEndpoint,
  withProxyEndpoint,
  loopbackJson,
  type ProxyEndpoint,
} from './net.ts';
/** 混合端口（HTTP/SOCKS 同口）与控制端口：都在回环上 */
export const MIXED_PORT = 17892;
export const CONTROLLER_PORT = 19092;
export const PROXY_HOST = '127.0.0.1';
/** 每次启动随机生成控制端口秘钥，防止本机任意网页/进程无鉴权操控 mihomo */
const CONTROLLER_SECRET = randomBytes(16).toString('hex');
let startMutex: Promise<unknown> = Promise.resolve();
const intentionalStops = new WeakSet<ChildProcess>();

const META_SUB = 'proxy:subscription';
const META_SYS = 'proxy:system_fallback';

export interface ProxyConfig {
  subscriptionUrl: string;
  /** 未填订阅时尝试用本机系统代理兜底 */
  systemFallback: boolean;
}

export function readProxyConfig(db: Db): ProxyConfig {
  return {
    subscriptionUrl: (scalar<string>(db, `SELECT value FROM meta WHERE key = '${META_SUB}'`) || '') as string,
    systemFallback: (scalar<string>(db, `SELECT value FROM meta WHERE key = '${META_SYS}'`) || '0') === '1',
  };
}

export function writeProxyConfig(db: Db, patch: Partial<ProxyConfig>): ProxyConfig {
  const cur = readProxyConfig(db);
  const next: ProxyConfig = {
    subscriptionUrl: patch.subscriptionUrl !== undefined ? patch.subscriptionUrl.trim() : cur.subscriptionUrl,
    systemFallback: patch.systemFallback !== undefined ? !!patch.systemFallback : cur.systemFallback,
  };
  const up = db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
  up.run(META_SUB, next.subscriptionUrl);
  up.run(META_SYS, next.systemFallback ? '1' : '0');
  return next;
}

/* ------------------------------ 目录与二进制 ------------------------------ */

export function mihomoDir(): string {
  // ECHOSODA_MIHOMO_DIR 只在自检里用：出厂重置会删掉 config.yaml / mihomo.log，
  // 不隔离就等于让自检删掉真实订阅配置（节点凭据）
  return process.env.ECHOSODA_MIHOMO_DIR ? resolve(process.env.ECHOSODA_MIHOMO_DIR) : resolve(PKG_ROOT, 'data', 'mihomo');
}
function configPath(): string {
  return join(mihomoDir(), 'config.yaml');
}

/** 找 mihomo 可执行文件：env → 仓库 tools/mihomo → PATH */
export function findBinary(): string {
  const cands: string[] = [];
  const envBin = process.env.ECHOSODA_MIHOMO_BIN;
  if (envBin) cands.push(envBin);
  const repo = resolve(PKG_ROOT, '..', 'tools', 'mihomo');
  for (const name of process.platform === 'win32' ? ['mihomo.exe', 'clash-meta.exe', 'mihomo-win.exe'] : ['mihomo', 'clash-meta']) {
    cands.push(join(repo, name));
    cands.push(join(mihomoDir(), name));
  }
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (!dir) continue;
    for (const name of process.platform === 'win32' ? ['mihomo.exe', 'clash-meta.exe'] : ['mihomo', 'clash-meta']) {
      cands.push(join(dir, name));
    }
  }
  for (const c of cands) {
    try {
      if (existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  return '';
}

/* ------------------------------ 订阅解析 ------------------------------ */

export interface ParsedSubscription {
  /** yaml = 标准 Clash 配置（原样交给 proxy-providers）；nodes = 本地解析出的节点列表 */
  kind: 'yaml' | 'nodes';
  proxies: Array<Record<string, unknown>>;
  count: number;
  note: string;
}

function b64decode(s: string): string {
  const norm = s.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(norm, 'base64').toString('utf8');
}

function safeDecode(s: string, fallback: string): string {
  try {
    return decodeURIComponent(s) || fallback;
  } catch {
    return s || fallback;
  }
}

/** ss:// 两种写法都支持：base64(method:pass)@host:port#name 与 整段 base64（支持密码含冒号、IPv6 与畸形编码） */
function parseSs(uri: string, idx: number): Record<string, unknown> | null {
  const body = uri.slice('ss://'.length);
  const hashAt = body.indexOf('#');
  const name = hashAt >= 0 ? safeDecode(body.slice(hashAt + 1), `ss-${idx}`) : `ss-${idx}`;
  let main = hashAt >= 0 ? body.slice(0, hashAt) : body;
  const qAt = main.indexOf('?');
  if (qAt >= 0) main = main.slice(0, qAt);
  const at = main.lastIndexOf('@');
  let methodPass: string;
  let hostPort: string;
  if (at > 0) {
    methodPass = main.slice(0, at);
    hostPort = main.slice(at + 1);
    if (!methodPass.includes(':')) methodPass = b64decode(methodPass);
  } else {
    const decoded = b64decode(main);
    const at2 = decoded.lastIndexOf('@');
    if (at2 < 0) return null;
    methodPass = decoded.slice(0, at2);
    hostPort = decoded.slice(at2 + 1);
  }
  const mpColon = methodPass.indexOf(':');
  if (mpColon <= 0) return null;
  const method = methodPass.slice(0, mpColon);
  const password = methodPass.slice(mpColon + 1);
  const hpColon = hostPort.lastIndexOf(':');
  if (hpColon <= 0) return null;
  const server = hostPort.slice(0, hpColon).replace(/^\[|\]$/g, '');
  const port = Number(hostPort.slice(hpColon + 1));
  if (!server || !Number.isFinite(port) || port <= 0 || port > 65535 || !method) return null;
  return { name, type: 'ss', server, port, cipher: method, password, udp: true };
}

function parseVmess(uri: string, idx: number): Record<string, unknown> | null {
  const raw = uri.slice('vmess://'.length).trim();
  let j: any;
  try {
    j = JSON.parse(b64decode(raw));
  } catch {
    return null;
  }
  if (!j || !j.add || !j.port) return null;
  return {
    name: j.ps || `vmess-${idx}`,
    type: 'vmess',
    server: j.add,
    port: Number(j.port),
    uuid: j.id,
    alterId: Number(j.aid || 0),
    cipher: j.scy || 'auto',
    udp: true,
    tls: String(j.tls || '') === 'tls',
    ...(j.sni ? { servername: j.sni } : {}),
    ...(j.net && j.net !== 'tcp' ? { network: j.net } : {}),
  };
}

function parseTrojan(uri: string, idx: number): Record<string, unknown> | null {
  try {
    const u = new URL(uri);
    const name = decodeURIComponent(u.hash.replace(/^#/, '')) || `trojan-${idx}`;
    if (!u.hostname) return null;
    const sni = u.searchParams.get('sni') || u.searchParams.get('peer') || '';
    return {
      name,
      type: 'trojan',
      server: u.hostname,
      port: Number(u.port || 443),
      password: decodeURIComponent(u.username),
      udp: true,
      ...(sni ? { sni } : {}),
      'skip-cert-verify': u.searchParams.get('allowInsecure') === '1',
    };
  } catch {
    return null;
  }
}

function parseVless(uri: string, idx: number): Record<string, unknown> | null {
  try {
    const u = new URL(uri);
    const name = decodeURIComponent(u.hash.replace(/^#/, '')) || `vless-${idx}`;
    if (!u.hostname || !u.username) return null;
    const security = u.searchParams.get('security') || 'none';
    const sni = u.searchParams.get('sni') || u.searchParams.get('peer') || '';
    return {
      name,
      type: 'vless',
      server: u.hostname,
      port: Number(u.port || 443),
      uuid: decodeURIComponent(u.username),
      udp: true,
      tls: security === 'tls' || security === 'reality',
      ...(sni ? { servername: sni } : {}),
      ...(u.searchParams.get('flow') ? { flow: u.searchParams.get('flow') } : {}),
      network: u.searchParams.get('type') || 'tcp',
      'skip-cert-verify': u.searchParams.get('allowInsecure') === '1',
    };
  } catch {
    return null;
  }
}

/**
 * 解析订阅内容：Clash YAML 原样用；Base64 节点列表在本地转成 mihomo 的 proxies 数组。
 * 任何情况下都不把订阅内容发给第三方。
 */
export function parseSubscription(text: string): ParsedSubscription {
  const trimmed = text.trim();
  // 标准 Clash 配置的顶层键：命中就当 YAML，交给 proxy-providers 原样拉取
  if (/^(mixed-port|port|socks-port|proxies|proxy-providers|proxy-groups|rules)\s*:/m.test(trimmed)) {
    return { kind: 'yaml', proxies: [], count: 0, note: 'Clash YAML（交给 proxy-providers）' };
  }
  let body = trimmed;
  if (!/^(ss|vmess|trojan|vless|ssr):\/\//m.test(body)) {
    try {
      body = b64decode(trimmed);
    } catch {
      /* 保持原文 */
    }
  }
  const proxies: Array<Record<string, unknown>> = [];
  const usedNames = new Map<string, number>();
  let idx = 0;
  for (const line of body.split(/\r?\n/)) {
    const uri = line.trim();
    if (!uri) continue;
    idx += 1;
    const p = uri.startsWith('ss://')
      ? parseSs(uri, idx)
      : uri.startsWith('vmess://')
        ? parseVmess(uri, idx)
        : uri.startsWith('trojan://')
          ? parseTrojan(uri, idx)
          : uri.startsWith('vless://')
            ? parseVless(uri, idx)
            : null;
    if (p) {
      // 去重同名节点：mihomo 遇到重名 proxies 会直接校验失败退出
      const baseName = String(p.name || `node-${idx}`).trim() || `node-${idx}`;
      const seen = usedNames.get(baseName) || 0;
      usedNames.set(baseName, seen + 1);
      p.name = seen > 0 ? `${baseName} #${seen + 1}` : baseName;
      proxies.push(p);
    }
  }
  return {
    kind: 'nodes',
    proxies,
    count: proxies.length,
    note: proxies.length ? `Base64 节点 ${proxies.length} 个（本地解析）` : '没有解析出可用节点',
  };
}

function yamlStr(v: unknown): string {
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return JSON.stringify(String(v ?? ''));
}

/** 生成 mihomo 配置：无 TUN、无系统代理、固定 url-test 目标 */
export function buildConfig(sub: ParsedSubscription, subscriptionUrl: string): string {
  const lines: string[] = [];
  lines.push('# EchoSoda 内置 mihomo 配置（自动生成，勿手改）');
  lines.push(`mixed-port: ${MIXED_PORT}`);
  lines.push(`external-controller: ${PROXY_HOST}:${CONTROLLER_PORT}`);
  lines.push(`secret: ${yamlStr(CONTROLLER_SECRET)}`);
  lines.push('allow-lan: false');
  lines.push('mode: rule');
  lines.push('log-level: warning');
  lines.push('ipv6: false');
  lines.push('unified-delay: true');
  lines.push('');

  if (sub.kind === 'yaml') {
    lines.push('proxy-providers:');
    lines.push('  sub:');
    lines.push('    type: http');
    lines.push(`    url: ${yamlStr(subscriptionUrl)}`);
    lines.push('    interval: 86400');
    lines.push('    path: ./sub.yaml');
    lines.push('    health-check:');
    lines.push('      enable: true');
    lines.push('      url: https://music.youtube.com/generate_204');
    lines.push('      interval: 600');
    lines.push('');
    lines.push('proxy-groups:');
    lines.push('  - name: AUTO');
    lines.push('    type: url-test');
    lines.push('    url: https://music.youtube.com/generate_204');
    lines.push('    interval: 600');
    lines.push('    tolerance: 50');
    lines.push('    use:');
    lines.push('      - sub');
    lines.push('');
  } else {
    lines.push('proxies:');
    for (const p of sub.proxies) {
      lines.push(`  - name: ${yamlStr(p.name)}`);
      for (const [k, v] of Object.entries(p)) {
        if (k === 'name') continue;
        lines.push(`    ${k}: ${yamlStr(v)}`);
      }
    }
    lines.push('');
    lines.push('proxy-groups:');
    lines.push('  - name: AUTO');
    lines.push('    type: url-test');
    lines.push('    url: https://music.youtube.com/generate_204');
    lines.push('    interval: 600');
    lines.push('    tolerance: 50');
    lines.push('    proxies:');
    for (const p of sub.proxies) lines.push(`      - ${yamlStr(p.name)}`);
    lines.push('');
  }

  lines.push('rules:');
  lines.push('  - MATCH,AUTO');
  lines.push('');
  return lines.join('\n');
}

/* ------------------------------ 系统代理探测 ------------------------------ */

export interface SystemProxy {
  host: string;
  port: number;
  source: string;
}

/** 读 Windows 注册表 / Linux 环境变量里的系统代理（只在用户显式开启兜底时用） */
export function detectSystemProxy(): Promise<SystemProxy | null> {
  if (process.platform !== 'win32') {
    const raw = envProxyUrl();
    const p = raw ? parseProxyUrl(raw) : null;
    return Promise.resolve(p ? { ...p, source: 'env' } : null);
  }
  return new Promise<SystemProxy | null>((resolvePromise) => {
    execFile(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { timeout: 4000, windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolvePromise(null);
        const enable = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout);
        const server = /ProxyServer\s+REG_SZ\s+(\S+)/i.exec(stdout);
        if (!enable || Number.parseInt(enable[1], 16) !== 1 || !server) return resolvePromise(null);
        const p = parseProxyUrl(server[1]);
        resolvePromise(p ? { ...p, source: 'wininet' } : null);
      }
    );
  });
}

function parseProxyUrl(raw: string): { host: string; port: number } | null {
  const v = raw.trim().replace(/^https?:\/\//i, '');
  // "http=1.2.3.4:8080;https=..." 这种多协议写法取第一个
  const first = v.includes('=') ? (v.split(';')[0].split('=')[1] || '') : v;
  const m = /^([^:/\s]+):(\d+)$/.exec(first.trim());
  return m ? { host: m[1], port: Number(m[2]) } : null;
}

/* ------------------------------ 子进程生命周期 ------------------------------ */

let child: ChildProcess | null = null;
let lastError = '';
let startedAt = 0;
let activeKind: 'mihomo' | 'system' | 'off' = 'off';

export function isRunning(): boolean {
  return !!child && child.exitCode === null && !!child.pid;
}

/** 供「清空用户数据」等场景主动停内核：订阅都没了，内核不该继续跑 */
export function stopProxyChild(): void {
  stopChild();
}

/**
 * 出厂重置：把内核落地文件一起删掉。
 * config.yaml 是按订阅生成的节点配置（节点地址/密码/协议凭据都在里面），
 * mihomo.log 会记下节点名与握手错误，两者都不该在「清空用户数据」后留在磁盘上。
 * 必须在 stopProxyChild() 之后调用（内核还在跑时删配置没有意义）。
 */
export function clearMihomoFiles(): { removed: string[] } {
  const removed: string[] = [];
  for (const name of ['config.yaml', 'mihomo.log', 'sub.yaml']) {
    const p = join(mihomoDir(), name);
    try {
      if (existsSync(p)) {
        rmSync(p, { force: true });
        removed.push(p);
      }
    } catch {
      /* 删不掉不阻塞重置（下次启动会覆盖写入） */
    }
  }
  return { removed };
}

function stopChild(syncExit = false): void {
  const c = child;
  child = null;
  if (!c || !c.pid) return;
  intentionalStops.add(c);
  console.log(`[data-service] mihomo 停止（pid=${c.pid}）`);
  try {
    if (process.platform === 'win32') {
      // process.on('exit') 阶段只能同步调用，否则异步 taskkill 还没跑完主进程就退出，留下孤儿 mihomo
      if (syncExit) execFileSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      else execFile('taskkill', ['/PID', String(c.pid), '/T', '/F'], { windowsHide: true }, () => undefined);
    } else {
      c.kill('SIGTERM');
    }
  } catch {
    /* 已退出 */
  }
}

/**
 * 把「占着混合端口」的进程收掉（自己的子进程也好、上次崩溃留下的孤儿也好）。
 * 只做一件事：查 17892 的监听者 → taskkill。查不到就当端口是空的。
 */
function killPortOwner(): Promise<void> {
  return new Promise<void>((resolve) => {
    if (process.platform === 'win32') {
      execFile('netstat', ['-ano'], { windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (_err, stdout) => {
        const pids = new Set<string>();
        for (const line of String(stdout || '').split(/\r?\n/)) {
          if (!line.includes(`:${MIXED_PORT}`) || !/LISTENING/i.test(line)) continue;
          const cols = line.trim().split(/\s+/);
          const pid = cols[cols.length - 1];
          if (/^\d+$/.test(pid)) pids.add(pid);
        }
        if (!pids.size) return resolve();
        let left = pids.size;
        for (const pid of pids) {
          execFile('taskkill', ['/PID', pid, '/T', '/F'], { windowsHide: true }, () => {
            if (--left === 0) resolve();
          });
        }
      });
    } else {
      execFile('sh', ['-c', `lsof -ti:${MIXED_PORT} | xargs -r kill -9`], { windowsHide: true }, () => resolve());
    }
  });
}

/** 停止并等端口真的释放（最多 6s）：不等就重启，新实例会因端口占用直接退出 */
async function stopChildAndWait(): Promise<void> {
  stopChild();
  for (let i = 0; i < 10; i++) {
    if (!(await portOpen(PROXY_HOST, MIXED_PORT, 200))) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  // 还占着：多半是上次崩溃留下的孤儿（或我们自己的子进程没死透）→ 按端口找出来收掉
  await killPortOwner();
  for (let i = 0; i < 20; i++) {
    if (!(await portOpen(PROXY_HOST, MIXED_PORT, 200))) return;
    await new Promise((r) => setTimeout(r, 200));
  }
}

/**
 * 起 mihomo 子进程，并把 stdout/stderr 落进 data/mihomo/mihomo.log。
 *
 * 实测（本机 Windows + 沙箱）：
 *   · `stdio:'ignore'` —— mihomo 起来后不监听（进程活着但端口不开），不可用；
 *   · `cmd /c … >> log` —— cmd 立即 exit 1，不可用；
 *   · `stdio:['ignore','pipe','pipe']` + 自己转发 —— 正常监听，唯一可用的一种。
 * 所以这里固定用管道，日志由我们写文件。
 */
function spawnMihomo(bin: string, args: string[], cwd: string, logFile: string): ChildProcess {
  const proc = spawn(bin, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  try {
    const stream = createWriteStream(logFile, { flags: 'w' });
    stream.on('error', () => undefined);
    proc.stdout?.on('data', (b: Buffer) => stream.write(b));
    proc.stderr?.on('data', (b: Buffer) => stream.write(b));
    proc.once('exit', () => {
      try {
        stream.end();
      } catch {
        /* ignore */
      }
    });
  } catch {
    /* 日志失败不影响内核启动 */
  }
  return proc;
}

/** 本机常见的 Clash / v2ray 回环端口（注册表里的那个可能不是真正能用的那个） */
const COMMON_PROXY_PORTS = [7897, 7900, 7890, 7891, 7892, 10809, 10808, 8080];

/** 重新决定 proxyClient 指向哪里（mihomo 活着就用它，否则看系统代理兜底） */
export async function refreshEndpoint(db: Db): Promise<ProxyEndpoint | null> {
  if (isRunning() && (await portOpen(PROXY_HOST, MIXED_PORT, 800))) {
    // 内核活着且端口在听 → 代理端点是它
    activeKind = 'mihomo';
    const ep: ProxyEndpoint = { host: PROXY_HOST, port: MIXED_PORT, kind: 'mihomo' };
    setProxyEndpoint(ep);
    return ep;
  }
  const cfg = readProxyConfig(db);
  /**
   * 用户口径（2026-12-11）：**没填订阅 URL，内核与整套代理就不跑**。
   * 系统代理兜底只在「填了订阅、但内置内核暂时不可用」时才作为兜底使用，
   * 不能因为注册表里有系统代理就自作主张接管 YouTube 的流量。
   */
  if (cfg.systemFallback && cfg.subscriptionUrl) {
    const saved = Number((scalar<string>(db, `SELECT value FROM meta WHERE key = 'proxy:system_port'`) || '0') as string);
    const sys = await detectSystemProxy();
    // 优先用上次验证过能出海的那个端口，其次注册表里那个，最后扫常见端口
    const candidates: number[] = [];
    if (Number.isFinite(saved) && saved > 0) candidates.push(saved);
    if (sys?.port) candidates.push(sys.port);
    for (const p of COMMON_PROXY_PORTS) candidates.push(p);
    for (const port of candidates) {
      if (!(await portOpen(PROXY_HOST, port, 250))) continue;
      activeKind = 'system';
      const ep: ProxyEndpoint = { host: PROXY_HOST, port, kind: 'system' };
      setProxyEndpoint(ep);
      return ep;
    }
  }
  activeKind = 'off';
  setProxyEndpoint(null);
  return null;
}

/** 在当前系统代理不通时，挨个试常见端口，把能连上 YouTube 的那个记下来 */
async function rotateSystemProxy(db: Db, tried: ProxyEndpoint): Promise<boolean> {
  for (const port of COMMON_PROXY_PORTS) {
    if (port === tried.port) continue;
    if (!(await portOpen(PROXY_HOST, port, 250))) continue;
    try {
      const r = await withProxyEndpoint({ host: PROXY_HOST, port, kind: 'system' }, () =>
        proxyBuffer('https://music.youtube.com/generate_204', { timeoutMs: 8000 })
      );
      if (r.status > 0 && r.status < 400) {
        db.prepare(`INSERT INTO meta (key, value) VALUES ('proxy:system_port', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run(
          String(port)
        );
        setProxyEndpoint({ host: PROXY_HOST, port, kind: 'system' });
        activeKind = 'system';
        console.log(`[data-service] 系统代理切到 127.0.0.1:${port}（注册表那个连不上 YouTube）`);
        return true;
      }
    } catch {
      /* 换下一个端口 */
    }
  }
  return false;
}

/**
 * 拉订阅 → 本地解析 → 写配置 → 起子进程。
 * 返回解析摘要（节点数 / 方式），失败抛错并把消息留在 status().error 里。
 */
export function startWithSubscription(db: Db, subscriptionUrl: string): Promise<{ count: number; note: string }> {
  const run = async (): Promise<{ count: number; note: string }> => {
    await stopChildAndWait();
    lastError = '';
    // 上一个子进程可能还没退干净（或被别的进程占着端口）：等端口空出来，否则新实例会直接退出
    for (let i = 0; i < 20; i++) {
      if (!(await portOpen(PROXY_HOST, MIXED_PORT, 200))) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    if (await portOpen(PROXY_HOST, MIXED_PORT, 300)) {
      lastError = `端口 ${MIXED_PORT} 被其它进程占用，内置内核无法启动`;
      await refreshEndpoint(db);
      throw new Error(lastError);
    }
    if (!subscriptionUrl) {
      lastError = '';
      await refreshEndpoint(db);
      return { count: 0, note: '未配置订阅' };
    }
    const bin = findBinary();
    if (!bin) {
      lastError = '没有找到 mihomo 可执行文件（放到 tools/mihomo/mihomo.exe 或设置 ECHOSODA_MIHOMO_BIN）';
      await refreshEndpoint(db);
      throw new Error(lastError);
    }
    // 校验订阅链接非内网/回环地址，防止借订阅拉取探测本机服务
    await assertSafeExternalUrl(subscriptionUrl);
    // 订阅走**直连**：订阅链接通常在国内可达，且不该白烧代理流量
    const res = await directFetch(subscriptionUrl, {
      headers: { 'user-agent': 'clash-verge/v2.0 (EchoSoda)' },
      timeoutMs: 15_000,
    });
    if (!res.ok) throw new Error(`订阅拉取失败（HTTP ${res.status}）`);
    const text = await res.text();
    const parsed = parseSubscription(text);
    if (parsed.kind === 'nodes' && !parsed.count) throw new Error('订阅里没有解析出可用节点');

    mkdirSync(mihomoDir(), { recursive: true });
    writeFileSync(configPath(), buildConfig(parsed, subscriptionUrl), 'utf8');

    const logFile = join(mihomoDir(), 'mihomo.log');

    const spawnOnce = async (): Promise<boolean> => {
      const proc = spawnMihomo(bin, ['-d', mihomoDir(), '-f', configPath()], mihomoDir(), logFile);
      child = proc;
      startedAt = Date.now();
      proc.once('exit', (code) => {
        const expected = intentionalStops.has(proc);
        console.log(`[data-service] mihomo 退出（pid=${proc.pid} code=${code}${expected ? '，主动停止' : child === proc ? '' : '，已不是当前子进程'}）`);
        if (child === proc) child = null;
        if (!expected && code !== 0) {
          lastError = `mihomo 退出（code=${code}），常见原因是端口被占用或配置不合法（细节见 data/mihomo/mihomo.log）`;
          publishEvent({
            id: 'proxy-down',
            type: 'proxy.down',
            title: '代理不可用 · 仅国内音源',
            subtitle: lastError,
            tone: 'warning',
            ttl: 0,
            payload: { code },
          });
        }
        void refreshEndpoint(db);
      });
      proc.once('error', (err) => {
        lastError = `mihomo 启动失败：${err.message}`;
      });

      for (let i = 0; i < 40; i++) {
        if (proc.exitCode !== null) return false;
        if (await portOpen(PROXY_HOST, MIXED_PORT, 400)) return true;
        await new Promise((r) => setTimeout(r, 200));
      }
      return false;
    };

    let up = await spawnOnce();
    if (!up) {
      await stopChildAndWait();
      up = await spawnOnce();
    }
    if (!up) {
      lastError = lastError || 'mihomo 没能监听回环端口（端口被占用或配置校验失败，详见 data/mihomo/mihomo.log）';
      stopChild();
    } else {
      console.log(`[data-service] mihomo 已监听 ${PROXY_HOST}:${MIXED_PORT}（pid=${child?.pid ?? '-'}）`);
    }
    await refreshEndpoint(db);
    return { count: parsed.count, note: parsed.note };
  };
  const next = startMutex.then(run, run);
  startMutex = next.catch(() => undefined);
  return next;
}

/** 服务启动时调用：有订阅就拉起，没订阅但开了兜底就用系统代理 */
export async function bootstrapProxy(db: Db): Promise<void> {
  const cfg = readProxyConfig(db);
  // 没填订阅：内核不启动、代理端点不挂、也不做启动探测（用户口径：没填 URL 就不跑）
  if (!cfg.subscriptionUrl) {
    setProxyEndpoint(null);
    console.log('[data-service] 未配置订阅：内置代理不启动（需要代理请在设置里填订阅 URL）');
    return;
  }
  try {
    const r = await startWithSubscription(db, cfg.subscriptionUrl);
    console.log(`[data-service] mihomo 已拉起：${r.note}`);
  } catch (err) {
    console.warn('[data-service] mihomo 启动失败：', err instanceof Error ? err.message : String(err));
  }
  // 启动瞬间封面回填 / 本地索引在抢带宽，立刻探测几乎必然误报「全部失败」：
  // 等 15s 让启动期任务收尾再探测（规格书 5.3 的「服务启动时」仍然满足，只是延后一点）
  setTimeout(() => {
    void pingSources(db, { alert: false })
      .then((p) => console.log(`[data-service] 启动探测：直连=${p.directOk} 代理=${p.proxyOk}`))
      .catch(() => undefined);
  }, 15_000);
}

/** 进程退出清理：不留孤儿 mihomo（exit 阶段必须同步强杀） */
export function installExitCleanup(): void {
  process.on('exit', () => stopChild(true));
  process.on('SIGINT', () => stopChild(false));
  process.on('SIGTERM', () => stopChild(false));
}

/* ------------------------------ 探测与状态 ------------------------------ */

export interface ProxyProbe {
  directOk: boolean;
  proxyOk: boolean;
  activeNode: string;
  latencyMs: number | null;
  at: string;
  detail: string;
}

let lastProbe: ProxyProbe | null = null;

/** 国内直连探测：两个入口 × 3 次（启动期带宽被抢时单次失败不代表断网） */
async function directProbe(): Promise<boolean> {
  for (let round = 0; round < 3; round++) {
    for (const url of ['https://music.163.com/', 'https://www.baidu.com/']) {
      try {
        const r = await directFetch(url, { method: 'GET', timeoutMs: 8000 });
        const ok = r.status > 0 && r.status < 500;
        try {
          await r.body?.cancel();
        } catch {
          /* ignore */
        }
        if (ok) return true;
      } catch {
        /* 换下一个 */
      }
    }
    if (round < 2) await new Promise((r) => setTimeout(r, 2000));
  }
  return false;
}

/**
 * 手动/自动探测：国内直连 + 经代理的 YouTube Music 连通性。
 * `alert=false` 时只更新状态字段、不发告警（服务启动那种「还没出过任何故障」的场景不该先吓人）。
 */
export async function pingSources(db: Db, opts: { alert?: boolean } = {}): Promise<ProxyProbe> {
  const alert = opts.alert !== false;
  const cfg = readProxyConfig(db);
  // 没填订阅 URL：整套代理都不跑，这里只报「未配置」，不探测、不发告警
  if (!cfg.subscriptionUrl && !isRunning()) {
    setProxyEndpoint(null);
    const idle: ProxyProbe = {
      directOk: true,
      proxyOk: false,
      activeNode: '',
      latencyMs: null,
      at: new Date().toISOString(),
      detail: '未配置代理',
    };
    lastProbe = idle;
    return idle;
  }
  const ep = await refreshEndpoint(db);
  const directOk = await directProbe();

  let proxyOk = false;
  let latencyMs: number | null = null;
  let activeNode = '';
  if (ep) {
    const t0 = Date.now();
    try {
      const r = await proxyBuffer('https://music.youtube.com/generate_204', { method: 'GET', timeoutMs: 9000 });
      proxyOk = r.status === 204 || (r.status >= 200 && r.status < 400);
      latencyMs = Date.now() - t0;
    } catch {
      proxyOk = false;
    }
    if (ep.kind === 'mihomo') {
      try {
        const j = await loopbackJson<{ now?: string; history?: Array<{ delay?: number }> }>(
          `http://${PROXY_HOST}:${CONTROLLER_PORT}/proxies/AUTO`,
          4000,
          { authorization: `Bearer ${CONTROLLER_SECRET}` }
        );
        activeNode = j.now || '';
        const delays = (j.history || []).map((h) => Number(h.delay || 0)).filter((d) => d > 0);
        if (delays.length) latencyMs = Math.min(...delays);
      } catch {
        /* 控制面板没起来不算失败 */
      }
    } else {
      activeNode = '本机系统代理';
    }
  }

  // 系统代理兜底但当前端口不通：本机常见情况（同时开着 Clash for Windows 和 Verge，
  // 注册表写的是 A 的端口、真正能出海的却是 B）→ 挨个试常见端口，通了就记下来。
  if (ep && ep.kind === 'system' && !proxyOk) {
    const rotated = await rotateSystemProxy(db, ep);
    if (rotated) {
      try {
        const t1 = Date.now();
        const r2 = await proxyBuffer('https://music.youtube.com/generate_204', { timeoutMs: 8000 });
        proxyOk = r2.status === 204 || (r2.status >= 200 && r2.status < 400);
        latencyMs = Date.now() - t1;
      } catch {
        /* 还是不通就保持 false */
      }
      activeNode = '本机系统代理';
    }
  }

  const probe: ProxyProbe = {
    directOk,
    proxyOk,
    activeNode,
    latencyMs,
    at: new Date().toISOString(),
    detail: !ep ? '未配置代理' : proxyOk ? `${activeNode || '代理'} ${latencyMs ?? '-'}ms` : '代理节点不可用',
  };
  lastProbe = probe;

  // 分级告警（同步写进下游 SSE，前端再分发到左下角队列 + 顶栏提示）
  // alert=false（服务启动那一次）只记状态不发告警：还没出过任何真实故障，不该先弹红卡。
  if (alert) {
    if (!ep) {
      // 没配代理：只有国内直连也挂了才是「所有音源连接失败」；
      // 直连正常时发一条 proxy.ok 把历史误报清掉（前端会把两端告警一起移除）
      if (!directOk) {
        publishEvent({
          id: 'all-sources-down',
          type: 'proxy.all_down',
          title: '所有音源连接失败',
          subtitle: '重新检测 / 打开代理设置',
          tone: 'error',
          ttl: 0,
          payload: { ...probe },
        });
      } else {
        publishEvent({
          id: 'proxy-ok',
          type: 'proxy.ok',
          title: '国内直连正常',
          subtitle: '未配置代理 · 仅国内音源',
          tone: 'success',
          ttl: 3000,
          payload: { ...probe },
        });
      }
    } else if (!directOk && !proxyOk) {
      publishEvent({
        id: 'all-sources-down',
        type: 'proxy.all_down',
        title: '所有音源连接失败',
        subtitle: '重新检测 / 打开代理设置',
        tone: 'error',
        ttl: 0,
        payload: { ...probe },
      });
    } else if (!proxyOk && directOk) {
      publishEvent({
        id: 'proxy-down',
        type: 'proxy.down',
        title: '代理不可用 · 仅国内音源',
        subtitle: '英文 / 日韩会回落到 B 站',
        tone: 'warning',
        ttl: 0,
        payload: { ...probe },
      });
    } else {
      publishEvent({
        id: 'proxy-ok',
        type: 'proxy.ok',
        title: '音源连接正常',
        subtitle: probe.detail,
        tone: 'success',
        ttl: 3000,
        payload: { ...probe },
      });
    }
  }  return probe;
}

/* 连续解析失败 → 触发探测（规格书 5.3 的第三条触发时机） */
let resolveFailures = 0;
export function noteResolveFailure(db: Db): void {
  resolveFailures += 1;
  if (resolveFailures >= 2) {
    resolveFailures = 0;
    void pingSources(db).catch(() => undefined);
  }
}
export function noteResolveSuccess(): void {
  resolveFailures = 0;
}

export interface ProxyStatus {
  mode: 'mihomo' | 'system' | 'off' | 'missing-binary' | 'error';
  running: boolean;
  activeNode: string;
  latencyMs: number | null;
  directOk: boolean;
  proxyOk: boolean;
  error: string;
  endpoint: string;
  subscriptionUrl: string;
  nodeCount: number;
  startedAt: string | null;
}

export async function proxyStatus(db: Db): Promise<ProxyStatus> {
  const cfg = readProxyConfig(db);
  const bin = findBinary();
  await refreshEndpoint(db);
  const ep = getProxyEndpoint();
  const mode: ProxyStatus['mode'] = ep
    ? activeKind === 'mihomo'
      ? 'mihomo'
      : 'system'
    : !cfg.subscriptionUrl
      ? 'off'
      : !bin
        ? 'missing-binary'
        : lastError
          ? 'error'
          : 'off';
  return {
    mode,
    running: isRunning(),
    activeNode: lastProbe?.activeNode || '',
    latencyMs: lastProbe?.latencyMs ?? null,
    directOk: lastProbe?.directOk ?? false,
    proxyOk: lastProbe?.proxyOk ?? false,
    error: lastError,
    endpoint: ep ? `${ep.host}:${ep.port}` : '',
    subscriptionUrl: cfg.subscriptionUrl,
    nodeCount: parseSubscriptionSafe(configPath()).count,
    startedAt: startedAt ? new Date(startedAt).toISOString() : null,
  };
}

function parseSubscriptionSafe(cfgFile: string): ParsedSubscription {
  try {
    if (!existsSync(cfgFile)) return { kind: 'nodes', proxies: [], count: 0, note: '未生成配置' };
    const text = readFileSync(cfgFile, 'utf8');
    // 只统计 proxies: 段下的节点，避免把 proxy-groups 里的 AUTO 算成节点
    const section = text.split(/^proxy-groups:/m)[0] || '';
    const n = (section.match(/^ {2}- name:/gm) || []).length;
    return { kind: 'nodes', proxies: [], count: n, note: '' };
  } catch {
    return { kind: 'nodes', proxies: [], count: 0, note: '' };
  }
}

/** 供自检用：直接读最近一次探测结果，不发网络 */
export function lastProbeResult(): ProxyProbe | null {
  return lastProbe;
}
