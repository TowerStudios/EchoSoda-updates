/**
 * AI DJ 主播 HTTP / SSE 路由（/api/ai/*）。
 */
import { corsHeadersFor, HttpError, type Route } from './http.ts';
import type { SrvDeps } from './srv-deps.ts';
import {
  clearAiMessages,
  getAiConfigPublic,
  listAiMessages,
  runAiChatTurn,
  saveAiConfig,
  stopActiveAiTurn,
  testAiConfig,
  type PlaybackSnapshot,
} from './aidj.ts';

export function aidjRoutes({ db }: SrvDeps): Route[] {
  return [
    {
      method: 'GET',
      path: '/api/ai/config',
      handler: () => ({ ok: true, config: getAiConfigPublic() }),
    },
    {
      method: 'POST',
      path: '/api/ai/config',
      handler: (ctx) => {
        const b = ctx.body || {};
        try {
          const config = saveAiConfig({
            baseUrl: b.baseUrl !== undefined ? String(b.baseUrl) : undefined,
            apiKey: b.apiKey !== undefined ? String(b.apiKey) : undefined,
            clearKey: b.clearKey === true,
            model: b.model !== undefined ? String(b.model) : undefined,
            personaName: b.personaName !== undefined ? String(b.personaName) : undefined,
            consent: b.consent !== undefined ? Boolean(b.consent) : undefined,
            mode: b.mode !== undefined ? String(b.mode) : undefined,
          });
          return { ok: true, config };
        } catch (err) {
          throw new HttpError(400, err instanceof Error ? err.message : String(err));
        }
      },
    },
    {
      method: 'POST',
      path: '/api/ai/config/test',
      handler: async () => await testAiConfig(),
    },
    {
      method: 'GET',
      path: '/api/ai/messages',
      handler: (ctx) => {
        const limit = ctx.query.limit ? Number(ctx.query.limit) : 50;
        return { ok: true, messages: listAiMessages(db, Number.isFinite(limit) ? limit : 50) };
      },
    },
    {
      method: 'DELETE',
      path: '/api/ai/messages',
      handler: () => ({ ok: true, ...clearAiMessages(db) }),
    },
    {
      method: 'POST',
      path: '/api/ai/chat/stop',
      handler: () => ({ ok: true, stopped: stopActiveAiTurn() }),
    },
    {
      method: 'POST',
      path: '/api/ai/chat',
      handler: async (ctx) => {
        const b = ctx.body || {};
        const message = String(b.message || '').trim();
        if (!message) throw new HttpError(400, 'message 不能为空');
        const snapshot = (b.snapshot && typeof b.snapshot === 'object' ? b.snapshot : undefined) as
          | PlaybackSnapshot
          | undefined;

        const res = ctx.res;
        res.writeHead(200, {
          ...corsHeadersFor(ctx.req),
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });

        let closed = false;
        ctx.req.once('close', () => {
          closed = true;
        });

        const send = (event: string, data: unknown): void => {
          if (closed || res.writableEnded) return;
          try {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          } catch {
            closed = true;
          }
        };

        await runAiChatTurn(db, { message, snapshot }, (ev) => send(ev.event, ev.data));
        if (!res.writableEnded) res.end();
        return { __handled: true };
      },
    },
  ];
}
