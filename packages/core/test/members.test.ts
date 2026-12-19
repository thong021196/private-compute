import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { auth, machines, members } from '../src/index';
import { one, rows } from '../src/lib/sql';
import {
  addMember,
  auditRows,
  createAgentRow,
  createMachine,
  createSession,
  createTestDb,
  createUser,
  latestOutbox,
  type SeededOrg,
  seedOrg,
  type TestDb,
  userCtx,
} from '../src/testing';
import { expectCode } from './helpers/expect';

let t: TestDb;
let o: SeededOrg;
let other: SeededOrg;
beforeAll(async () => {
  t = await createTestDb();
  o = await seedOrg(t.db, { machines: true, agents: true, extraMembers: 4 });
  other = await seedOrg(t.db);
});
afterAll(async () => {
  await t?.drop();
});

describe('listMembers / getMember', () => {
  it('lists with DTO fields, filters, diacritic-insensitive search and keyset pagination', async () => {
    const all = await members.listMembers(o.ctx.admin, { limit: 100 });
    expect(all.total).toBe(9);
    const lan = all.items.find((m) => m.name === 'Trần Lan');
    expect(lan).toMatchObject({ role: 'member', status: 'active', machineCount: 1, mfa: 'none', groups: [] });
    expect((await members.listMembers(o.ctx.admin, { q: 'tran lan' })).items.map((m) => m.name)).toEqual(['Trần Lan']);
    expect((await members.listMembers(o.ctx.admin, { q: 'TRẦN' })).items.map((m) => m.name)).toEqual(['Trần Lan']);
    expect((await members.listMembers(o.ctx.admin, { role: 'admin_any' })).items.map((m) => m.role).sort()).toEqual([
      'admin',
      'owner',
    ]);
    expect((await members.listMembers(o.ctx.admin, { role: 'support' })).total).toBe(1);
    expect((await members.listMembers(o.ctx.admin, { q: '100%_' })).total).toBe(0);
    // Keyset pages cover everything exactly once.
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof members.listMembers>> = await members.listMembers(o.ctx.support, {
        limit: 4,
        cursor,
      });
      seen.push(...page.items.map((m) => m.userId));
      cursor = page.nextCursor;
    } while (cursor);
    expect(new Set(seen).size).toBe(9);
    expect(seen).toHaveLength(9);
    await expectCode(members.listMembers(o.ctx.admin, { cursor: 'garbage' }), 'VALIDATION');
    await expectCode(members.listMembers(o.ctx.member, {}), 'FORBIDDEN');
  });

  it('getMember: staff any, member only self, other org NOT_FOUND', async () => {
    expect((await members.getMember(o.ctx.support, o.member.userId)).email).toBe(o.member.email);
    expect((await members.getMember(o.ctx.member, o.member.userId)).userId).toBe(o.member.userId);
    await expectCode(members.getMember(o.ctx.member, o.member2.userId), 'NOT_FOUND');
    await expectCode(members.getMember(o.ctx.admin, other.member.userId), 'NOT_FOUND');
  });
});

