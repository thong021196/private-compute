import { getDb } from '@pc/core';

/** Liveness + database check (used by docker-compose healthchecks and load tests). */
export async function GET(req: Request): Promise<Response> {
  const started = Date.now();
  const headers = { 'cache-control': 'no-store' };
  try {
    await getDb().$client.query('select 1');
    return Response.json(
      { ok: true, db: 'ok', latencyMs: Date.now() - started, path: new URL(req.url).pathname },
      { headers },
    );
  } catch {
    return Response.json({ ok: false, db: 'down' }, { status: 503, headers });
  }
}
