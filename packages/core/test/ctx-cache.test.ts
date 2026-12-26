/**
 * Session → ctx cache (lib/ctx-cache.ts): hits, TTL cap, explicit invalidation in this process (logout, logout
 * everywhere, role change, MFA rotation, offboarding, org switch, policy change), invalidation from "another
 * process" through the pc_ctx triggers + LISTEN, race guard, and bypass while the LISTEN connection is down.
 */
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { auth, ctxCacheStats, disableCtxCache, enableCtxCache, members, orgs } from '../src/index';
import { sha256 } from '../src/lib/crypto';
import { ctxCacheGeneration, getCachedCtx, invalidateCtx, putCachedCtx } from '../src/lib/ctx-cache';
import {
  createSession,
  createTestDb,
  createUser,
  type SeededOrg,
  seedOrg,
  type TestDb,
  totpCode,
  userCtx,
} from '../src/testing';
import { expectCode } from './helpers/expect';

let t: TestDb;
let x: SeededOrg;
/** A second connection standing in for another web process (writes that never call invalidateCtx). */
let other: pg.Client;

beforeAll(async () => {
  t = await createTestDb();
  x = await seedOrg(t.db, { machines: true });
  other = new pg.Client({ connectionString: t.url });
  await other.connect();
});
afterAll(async () => {
  await disableCtxCache();
  await other?.end();
  await t?.drop();
});
beforeEach(async () => {
  await enableCtxCache(t.db, { ttlMs: 5_000 });
});
afterEach(async () => {
  await disableCtxCache();
});

