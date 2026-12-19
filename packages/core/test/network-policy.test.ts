import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, machines, orgs } from '../src/index';
import { cidrContains, ipInCidrs, isPrivateIp, normalizeCidr, parseCidr, parseIp } from '../src/lib/cidr';
import { auditRows, createSession, createTestDb, type SeededOrg, seedOrg, type TestDb } from '../src/testing';
import { expectAppError } from './helpers/expect';

let t: TestDb;
let x: SeededOrg;
beforeAll(async () => {
  t = await createTestDb();
  x = await seedOrg(t.db, { machines: true, agents: true });
});
afterAll(async () => {
  await t?.drop();
});

describe('CIDR helpers', () => {
  it('parses and canonicalises IPv4 / IPv6 / mapped addresses', () => {
    expect(normalizeCidr('10.1.2.3/8')).toBe('10.0.0.0/8');
    expect(normalizeCidr(' 203.0.113.7 ')).toBe('203.0.113.7/32');
    expect(normalizeCidr('2001:DB8:0:0::1/32')).toBe('2001:db8::/32');
    expect(normalizeCidr('2001:0db8:0000:0000:0000:ff00:0042:8329')).toBe('2001:db8::ff00:42:8329/128');
    expect(normalizeCidr('::ffff:192.168.0.0/112')).toBe('192.168.0.0/16');
    expect(normalizeCidr('::/0')).toBe('::/0');
    expect(normalizeCidr('0.0.0.0/0')).toBe('0.0.0.0/0');
    for (const bad of [
      '10.0.0.0/33',
      '1.2.3',
      '256.1.1.1',
      'abc',
      '1::2::3',
      '::1/129',
      '10.0.0.0/-1',
      'fe80::1%eth0',
      '',
    ]) {
      expect(normalizeCidr(bad), bad).toBeNull();
    }
    expect(parseIp('[2001:db8::1]')).toEqual({ v: 6, n: parseIp('2001:db8::1')?.n });
    expect(parseIp('fe80::1%eth0')?.v).toBe(6);
    expect(parseIp('::ffff:10.0.0.1')).toEqual({ v: 4, n: parseIp('10.0.0.1')?.n });
  });

  it('matches addresses against networks', () => {
    const office = ['203.0.113.0/24', '2001:db8:abcd::/48'];
    expect(ipInCidrs('203.0.113.200', office)).toBe(true);
    expect(ipInCidrs('::ffff:203.0.113.9', office)).toBe(true);
    expect(ipInCidrs('203.0.114.1', office)).toBe(false);
    expect(ipInCidrs('2001:db8:abcd:12::5', office)).toBe(true);
    expect(ipInCidrs('2001:db8:abce::5', office)).toBe(false);
    expect(ipInCidrs(null, ['0.0.0.0/0'])).toBe(false);
    expect(ipInCidrs('not-an-ip', ['0.0.0.0/0'])).toBe(false);
    expect(ipInCidrs('8.8.8.8', ['0.0.0.0/0'])).toBe(true);
    expect(ipInCidrs('8.8.8.8', ['::/0'])).toBe(false); // families never cross
    const c = parseCidr('10.0.0.0/8');
    expect(c && cidrContains(c, parseIp('10.255.255.255') as never)).toBe(true);
    expect(isPrivateIp('10.1.1.1')).toBe(true);
    expect(isPrivateIp('169.254.169.254')).toBe(true);
    expect(isPrivateIp('fd00::1')).toBe(true);
    expect(isPrivateIp('8.8.8.8')).toBe(false);
    expect(isPrivateIp('2606:4700::1111')).toBe(false);
  });
});

describe('session.officeCidrs policy', () => {
  it('defaults to [] and validates + canonicalises entries', async () => {
    expect((await orgs.getOrg(x.ctx.owner)).policies.session.officeCidrs).toEqual([]);
    const p = await orgs.updatePolicies(x.ctx.owner, {
      session: { officeCidrs: ['203.0.113.9/24', '203.0.113.0/24', '2001:db8::1/48'] },
    });
    expect(p.session.officeCidrs).toEqual(['203.0.113.0/24', '2001:db8::/48']);
    await expectAppError(
      orgs.updatePolicies(x.ctx.owner, { session: { officeCidrs: ['10.0.0.0/8', 'office wifi'] } }),
      'VALIDATION',
      { reason: 'invalid_cidr' },
    );
    await expectAppError(
      orgs.updatePolicies(x.ctx.owner, {
        session: { officeCidrs: Array.from({ length: 101 }, (_, i) => `10.0.${i}.0/24`) },
      }),
      'VALIDATION',
      { reason: 'too_many_cidrs' },
    );
    await expectAppError(orgs.updatePolicies(x.ctx.support, { session: { officeCidrs: [] } }), 'FORBIDDEN');
  });

  it('refuses to restrict to the office without office networks', async () => {
    await orgs.updatePolicies(x.ctx.owner, { session: { officeCidrs: [] } });
    await expectAppError(orgs.updatePolicies(x.ctx.owner, { session: { from: 'office' } }), 'VALIDATION', {
      reason: 'office_cidrs_required',
    });
    const p = await orgs.updatePolicies(x.ctx.owner, {
      session: { from: 'office_vpn', officeCidrs: ['203.0.113.0/24'] },
    });
    expect(p.session).toMatchObject({ from: 'office_vpn', officeCidrs: ['203.0.113.0/24'] });
    await expectAppError(orgs.updatePolicies(x.ctx.owner, { session: { officeCidrs: [] } }), 'VALIDATION', {
      reason: 'office_cidrs_required',
    });
  });
});

