import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, hosts, members, orgs } from '../src/index';
import { safeEqual, sha256 } from '../src/lib/crypto';
import { one, rows } from '../src/lib/sql';
import {
  auditRows,
  createSession,
  createTestDb,
  createUser,
  type SeededOrg,
  seedOrg,
  type TestDb,
  totpCode,
} from '../src/testing';
import { expectAppError, expectCode } from './helpers/expect';

let t: TestDb;
let x: SeededOrg;
beforeAll(async () => {
  t = await createTestDb();
  x = await seedOrg(t.db, { machines: true });
});
afterAll(async () => {
  await t?.drop();
});

async function enrolledUser(name: string) {
  const u = await createUser(t.db, { name });
  const pre = await createSession(t.db, u.userId, { mfaPassed: false });
  const { secret } = await auth.beginTotpSetup(t.db, u.userId);
  await auth.confirmTotp(t.db, pre, await totpCode(secret));
  return { ...u, secret };
}

describe('session id rotation', () => {
  it('MFA completion with { rotate } replaces the session id atomically', async () => {
    const u = await enrolledUser('Rotate Me');
    const pre = await createSession(t.db, u.userId, { mfaPassed: false });
    const r = await auth.verifyTotp(t.db, pre, await totpCode(u.secret, 1), { rotate: true });
    expect(r.ok).toBe(true);
    expect(r.sessionToken).toBeTruthy();
    expect(r.sessionToken).not.toBe(pre);
    expect(await auth.getSession(t.db, pre)).toBeNull();
    expect(await auth.getSession(t.db, r.sessionToken as string)).toMatchObject({ userId: u.userId, mfaPassed: true });
    // Without the option the contract is unchanged (same token, no sessionToken field).
    const pre2 = await createSession(t.db, u.userId, { mfaPassed: false });
    await t.db.execute(sql`update totp_secrets set last_step = 0 where user_id = ${u.userId}`); // allow a reused step
    expect(await auth.verifyTotp(t.db, pre2, await totpCode(u.secret))).toEqual({ ok: true });
    expect(await auth.getSession(t.db, pre2)).toMatchObject({ mfaPassed: true });
  });

  it('recovery codes and TOTP confirmation rotate too', async () => {
    const u = await createUser(t.db, { name: 'Confirm Rotate' });
    const pre = await createSession(t.db, u.userId, { mfaPassed: false });
    const { secret } = await auth.beginTotpSetup(t.db, u.userId);
    const c = await auth.confirmTotp(t.db, pre, await totpCode(secret), { rotate: true });
    expect(c.recoveryCodes).toHaveLength(10);
    expect(await auth.getSession(t.db, pre)).toBeNull();
    expect(await auth.getSession(t.db, c.sessionToken as string)).toMatchObject({ mfaPassed: true });
    const pre2 = await createSession(t.db, u.userId, { mfaPassed: false });
    const r = await auth.useRecoveryCode(t.db, pre2, c.recoveryCodes[0] as string, { rotate: true });
    expect(await auth.getSession(t.db, pre2)).toBeNull();
    expect(await auth.getSession(t.db, r.sessionToken as string)).toMatchObject({ mfaPassed: true });
  });

  it('switchOrg with { rotate } issues a new id; rotateSession works standalone', async () => {
    const other = await seedOrg(t.db);
    await t.db.execute(
      sql`insert into memberships (org_id, user_id, role, status) values (${other.orgId}, ${x.admin.userId}, 'member', 'active')`,
    );
    const sid = await createSession(t.db, x.admin.userId, { orgId: x.orgId });
    const { sessionToken } = await auth.switchOrg(t.db, sid, other.orgId, { rotate: true });
    expect(sessionToken).toBeTruthy();
    expect(await auth.getSession(t.db, sid)).toBeNull();
    expect((await auth.getSession(t.db, sessionToken as string))?.orgId).toBe(other.orgId);
    const again = await auth.rotateSession(t.db, sessionToken as string);
    expect(await auth.getSession(t.db, sessionToken as string)).toBeNull();
    expect(await auth.getSession(t.db, again.sessionToken)).toMatchObject({ orgId: other.orgId });
    await expectCode(auth.rotateSession(t.db, 'nope'), 'UNAUTHENTICATED');
  });

  it('a role change flags the member sessions; the next request rotates with a short grace window', async () => {
    const sid = await createSession(t.db, x.member2.userId, { orgId: x.orgId });
    const ctx0 = await auth.ctxFromSession(t.db, sid);
    expect(ctx0.sessionRotationDue).toBeUndefined();
    expect(await auth.rotateSessionIfDue(t.db, sid)).toBeNull(); // nothing due

    await members.updateMember(x.ctx.admin, x.member2.userId, { role: 'support' });
    const ctx1 = await auth.ctxFromSession(t.db, sid);
    expect(ctx1.sessionRotationDue).toBe(true);
    expect(ctx1.actor).toMatchObject({ role: 'support' }); // privileges come from the DB on every request

    // Two parallel requests: exactly one rotates.
    const [a, b] = await Promise.all([auth.rotateSessionIfDue(t.db, sid), auth.rotateSessionIfDue(t.db, sid)]);
    const winners = [a, b].filter(Boolean);
    expect(winners).toHaveLength(1);
    const fresh = (winners[0] as { sessionToken: string }).sessionToken;
    const newCtx = await auth.ctxFromSession(t.db, fresh);
    expect(newCtx.sessionRotationDue).toBeUndefined();
    // The old id still works during the grace window, without asking for another rotation…
    const oldCtx = await auth.ctxFromSession(t.db, sid);
    expect(oldCtx.sessionRotationDue).toBeUndefined();
    const oldRow = await one<{ expiresAt: Date }>(
      t.db,
      sql`select expires_at as "expiresAt" from sessions where id = ${sha256(sid)}`,
    );
    expect((oldRow?.expiresAt.getTime() ?? 0) - Date.now()).toBeLessThanOrEqual(61_000);
    const newRow = await one<{ expiresAt: Date }>(
      t.db,
      sql`select expires_at as "expiresAt" from sessions where id = ${sha256(fresh)}`,
    );
    expect((newRow?.expiresAt.getTime() ?? 0) - Date.now()).toBeGreaterThan(3_600_000);
    // …and is gone once the window passes.
    await t.db.execute(sql`update sessions set expires_at = now() - interval '1 second' where id = ${sha256(sid)}`);
    await expectCode(auth.ctxFromSession(t.db, sid), 'UNAUTHENTICATED');
    expect((await auth.ctxFromSession(t.db, fresh)).actor).toMatchObject({ role: 'support' });
  });

  it('ownership transfer flags both parties', async () => {
    const o = await seedOrg(t.db);
    const ownerSid = await createSession(t.db, o.owner.userId, { orgId: o.orgId });
    const adminSid = await createSession(t.db, o.admin.userId, { orgId: o.orgId });
    await orgs.transferOwnership(o.ctx.owner, o.admin.userId);
    expect((await auth.ctxFromSession(t.db, ownerSid)).sessionRotationDue).toBe(true);
    expect((await auth.ctxFromSession(t.db, adminSid)).sessionRotationDue).toBe(true);
  });
});