describe('invites', () => {
  it('invites new + existing users, skips members, sends email, audits; RBAC', async () => {
    const existing = await createUser(t.db, { name: 'Existing Person' });
    const r = await members.invite(o.ctx.admin, {
      emails: ['New.Person@Example.test', existing.email, o.member.email, 'new.person@example.test'],
      role: 'member',
    });
    expect(r).toEqual({ invited: 2, skipped: [o.member.email] });
    const m = await one<{ status: string; role: string }>(
      t.db,
      sql`select m.status, m.role from memberships m join users u on u.id = m.user_id where m.org_id = ${o.orgId} and u.email = 'new.person@example.test'`,
    );
    expect(m).toEqual({ status: 'invited', role: 'member' });
    const mail = await latestOutbox(t.db, 'new.person@example.test', 'invite');
    expect(mail?.body).toContain('/vi/invite/');
    expect(mail?.meta.token).toBeTruthy();
    expect((await auditRows(t.db, o.orgId, 'member.invite')).length).toBe(2);
    await expectCode(members.invite(o.ctx.admin, { emails: ['x@example.test'], role: 'owner' }), 'VALIDATION');
    await expectCode(members.invite(o.ctx.support, { emails: ['x@example.test'], role: 'member' }), 'FORBIDDEN');
    await expectCode(members.invite(o.ctx.member, { emails: ['x@example.test'], role: 'member' }), 'FORBIDDEN');
    await expectCode(members.invite(o.ctx.admin, { emails: ['not-an-email'], role: 'member' }), 'VALIDATION');
    await expectCode(
      members.invite(o.ctx.admin, { emails: ['x@example.test'], role: 'member', groupId: 'grp_nope' }),
      'NOT_FOUND',
    );
    const listed = await members.listMembers(o.ctx.admin, { status: 'invited' });
    expect(listed.items.map((x) => x.email).sort()).toEqual([existing.email, 'new.person@example.test'].sort());
  });

  it('accept: email must match, joins group, auto-provisions a machine, single use', async () => {
    const g = await members.createGroup(o.ctx.admin, { name: 'Kế toán', templateId: o.templateIds[1] });
    await members.invite(o.ctx.owner, {
      emails: ['mai@minhan.test'],
      role: 'support',
      groupId: g.id,
      provisionMachine: true,
    });
    const token = (await latestOutbox(t.db, 'mai@minhan.test', 'invite'))?.meta.token as string;
    const intruder = await createUser(t.db, { name: 'Intruder' });
    await expectCode(
      members.acceptInvite(t.db, { token, userId: intruder.userId }),
      'FORBIDDEN',
      'invite_email_mismatch',
    );
    const mai = await one<{ id: string }>(t.db, sql`select id from users where email = 'mai@minhan.test'`);
    const res = await members.acceptInvite(t.db, { token, userId: mai?.id as string });
    expect(res.orgId).toBe(o.orgId);
    const dto = await members.getMember(o.ctx.admin, mai?.id as string);
    expect(dto).toMatchObject({ status: 'active', role: 'support', groups: ['Kế toán'], machineCount: 1 });
    const ms = await machines.listMachines(o.ctx.admin, { ownerUserId: mai?.id });
    expect(ms.items[0]).toMatchObject({ kind: 'employee', status: 'creating', templateId: o.templateIds[1] });
    await expectCode(members.acceptInvite(t.db, { token, userId: mai?.id as string }), 'CONFLICT', 'invite_used');
    await expectCode(members.acceptInvite(t.db, { token: 'x'.repeat(43), userId: mai?.id as string }), 'NOT_FOUND');
    expect((await auditRows(t.db, o.orgId, 'member.join')).length).toBe(1);
  });

  it('expired invites are refused; resend issues a fresh token', async () => {
    await members.invite(o.ctx.admin, { emails: ['late@example.test'], role: 'member', provisionMachine: false });
    const old = (await latestOutbox(t.db, 'late@example.test', 'invite'))?.meta.token as string;
    await t.db.execute(
      sql`update invites set expires_at = now() - interval '1 minute' where email = 'late@example.test'`,
    );
    const late = await one<{ id: string }>(t.db, sql`select id from users where email = 'late@example.test'`);
    await expectCode(
      members.acceptInvite(t.db, { token: old, userId: late?.id as string }),
      'CONFLICT',
      'invite_expired',
    );
    await members.resendInvite(o.ctx.admin, 'late@example.test');
    const fresh = (await latestOutbox(t.db, 'late@example.test', 'invite'))?.meta.token as string;
    expect(fresh).not.toBe(old);
    await expectCode(members.acceptInvite(t.db, { token: old, userId: late?.id as string }), 'NOT_FOUND');
    expect((await members.acceptInvite(t.db, { token: fresh, userId: late?.id as string })).orgId).toBe(o.orgId);
    await expectCode(members.resendInvite(o.ctx.admin, 'nobody@example.test'), 'NOT_FOUND');
    await expectCode(members.resendInvite(o.ctx.member, 'late@example.test'), 'FORBIDDEN');
    expect((await auditRows(t.db, o.orgId, 'member.invite_resend')).length).toBe(1);
  });
});

