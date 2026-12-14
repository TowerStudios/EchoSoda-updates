/**
 * 服务端事件推送（SSE /api/events）。
 *
 * 规格书要求「向前端推送状态更新」：解析换源进度、5GB 缓存溢出、代理不可用、登录失效
 * 这些是**后端先知道**的事实，前端只有订阅才能第一时间在左下角状态队列 + 顶栏提示里
 * 同步出来。轮询拿不到「换源到第几档了」这种瞬时进度。
 *
 * 事件形状刻意和前端 store/statusFeed 的条目对齐（id/title/tone/ttl），前端拿到就能直接 upsert。
 */
import type { ServerResponse } from 'node:http';

export type EventTone = 'neutral' | 'success' | 'warning' | 'error';

export interface ServerEvent {
  id: string;
  /** 事件类型：resolve.attempt / resolve.done / resolve.fail / cache.overflow / cache.cleared / proxy.down / proxy.ok / auth.expired */
  type: string;
  title: string;
  subtitle?: string;
  tone: EventTone;
  /** 毫秒；0 = 常驻（异常类） */
  ttl?: number;
  payload?: Record<string, unknown>;
  at: string;
}

const clients = new Map<ServerResponse, ReturnType<typeof setInterval>>();
const recent: ServerEvent[] = [];
const MAX_RECENT = 40;

/**
 * 「仍然成立的常驻告警」：只有这里的事件会在新页面连上来时重播。
 * 不然一个早已恢复的 all_down 会在每次刷新时诈尸（曾经就是这样，探针的空态断言直接翻车）。
 */
const standing = new Map<string, ServerEvent>();

/**
 * 只有这些类型才算「常驻告警」（会被重播给新页面）。
 * 进度类（resolve.attempt / resolve.done …）绝不能进这个集合：否则一次被打断的解析
 * 会变成新页面上永远擦不掉的「尝试备用源」，看着像还在解析。
 */
const STANDING_TYPES = new Set([
  'proxy.down',
  'proxy.all_down',
  'cache.overflow',
  'auth.expired',
  'auth.required',
  'resolve.relock',
]);

/** 某类事件把哪些常驻告警「解决掉」 */
const RESOLVES: Record<string, string[]> = {
  'proxy.ok': ['proxy-down', 'all-sources-down'],
  'proxy.down': ['all-sources-down'],
  'cache.cleared': ['cache-overflow'],
  'auth.ok': ['auth-netease-expired', 'auth-bilibili-expired', 'auth-required'],
};

function isTransient(ev: ServerEvent): boolean {
  return typeof ev.ttl === 'number' && ev.ttl > 0;
}

function write(res: ServerResponse, ev: ServerEvent): void {
  try {
    res.write(`id: ${Date.now()}\nevent: message\ndata: ${JSON.stringify(ev)}\n\n`);
  } catch {
    const t = clients.get(res);
    if (t) clearInterval(t);
    clients.delete(res);
  }
}

/** 广播一条事件，并在环形缓冲里留一份（新客户端连上来能补齐最近的上下文） */
export function publishEvent(ev: Omit<ServerEvent, 'at'> & { at?: string }): ServerEvent {
  const full: ServerEvent = { ...ev, at: ev.at || new Date().toISOString() };
  recent.push(full);
  if (recent.length > MAX_RECENT) recent.splice(0, recent.length - MAX_RECENT);

  // 维护「仍然成立」集合：常驻(tll=0)进、结果态(ttl>0)出、并处理显式解决关系
  const resolved = RESOLVES[full.type];
  if (resolved) for (const id of resolved) standing.delete(id);
  if (full.ttl === 0 && STANDING_TYPES.has(full.type)) standing.set(full.id, full);
  else if (isTransient(full)) standing.delete(full.id);

  for (const res of clients.keys()) write(res, full);
  return full;
}

export function recentEvents(): ServerEvent[] {
  return [...recent];
}

export function standingEvents(): ServerEvent[] {
  return [...standing.values()];
}

/** 把一条 HTTP 响应升级成 SSE 长连接（遵循调用方 CORS 白名单，不再开放通配符 *） */
export function attachEventsClient(res: ServerResponse, corsHeaders: Record<string, string> = {}): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    ...corsHeaders,
  });
  res.write(': connected\n\n');
  // 重连后只重播**当前仍然成立**的常驻告警（已恢复的不再诈尸）
  for (const ev of standing.values()) write(res, ev);
  const beat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(beat);
      clients.delete(res);
    }
  }, 25_000);
  if (typeof beat.unref === 'function') beat.unref();
  clients.set(res, beat);
  res.on('close', () => {
    clearInterval(beat);
    clients.delete(res);
  });
}

/** 优雅关停时主动断开全部 SSE 客户端，避免 server.close() 无限挂起 */
export function closeAllEventsClients(): void {
  for (const [res, beat] of clients.entries()) {
    clearInterval(beat);
    try {
      res.end();
    } catch {
      /* ignore */
    }
  }
  clients.clear();
}

export function clientCount(): number {
  return clients.size;
}