describe('session lifetime', () => {
  it('expired sessions are rejected everywhere', async () => {
    const sid = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    await t.db.execute(sql`update sessions set expires_at = now() - interval '1 second' where id = ${sha256(sid)}`);
    expect(await auth.getSession(t.db, sid)).toBeNull();
    await expectCode(auth.ctxFromSession(t.db, sid), 'UNAUTHENTICATED');
    await expectCode(auth.whoami(t.db, sid), 'UNAUTHENTICATED');
  });

  it('pre-MFA sessions last 15 minutes and cannot reach tenant data', async () => {
    const u = await enrolledUser('Pre MFA');
    await t.db.execute(sql`insert into memberships (org_id, user_id, role) values (${x.orgId}, ${u.userId}, 'member')`);
    await auth.requestEmailCode(t.db, { email: u.email, purpose: 'login' });
    const code = await one<{ meta: { code: string } }>(
      t.db,
      sql`select meta from outbox where "to" = ${u.email} order by created_at desc limit 1`,
    );
    const v = await auth.verifyEmailCode(t.db, { email: u.email, code: code?.meta.code as string });
    const s = await auth.getSession(t.db, v.sessionToken);
    expect(s?.mfaPassed).toBe(false);
    expect((s?.expiresAt.getTime() ?? 0) - Date.now()).toBeLessThanOrEqual(15 * 60_000 + 1000);
    await expectCode(auth.ctxFromSession(t.db, v.sessionToken), 'MFA_REQUIRED');
  });

  it('logoutEverywhere ends every session of the user in every org (audited)', async () => {
    const u = await enrolledUser('Many Devices');
    await t.db.execute(sql`insert into memberships (org_id, user_id, role) values (${x.orgId}, ${u.userId}, 'member')`);
    const s1 = await createSession(t.db, u.userId, { orgId: x.orgId });
    const s2 = await createSession(t.db, u.userId, { orgId: null });
    const s3 = await createSession(t.db, u.userId, { orgId: x.orgId, mfaPassed: false });
    const keep = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    // 3 sessions here + the one used to enrol the authenticator.
    expect(await auth.logoutEverywhere(t.db, s1)).toEqual({ ended: 4 });
    for (const s of [s1, s2, s3]) expect(await auth.getSession(t.db, s)).toBeNull();
    expect(await auth.getSession(t.db, keep)).not.toBeNull();
    expect((await auditRows(t.db, x.orgId, 'auth.logout_all')).at(-1)).toMatchObject({
      actorId: u.userId,
      meta: { ended: 4 },
    });
    await expectCode(auth.logoutEverywhere(t.db, s1), 'UNAUTHENTICATED');
  });

  it('purgeExpired removes expired SSO states and old delivered mail', async () => {
    await t.db.execute(
      sql`insert into outbox (id, "to", subject, body, sent_at, created_at) values ('out_old_sent', 'a@b.c', 's', 'b', now() - interval '31 days', now() - interval '31 days')`,
    );
    await auth.purgeExpired(t.db);
    expect(await one(t.db, sql`select 1 as ok from outbox where id = 'out_old_sent'`)).toBeUndefined();
  });
});