describe('updateMember', () => {
  it('changes role and groups with owner/self protections', async () => {
    const g1 = await members.createGroup(o.ctx.admin, { name: 'Bán hàng' });
    const g2 = await members.createGroup(o.ctx.admin, { name: 'Kỹ thuật' });
    const u = await members.updateMember(o.ctx.admin, o.member2.userId, { role: 'support', groupIds: [g1.id, g2.id] });
    expect(u).toMatchObject({ role: 'support', groups: ['Bán hàng', 'Kỹ thuật'] });
    expect((await members.updateMember(o.ctx.admin, o.member2.userId, { groupIds: [g2.id] })).groups).toEqual([
      'Kỹ thuật',
    ]);
    await members.updateMember(o.ctx.admin, o.member2.userId, { role: 'member' });
    await expectCode(members.updateMember(o.ctx.admin, o.member2.userId, { role: 'owner' }), 'VALIDATION');
    await expectCode(members.updateMember(o.ctx.admin, o.owner.userId, { role: 'member' }), 'FORBIDDEN');
    await expectCode(members.updateMember(o.ctx.admin, o.admin.userId, { role: 'member' }), 'VALIDATION');
    await expectCode(members.updateMember(o.ctx.admin, o.member2.userId, { groupIds: ['grp_nope'] }), 'NOT_FOUND');
    await expectCode(members.updateMember(o.ctx.support, o.member2.userId, { role: 'admin' }), 'FORBIDDEN');
    await expectCode(members.updateMember(o.ctx.admin, other.member.userId, { role: 'admin' }), 'NOT_FOUND');
    expect((await members.listGroups(o.ctx.support)).find((g) => g.name === 'Kỹ thuật')?.memberCount).toBe(1);
  });
});