const role = async (token: string) => {
  const c = await auth.ctxFromSession(t.db, token, '127.0.0.1');
  return c.actor.type === 'user' ? c.actor.role : null;
};
/** Polls until fn() stops throwing / returns truthy (notifications arrive asynchronously after commit). */
async function eventually(fn: () => Promise<boolean>, ms = 3_000): Promise<void> {
  const until = Date.now() + ms;
  for (;;) {
    if (await fn().catch(() => false)) return;
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe('ctx cache basics', () => {
  it('is off unless enabled: every call reads the database', async () => {
    await disableCtxCache();
    const token = await createSession(t.db, x.support.userId, { orgId: x.orgId });
    expect(await role(token)).toBe('support');
    await other.query("update users set name = 'Renamed Live' where id = $1", [x.support.userId]);
    const c = await auth.ctxFromSession(t.db, token, null);
    expect(c.actor.label).toBe('Renamed Live');
    expect(ctxCacheStats().size).toBe(0);
  });

  it('serves repeated lookups from memory, caps the TTL at 5 s and recomputes the network check per request', async () => {
    await enableCtxCache(t.db, { ttlMs: 60_000 });
    expect(ctxCacheStats().ttlMs).toBe(5_000);
    expect(ctxCacheStats().ready).toBe(true);
    const token = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    const a = await auth.ctxFromSession(t.db, token, '10.0.0.1');
    const hits = ctxCacheStats().hits;
    const b = await auth.ctxFromSession(t.db, token, '10.0.0.2');
    expect(ctxCacheStats().hits).toBe(hits + 1);
    expect(b.actor).toEqual(a.actor);
    expect(b.ip).toBe('10.0.0.2');
    expect(b).not.toBe(a);
    expect(b.network).toEqual({ from: 'anywhere', allowed: true });
  });

  it('never caches failures (signed out, pre-MFA, no org)', async () => {
    const pre = await createSession(t.db, x.member.userId, { orgId: x.orgId, mfaPassed: false });
    await expectCode(auth.ctxFromSession(t.db, pre, null), 'MFA_REQUIRED');
    const noOrg = await createSession(t.db, x.member.userId, { orgId: null });
    await expectCode(auth.ctxFromSession(t.db, noOrg, null), 'FORBIDDEN');
    expect(getCachedCtx(t.db, sha256(pre))).toBeNull();
    expect(getCachedCtx(t.db, sha256(noOrg))).toBeNull();
  });

  it('an entry never outlives the session, and a read that raced with an invalidation is not stored', () => {
    const base = {
      userId: 'usr_x',
      orgId: 'org_x',
      role: 'member' as const,
      label: 'X',
      netFrom: null,
      netCidrs: null,
      rotate: false,
    };
    putCachedCtx(t.db, { ...base, sid: 'expired', sessionExpiresAt: Date.now() - 1 }, ctxCacheGeneration());
    expect(getCachedCtx(t.db, 'expired')).toBeNull();
    const gen = ctxCacheGeneration();
    invalidateCtx({ userId: 'usr_someone_else' });
    putCachedCtx(t.db, { ...base, sid: 'raced', sessionExpiresAt: Date.now() + 60_000 }, gen);
    expect(getCachedCtx(t.db, 'raced')).toBeNull();
    putCachedCtx(t.db, { ...base, sid: 'fresh', sessionExpiresAt: Date.now() + 60_000 }, ctxCacheGeneration());
    expect(getCachedCtx(t.db, 'fresh')).not.toBeNull();
  });

  it('is bound to the database it was enabled for', async () => {
    const token = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    await auth.ctxFromSession(t.db, token, null);
    const otherDb = { ...t.db } as typeof t.db;
    expect(getCachedCtx(otherDb, sha256(token))).toBeNull();
  });
});

describe('explicit invalidation in this process', () => {
  it('logout kills the cached session immediately', async () => {
    const token = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    await auth.ctxFromSession(t.db, token, null);
    await auth.ctxFromSession(t.db, token, null);
    await auth.logout(t.db, token);
    await expectCode(auth.ctxFromSession(t.db, token, null), 'UNAUTHENTICATED');
  });

  it('sign out everywhere ends every cached session of the user', async () => {
    const u = await createUser(t.db, { name: 'Everywhere' });
    await t.db.execute(
      sql`insert into memberships (org_id, user_id, role, status) values (${x.orgId}, ${u.userId}, 'member', 'active')`,
    );
    const a = await createSession(t.db, u.userId, { orgId: x.orgId });
    const b = await createSession(t.db, u.userId, { orgId: x.orgId });
    await auth.ctxFromSession(t.db, a, null);
    await auth.ctxFromSession(t.db, b, null);
    await auth.logoutEverywhere(t.db, a);
    await expectCode(auth.ctxFromSession(t.db, a, null), 'UNAUTHENTICATED');
    await expectCode(auth.ctxFromSession(t.db, b, null), 'UNAUTHENTICATED');
  });

  it('a role change takes effect on the next request and flags the session for rotation', async () => {
    const u = await createUser(t.db, { name: 'Promote Me' });
    await t.db.execute(
      sql`insert into memberships (org_id, user_id, role, status) values (${x.orgId}, ${u.userId}, 'member', 'active')`,
    );
    const token = await createSession(t.db, u.userId, { orgId: x.orgId });
    expect(await role(token)).toBe('member');
    await members.updateMember(x.ctx.owner, u.userId, { role: 'admin' });
    const c = await auth.ctxFromSession(t.db, token, null);
    expect(c.actor.type === 'user' && c.actor.role).toBe('admin');
    expect(c.sessionRotationDue).toBe(true);
    // Rotation replaces the cached entry: the new id resolves, the old one keeps only its 60 s grace.
    const rotated = await auth.rotateSessionIfDue(t.db, token);
    expect(rotated?.sessionToken).toBeTruthy();
    const after = await auth.ctxFromSession(t.db, rotated?.sessionToken as string, null);
    expect(after.sessionRotationDue).toBeUndefined();
    const old = await auth.ctxFromSession(t.db, token, null);
    expect(old.sessionRotationDue).toBeUndefined();
    // Demotion is just as immediate.
    await members.updateMember(x.ctx.owner, u.userId, { role: 'member' });
    expect(await role(rotated?.sessionToken as string)).toBe('member');
  });

  it('MFA completion with rotation makes the pre-MFA token useless at once', async () => {
    const u = await createUser(t.db, { name: 'Mfa Rotate' });
    await t.db.execute(
      sql`insert into memberships (org_id, user_id, role, status) values (${x.orgId}, ${u.userId}, 'member', 'active')`,
    );
    const first = await createSession(t.db, u.userId, { orgId: x.orgId, mfaPassed: false });
    const { secret } = await auth.beginTotpSetup(t.db, u.userId);
    const c = await auth.confirmTotp(t.db, first, await totpCode(secret), { rotate: true });
    const token = c.sessionToken as string;
    expect(await role(token)).toBe('member');
    await expectCode(auth.ctxFromSession(t.db, first, null), 'UNAUTHENTICATED');
    // A later MFA verification on another session rotates that one; the cached old id is gone immediately.
    const pre = await createSession(t.db, u.userId, { orgId: x.orgId, mfaPassed: false });
    const v = await auth.verifyTotp(t.db, pre, await totpCode(secret, 1), { rotate: true });
    expect(await role(v.sessionToken as string)).toBe('member');
    await expectCode(auth.ctxFromSession(t.db, pre, null), 'UNAUTHENTICATED');
  });

  it('switching organisation rotates and the old id stops resolving', async () => {
    const y = await seedOrg(t.db);
    await t.db.execute(
      sql`insert into memberships (org_id, user_id, role, status) values (${y.orgId}, ${x.member2.userId}, 'support', 'active')`,
    );
    const token = await createSession(t.db, x.member2.userId, { orgId: x.orgId });
    expect(await role(token)).toBe('member');
    const r = await auth.switchOrg(t.db, token, y.orgId, { rotate: true });
    const c = await auth.ctxFromSession(t.db, r.sessionToken as string, null);
    expect(c.actor.type === 'user' && c.actor.orgId).toBe(y.orgId);
    await expectCode(auth.ctxFromSession(t.db, token, null), 'UNAUTHENTICATED');
  });

  it('offboarding ends the member’s cached sessions', async () => {
    const u = await createUser(t.db, { name: 'Leaving Soon' });
    await t.db.execute(
      sql`insert into memberships (org_id, user_id, role, status) values (${x.orgId}, ${u.userId}, 'member', 'active')`,
    );
    const token = await createSession(t.db, u.userId, { orgId: x.orgId });
    expect(await role(token)).toBe('member');
    await members.offboard(x.ctx.owner, u.userId, { machine: 'keep_off' });
    await expectCode(auth.ctxFromSession(t.db, token, null), 'UNAUTHENTICATED');
  });

  it('a network policy change applies to cached sessions right away', async () => {
    const token = await createSession(t.db, x.support.userId, { orgId: x.orgId });
    expect((await auth.ctxFromSession(t.db, token, '203.0.113.9')).network?.allowed).toBe(true);
    const owner = await userCtx(t.db, x.orgId, x.owner.userId);
    await orgs.updatePolicies(owner, { session: { from: 'office', officeCidrs: ['198.51.100.0/24'] } });
    const c = await auth.ctxFromSession(t.db, token, '203.0.113.9');
    expect(c.network).toEqual({ from: 'office', allowed: false });
    expect((await auth.ctxFromSession(t.db, token, '198.51.100.7')).network?.allowed).toBe(true);
    await orgs.updatePolicies(owner, { session: { from: 'anywhere', officeCidrs: [] } });
  });
});

describe('invalidation from other processes (NOTIFY pc_ctx)', () => {
  it('a session deleted elsewhere stops resolving within moments', async () => {
    const token = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    await auth.ctxFromSession(t.db, token, null);
    await other.query('delete from sessions where id = $1', [sha256(token)]);
    await eventually(async () => {
      try {
        await auth.ctxFromSession(t.db, token, null);
        return false;
      } catch (e) {
        return (e as { code?: string }).code === 'UNAUTHENTICATED';
      }
    });
  });

  it('role and status changes made elsewhere reach the cached context', async () => {
    const u = await createUser(t.db, { name: 'Remote Change' });
    await t.db.execute(
      sql`insert into memberships (org_id, user_id, role, status) values (${x.orgId}, ${u.userId}, 'member', 'active')`,
    );
    const token = await createSession(t.db, u.userId, { orgId: x.orgId });
    expect(await role(token)).toBe('member');
    await other.query("update memberships set role = 'support' where org_id = $1 and user_id = $2", [
      x.orgId,
      u.userId,
    ]);
    await eventually(async () => (await role(token)) === 'support');
    await other.query("update memberships set status = 'suspended' where org_id = $1 and user_id = $2", [
      x.orgId,
      u.userId,
    ]);
    await eventually(async () => {
      try {
        await auth.ctxFromSession(t.db, token, null);
        return false;
      } catch (e) {
        return (e as { code?: string }).code === 'FORBIDDEN';
      }
    });
  });

  it('an org deleted elsewhere drops its members’ contexts', async () => {
    const y = await seedOrg(t.db);
    const token = await createSession(t.db, y.member.userId, { orgId: y.orgId });
    expect(await role(token)).toBe('member');
    await other.query('update orgs set deleted_at = now() where id = $1', [y.orgId]);
    await eventually(async () => {
      try {
        await auth.ctxFromSession(t.db, token, null);
        return false;
      } catch (e) {
        return (e as { code?: string }).code === 'FORBIDDEN';
      }
    });
  });

  it('unrelated writes (last seen, other policies) do not notify', async () => {
    const before = ctxCacheStats().notifications;
    await other.query('update memberships set last_seen_at = now() where org_id = $1', [x.orgId]);
    await other.query(`update orgs set settings = jsonb_set(settings, '{ai,employeeAttach}', 'false') where id = $1`, [
      x.orgId,
    ]);
    await new Promise((r) => setTimeout(r, 200));
    expect(ctxCacheStats().notifications).toBe(before);
  });

  it('bypasses the cache while the LISTEN connection is down and recovers on reconnect', async () => {
    const token = await createSession(t.db, x.admin.userId, { orgId: x.orgId });
    expect(await role(token)).toBe('admin');
    await other.query(
      "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'pc-ctx-cache' and datname = current_database()",
    );
    await eventually(async () => !ctxCacheStats().ready, 2_000);
    // While down: live reads (no hits, nothing stored).
    const hits = ctxCacheStats().hits;
    expect(await role(token)).toBe('admin');
    expect(await role(token)).toBe('admin');
    expect(ctxCacheStats().hits).toBe(hits);
    expect(ctxCacheStats().size).toBe(0);
    await eventually(async () => ctxCacheStats().ready, 5_000);
    await role(token);
    await role(token);
    expect(ctxCacheStats().hits).toBeGreaterThan(hits);
  });
});