describe('constant-time comparisons', () => {
  it('safeEqual compares correctly for equal, different and different-length inputs', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
    expect(safeEqual('', '')).toBe(true);
    expect(safeEqual('ü', 'u')).toBe(false);
  });

  it('no secret / hash / token is compared with === or !== in core sources', () => {
    const root = join(__dirname, '..', 'src');
    const files: string[] = [];
    const walk = (d: string) => {
      for (const f of readdirSync(d)) {
        const p = join(d, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith('.ts') && !p.endsWith('testing-oidc.ts') && !p.endsWith('testing.ts')) files.push(p);
      }
    };
    walk(root);
    const risky =
      /\b\w*(hash|Hash|secret|Secret|token|Token|digest|Digest|code_?[hH]ash|nonce|Nonce)\w*\s*[!=]==\s*\w*(hash|Hash|secret|Secret|token|Token|digest|Digest)\w*/;
    const offenders: string[] = [];
    for (const f of files) {
      readFileSync(f, 'utf8')
        .split('\n')
        .forEach((line, i) => {
          if (risky.test(line) && !/typeof|\.length|=== null|=== undefined/.test(line))
            offenders.push(`${f}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(offenders).toEqual([]);
  });
});

describe('hosts.updateCapacity (host agent hello)', () => {
  it('stores hardware changes and audits host.capacity_change only when values change', async () => {
    const hostId = x.hostIds[0] as string;
    const cur = await one<{
      cpuCores: number;
      ramMb: number;
      diskGb: number;
      diskUsedGb: number;
      os: string;
      agentVersion: string;
    }>(
      t.db,
      sql`select cpu_cores as "cpuCores", ram_mb as "ramMb", disk_gb as "diskGb", disk_used_gb as "diskUsedGb", os, agent_version as "agentVersion" from hosts where id = ${hostId}`,
    );
    if (!cur) throw new Error('host missing');
    const same = await hosts.updateCapacity(t.db, hostId, cur);
    expect(same).toEqual({ changed: [] });
    // Disk usage alone is stored but never audited.
    expect(await hosts.updateCapacity(t.db, hostId, { ...cur, diskUsedGb: cur.diskUsedGb + 5 })).toEqual({
      changed: [],
    });
    expect(await auditRows(t.db, x.orgId, 'host.capacity_change')).toHaveLength(0);
    const r = await hosts.updateCapacity(t.db, hostId, {
      ...cur,
      diskUsedGb: cur.diskUsedGb + 5,
      ramMb: cur.ramMb * 2,
      cpuCores: cur.cpuCores + 8,
      agentVersion: '2.5.0',
    });
    expect(r.changed.sort()).toEqual(['agentVersion', 'cpuCores', 'ramMb']);
    const h = await hosts.getHost(x.ctx.owner, hostId);
    expect(h).toMatchObject({
      ramMb: cur.ramMb * 2,
      cpuCores: cur.cpuCores + 8,
      agentVersion: '2.5.0',
      diskUsedGb: cur.diskUsedGb + 5,
    });
    const a = await auditRows(t.db, x.orgId, 'host.capacity_change');
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({
      actorType: 'host',
      actorId: hostId,
      result: 'ok',
      meta: {
        changes: {
          ramMb: { from: cur.ramMb, to: cur.ramMb * 2 },
          agentVersion: { from: cur.agentVersion, to: '2.5.0' },
        },
      },
    });
    // os/agentVersion are optional: omitted means unchanged.
    expect(
      await hosts.updateCapacity(t.db, hostId, {
        cpuCores: cur.cpuCores + 8,
        ramMb: cur.ramMb * 2,
        diskGb: cur.diskGb,
        diskUsedGb: 1,
      }),
    ).toEqual({ changed: [] });
  });

  it('flags RAM below what machines already use (warn) and validates input', async () => {
    const hostId = x.hostIds[0] as string;
    const r = await hosts.updateCapacity(t.db, hostId, { cpuCores: 4, ramMb: 1024, diskGb: 500, diskUsedGb: 10 });
    expect(r.changed).toContain('ramMb');
    const last = (await auditRows(t.db, x.orgId, 'host.capacity_change')).at(-1);
    expect(last).toMatchObject({ result: 'warn', meta: { overcommitted: true } });
    await expectCode(
      hosts.updateCapacity(t.db, 'hst_missing', { cpuCores: 1, ramMb: 1, diskGb: 1, diskUsedGb: 0 }),
      'NOT_FOUND',
    );
    await expectAppError(
      hosts.updateCapacity(t.db, hostId, { cpuCores: -1, ramMb: 1, diskGb: 1, diskUsedGb: 0 }),
      'VALIDATION',
    );
    const ok = await rows(t.db, sql`select 1 from hosts where id = ${hostId}`);
    expect(ok).toHaveLength(1);
  });
});