describe('offboard / reactivate', () => {
  it('suspends, ends sessions, transfers machines, reassigns agents, audits; reactivate within 30 days', async () => {
    const x = await seedOrg(t.db, { machines: true, agents: true });
    const tok = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    const preview = await members.offboardPreview(x.ctx.admin, x.member.userId);
    expect(preview.machines.map((m) => m.name)).toEqual(['Máy của Lan']);
    expect(preview.agents.map((a) => a.name)).toEqual(['Trợ lý Kế toán']);
    await expectCode(members.offboard(x.ctx.admin, x.member.userId, { machine: 'transfer' }), 'VALIDATION');
    await expectCode(
      members.offboard(x.ctx.admin, x.member.userId, { machine: 'transfer', transferTo: x.member.userId }),
      'VALIDATION',
    );
    await expectCode(members.offboard(x.ctx.admin, x.owner.userId, { machine: 'keep_off' }), 'FORBIDDEN');
    await expectCode(members.offboard(x.ctx.admin, x.admin.userId, { machine: 'keep_off' }), 'VALIDATION');
    await expectCode(members.offboard(x.ctx.support, x.member.userId, { machine: 'keep_off' }), 'FORBIDDEN');
    await members.offboard(x.ctx.admin, x.member.userId, {
      machine: 'transfer',
      transferTo: x.member2.userId,
      agentsTo: x.admin.userId,
    });
    await expectCode(auth.ctxFromSession(t.db, tok), 'UNAUTHENTICATED');
    expect((await members.getMember(x.ctx.admin, x.member.userId)).status).toBe('suspended');
    const m = await machines.getMachine(x.ctx.admin, x.machineIds.member as string);
    expect(m.owner?.userId).toBe(x.member2.userId);
    const ag = await one<{ owner: string }>(
      t.db,
      sql`select owner_user_id as owner from ai_agents where id = ${x.agentId}`,
    );
    expect(ag?.owner).toBe(x.admin.userId);
    const a = await auditRows(t.db, x.orgId, 'member.offboard');
    expect(a[0]?.meta).toMatchObject({ machine: 'transfer', machines: 1, agents: 1 });
    await expectCode(
      members.offboard(x.ctx.admin, x.member.userId, { machine: 'keep_off' }),
      'CONFLICT',
      'already_offboarded',
    );
    // A suspended member cannot get back in through an old invite or a session.
    const tok2 = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    await expectCode(auth.ctxFromSession(t.db, tok2), 'FORBIDDEN');
    await members.reactivate(x.ctx.admin, x.member.userId);
    expect((await auth.ctxFromSession(t.db, tok2)).actor).toMatchObject({ role: 'member' });
    await expectCode(members.reactivate(x.ctx.admin, x.member.userId), 'CONFLICT', 'not_offboarded');
  });

  it('keep_off queues stop jobs and pauses agents; delete_30d schedules deletion that reactivate clears', async () => {
    const x = await seedOrg(t.db, { machines: true, agents: true });
    await members.offboard(x.ctx.owner, x.member.userId, { machine: 'delete_30d', agentsTo: null });
    const job = await one<{ type: string }>(t.db, sql`select type from jobs where machine_id = ${x.machineIds.member}`);
    expect(job?.type).toBe('stop');
    const del = await one<{ deleteAfter: Date | null }>(
      t.db,
      sql`select delete_after as "deleteAfter" from machines where id = ${x.machineIds.member}`,
    );
    expect(del?.deleteAfter).toBeTruthy();
    const ag = await one<{ status: string }>(t.db, sql`select status from ai_agents where id = ${x.agentId}`);
    expect(ag?.status).toBe('paused');
    // Shared access is revoked.
    await addMember(t.db, x.orgId, x.member2.userId, 'member');
    await members.offboard(x.ctx.owner, x.member2.userId, { machine: 'keep_off' });
    const acc = await rows(t.db, sql`select 1 from machine_access where user_id = ${x.member2.userId}`);
    expect(acc).toHaveLength(0);
    await members.reactivate(x.ctx.owner, x.member.userId);
    const cleared = await one<{ deleteAfter: Date | null }>(
      t.db,
      sql`select delete_after as "deleteAfter" from machines where id = ${x.machineIds.member}`,
    );
    expect(cleared?.deleteAfter).toBeNull();
    // Window expiry.
    await t.db.execute(
      sql`update memberships set offboarded_at = now() - interval '31 days' where org_id = ${x.orgId} and user_id = ${x.member2.userId}`,
    );
    await expectCode(members.reactivate(x.ctx.owner, x.member2.userId), 'CONFLICT', 'reactivate_window_expired');
  });
});

describe('groups', () => {
  it('create (unique per org, template in org) and list; RBAC', async () => {
    const g = await members.createGroup(o.ctx.owner, { name: 'Ban giám đốc', autoProvision: true });
    expect(g).toMatchObject({ name: 'Ban giám đốc', memberCount: 0, autoProvision: true });
    await expectCode(members.createGroup(o.ctx.owner, { name: 'Ban giám đốc' }), 'CONFLICT');
    await expectCode(members.createGroup(o.ctx.owner, { name: 'X', templateId: other.templateIds[0] }), 'NOT_FOUND');
    await expectCode(members.createGroup(o.ctx.support, { name: 'Y' }), 'FORBIDDEN');
    await expectCode(members.listGroups(o.ctx.member), 'FORBIDDEN');
    expect((await members.listGroups(o.ctx.support)).map((x) => x.name)).toContain('Ban giám đốc');
    expect((await auditRows(t.db, o.orgId, 'group.create')).length).toBeGreaterThan(0);
  });

  it('group provisioning makes one machine per group member', async () => {
    const x = await seedOrg(t.db);
    const g = await members.createGroup(x.ctx.admin, { name: 'Sales' });
    await members.updateMember(x.ctx.admin, x.member.userId, { groupIds: [g.id] });
    await members.updateMember(x.ctx.admin, x.member2.userId, { groupIds: [g.id] });
    const r = await machines.provision(x.ctx.admin, {
      target: { type: 'group', groupId: g.id },
      templateId: x.templateIds[0] as string,
      size: 'small',
      hostId: x.hostIds[0] as string,
    });
    expect(r.machineIds).toHaveLength(2);
    expect(new Set(r.jobIds).size).toBe(2);
    const names = (await machines.listMachines(x.ctx.admin, {})).items.map((m) => m.name).sort();
    expect(names).toEqual(['Máy của Lan', 'Máy của Thu']);
    const ctx = await userCtx(t.db, x.orgId, x.member.userId);
    expect((await machines.listMachines(ctx, {})).items).toHaveLength(1);
    // Unused helpers keep types honest.
    expect(typeof createMachine).toBe('function');
    expect(typeof createAgentRow).toBe('function');
  });
});