describe('desktop access is limited to office networks', () => {
  const inside = '203.0.113.50';
  const outside = '198.51.100.7';

  it('members open their machine only from the office (POLICY reason=network, audited as blocked)', async () => {
    await orgs.updatePolicies(x.ctx.owner, {
      session: { from: 'office', officeCidrs: ['203.0.113.0/24', '2001:db8::/32'] },
    });
    const memberMachine = x.machineIds.member as string;
    await expectAppError(machines.grantDesktop({ ...x.ctx.member, ip: outside }, memberMachine), 'POLICY', {
      reason: 'network',
      from: 'office',
    });
    await expectAppError(machines.grantDesktop({ ...x.ctx.member, ip: null }, memberMachine), 'POLICY', {
      reason: 'network',
    });
    const ok = await machines.grantDesktop({ ...x.ctx.member, ip: inside }, memberMachine);
    expect(ok.mode).toBe('use');
    const v6 = await machines.grantDesktop({ ...x.ctx.member, ip: '2001:db8::77' }, memberMachine);
    expect(v6.mode).toBe('use');
    const blocked = (await auditRows(t.db, x.orgId, 'desktop.open')).filter((a) => a.result === 'blocked');
    expect(blocked.length).toBe(2);
    expect(blocked[0]).toMatchObject({ targetId: memberMachine, meta: { reason: 'network', from: 'office' } });
  });

  it('applies to owners/admins too, but never locks them out of settings or the console', async () => {
    const outsideOwner = { ...x.ctx.owner, ip: outside };
    await expectAppError(machines.grantDesktop(outsideOwner, x.machineIds.owner as string), 'POLICY', {
      reason: 'network',
    });
    // Console + settings stay reachable from anywhere: the owner can widen the policy.
    const list = await machines.listMachines(outsideOwner, {});
    expect(list.total).toBeGreaterThan(0);
    const p = await orgs.updatePolicies(outsideOwner, {
      session: { officeCidrs: ['203.0.113.0/24', `${outside}/32`] },
    });
    expect(p.session.officeCidrs).toContain('198.51.100.7/32');
    expect((await machines.grantDesktop(outsideOwner, x.machineIds.owner as string)).mode).toBe('use');
  });

  it('does not reveal machine existence to blocked callers and is lifted by from=anywhere', async () => {
    await expectAppError(machines.grantDesktop({ ...x.ctx.member, ip: '192.0.2.1' }, 'mch_doesnotexist'), 'POLICY', {
      reason: 'network',
    });
    await orgs.updatePolicies(x.ctx.owner, { session: { from: 'anywhere' } });
    expect(
      (await machines.grantDesktop({ ...x.ctx.member, ip: '192.0.2.1' }, x.machineIds.member as string)).mode,
    ).toBe('use');
  });

  it('ctxFromSession reports the network status for the request IP', async () => {
    await orgs.updatePolicies(x.ctx.owner, { session: { from: 'office', officeCidrs: ['203.0.113.0/24'] } });
    const sid = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    expect((await auth.ctxFromSession(t.db, sid, inside)).network).toEqual({ from: 'office', allowed: true });
    expect((await auth.ctxFromSession(t.db, sid, outside)).network).toEqual({ from: 'office', allowed: false });
    await orgs.updatePolicies(x.ctx.owner, { session: { from: 'anywhere' } });
    expect((await auth.ctxFromSession(t.db, sid, outside)).network).toEqual({ from: 'anywhere', allowed: true });
    // Policies written before officeCidrs existed still read fine (merged defaults).
    await t.db.execute(sql`update orgs set settings = settings #- '{session,officeCidrs}' where id = ${x.orgId}`);
    expect((await orgs.getOrg(x.ctx.owner)).policies.session.officeCidrs).toEqual([]);
  });
});