describe('sessions and sign-in reset', () => {
  it('lists sessions, signs out everywhere (admin or self), owner protected', async () => {
    const x = await seedOrg(t.db);
    const s1 = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    await createSession(t.db, x.member.userId, { orgId: x.orgId });
    const list = await members.listSessions(x.ctx.member, x.member.userId);
    expect(list).toHaveLength(2);
    expect(list[0]?.id).toHaveLength(12);
    expect(JSON.stringify(list)).not.toContain(s1);
    await expectCode(members.listSessions(x.ctx.member2, x.member.userId), 'FORBIDDEN');
    await expectCode(members.listSessions(x.ctx.admin, other.member.userId), 'NOT_FOUND');
    expect(await members.signOutEverywhere(x.ctx.admin, x.member.userId)).toEqual({ ended: 2 });
    await expectCode(auth.ctxFromSession(t.db, s1), 'UNAUTHENTICATED');
    await expectCode(members.signOutEverywhere(x.ctx.admin, x.owner.userId), 'FORBIDDEN');
    await createSession(t.db, x.owner.userId, { orgId: x.orgId });
    expect((await members.signOutEverywhere(x.ctx.owner, x.owner.userId)).ended).toBe(1);
    expect((await auditRows(t.db, x.orgId, 'member.sign_out_all')).length).toBe(2);
  });

  it('resetLogin removes factors for single-org members; guarded by role and multi-org membership', async () => {
    const x = await seedOrg(t.db);
    await t.db.execute(
      sql`insert into totp_secrets (user_id, secret, confirmed_at) values (${x.member.userId}, 'PCDEMOMINHANTOTPSECRETKEYABCDEFG', now())`,
    );
    const s = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    await members.resetLogin(x.ctx.admin, x.member.userId);
    const f = await one<{ n: number }>(
      t.db,
      sql`select count(*)::int as n from totp_secrets where user_id = ${x.member.userId}`,
    );
    expect(f?.n).toBe(0);
    await expectCode(auth.ctxFromSession(t.db, s), 'UNAUTHENTICATED');
    expect((await members.getMember(x.ctx.admin, x.member.userId)).mfa).toBe('none');
    await expectCode(members.resetLogin(x.ctx.admin, x.owner.userId), 'FORBIDDEN', 'role');
    await expectCode(members.resetLogin(x.ctx.admin, x.admin.userId), 'VALIDATION');
    const admin2 = await createUser(t.db, { name: 'Admin 2' });
    await addMember(t.db, x.orgId, admin2.userId, 'admin');
    await expectCode(members.resetLogin(x.ctx.admin, admin2.userId), 'FORBIDDEN', 'role');
    await members.resetLogin(x.ctx.owner, admin2.userId);
    await addMember(t.db, other.orgId, x.member2.userId, 'member');
    await expectCode(members.resetLogin(x.ctx.owner, x.member2.userId), 'FORBIDDEN', 'multi_org_user');
    await expectCode(members.resetLogin(x.ctx.support, x.member.userId), 'FORBIDDEN');
    expect((await auditRows(t.db, x.orgId, 'member.reset_login')).length).toBe(2);
  });
});
