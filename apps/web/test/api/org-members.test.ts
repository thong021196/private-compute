import { createSession, createUser, latestOutbox, type SeededOrg, seedOrg, type TestDb } from '@pc/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as groups from '@/app/api/v1/groups/route';
import * as invitePreview from '@/app/api/v1/invites/[token]/route';
import * as inviteAccept from '@/app/api/v1/invites/accept/route';
import * as offboard from '@/app/api/v1/members/[userId]/offboard/route';
import * as reactivate from '@/app/api/v1/members/[userId]/reactivate/route';
import * as resetLogin from '@/app/api/v1/members/[userId]/reset-login/route';
import * as member from '@/app/api/v1/members/[userId]/route';
import * as sessionsRoute from '@/app/api/v1/members/[userId]/sessions/route';
import * as invite from '@/app/api/v1/members/invite/route';
import * as resend from '@/app/api/v1/members/resend/route';
import * as membersRoute from '@/app/api/v1/members/route';
import * as overview from '@/app/api/v1/org/overview/route';
import * as policies from '@/app/api/v1/org/policies/route';
import * as org from '@/app/api/v1/org/route';
import * as transfer from '@/app/api/v1/org/transfer/route';
import * as usage from '@/app/api/v1/org/usage/route';
import { call, useTestDb } from './helpers';

let t: TestDb;
let o: SeededOrg;
let other: SeededOrg;
const sid: Record<string, string> = {};
beforeAll(async () => {
  t = await useTestDb();
  o = await seedOrg(t.db, { machines: true, agents: true });
  other = await seedOrg(t.db);
  for (const k of ['owner', 'admin', 'support', 'member', 'member2'] as const)
    sid[k] = await createSession(t.db, o[k].userId, { orgId: o.orgId });
  sid.other = await createSession(t.db, other.owner.userId, { orgId: other.orgId });
});
afterAll(async () => {
  await t?.drop();
});

describe('/org', () => {
  it('GET for members, PATCH for admins only, DELETE requires the typed name', async () => {
    expect((await call(org, 'GET', '/api/v1/org', { cookie: sid.member })).json.id).toBe(o.orgId);
    const forbidden = await call(org, 'PATCH', '/api/v1/org', { cookie: sid.member, body: { name: 'Hack' } });
    expect(forbidden.status).toBe(403);
    expect(forbidden.json.error.code).toBe('FORBIDDEN');
    const ok = await call(org, 'PATCH', '/api/v1/org', { cookie: sid.admin, body: { timezone: 'Asia/Bangkok' } });
    expect(ok.status).toBe(200);
    expect(ok.json.timezone).toBe('Asia/Bangkok');
    const unknown = await call(org, 'PATCH', '/api/v1/org', { cookie: sid.admin, body: { plan: 'free' } });
    expect(unknown.status).toBe(400);
    const wrong = await call(org, 'DELETE', '/api/v1/org', { cookie: sid.owner, body: { confirmName: 'nope' } });
    expect(wrong.status).toBe(400);
    const adminDel = await call(org, 'DELETE', '/api/v1/org', { cookie: sid.admin, body: { confirmName: o.name } });
    expect(adminDel.status).toBe(403);
  });

  it('policies, overview, usage', async () => {
    const p = await call(policies, 'PATCH', '/api/v1/org/policies', {
      cookie: sid.owner,
      body: { session: { watermark: false } },
    });
    expect(p.status).toBe(200);
    expect(p.json.session.watermark).toBe(false);
    expect((await call(policies, 'GET', '/api/v1/org/policies', { cookie: sid.member })).json.session.watermark).toBe(
      false,
    );
    const bad = await call(policies, 'PATCH', '/api/v1/org/policies', {
      cookie: sid.owner,
      body: { login: { requireMfa: false } },
    });
    expect(bad.status).toBe(400);
    const ov = await call(overview, 'GET', '/api/v1/org/overview', { cookie: sid.support });
    expect(ov.status).toBe(200);
    expect(ov.json.machines.total).toBe(4);
    expect((await call(overview, 'GET', '/api/v1/org/overview', { cookie: sid.member })).status).toBe(403);
    expect((await call(usage, 'GET', '/api/v1/org/usage', { cookie: sid.owner })).json.users).toBe(5);
  });
});

describe('/members', () => {
  it('lists with query params, gets, patches; cross-tenant ids are 404', async () => {
    const l = await call(membersRoute, 'GET', '/api/v1/members', {
      cookie: sid.admin,
      query: { q: 'tran lan', limit: 10, status: 'active' },
    });
    expect(l.status).toBe(200);
    expect(l.json.items.map((m: { name: string }) => m.name)).toEqual(['Trần Lan']);
    expect(
      (await call(membersRoute, 'GET', '/api/v1/members', { cookie: sid.admin, query: { limit: 500 } })).status,
    ).toBe(400);
    expect(
      (await call(membersRoute, 'GET', '/api/v1/members', { cookie: sid.admin, query: { role: 'god' } })).status,
    ).toBe(400);
    expect(
      (await call(member, 'GET', '/x', { cookie: sid.admin, params: { userId: o.member.userId } })).json.email,
    ).toBe(o.member.email);
    const cross = await call(member, 'GET', '/x', { cookie: sid.admin, params: { userId: other.member.userId } });
    expect(cross.status).toBe(404);
    expect(cross.json.error.code).toBe('NOT_FOUND');
    const p = await call(member, 'PATCH', '/x', {
      cookie: sid.admin,
      params: { userId: o.member2.userId },
      body: { role: 'support' },
    });
    expect(p.json.role).toBe('support');
    await call(member, 'PATCH', '/x', {
      cookie: sid.admin,
      params: { userId: o.member2.userId },
      body: { role: 'member' },
    });
  });

  it('invite (comma/newline string), resend, preview + accept with session switch', async () => {
    const r = await call(invite, 'POST', '/api/v1/members/invite', {
      cookie: sid.admin,
      body: {
        emails: `new1@example.test,\nnew2@example.test; ${o.member.email}`,
        role: 'member',
        provisionMachine: false,
      },
    });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ invited: 2, skipped: [o.member.email] });
    expect(
      (
        await call(invite, 'POST', '/api/v1/members/invite', {
          cookie: sid.support,
          body: { emails: ['x@example.test'] },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(resend, 'POST', '/api/v1/members/resend', {
          cookie: sid.admin,
          body: { email: 'new1@example.test' },
        })
      ).status,
    ).toBe(200);
    const token = (await latestOutbox(t.db, 'new1@example.test', 'invite'))?.meta.token as string;
    const pv = await call(invitePreview, 'GET', `/api/v1/invites/${token}`, { params: { token } });
    expect(pv.status).toBe(200);
    expect(pv.json).toMatchObject({
      orgName: o.name,
      email: 'new1@example.test',
      status: 'pending',
      inviterName: 'Admin Hoàng',
    });
    expect((await call(invitePreview, 'GET', '/x', { params: { token: 'x'.repeat(40) } })).status).toBe(404);
    const invitedUser = await t.db.$client.query<{ id: string }>(
      `select id from users where email = 'new1@example.test'`,
    );
    const userId = invitedUser.rows[0]?.id as string;
    const s = await createSession(t.db, userId, { orgId: null });
    const acc = await call(inviteAccept, 'POST', '/api/v1/invites/accept', { cookie: s, body: { token } });
    expect(acc.status).toBe(200);
    expect(acc.json.orgId).toBe(o.orgId);
    const sess = await t.db.$client.query<{ org_id: string }>(`select org_id from sessions where user_id = $1`, [
      userId,
    ]);
    expect(sess.rows[0]?.org_id).toBe(o.orgId);
    const again = await call(inviteAccept, 'POST', '/api/v1/invites/accept', { cookie: s, body: { token } });
    expect(again.status).toBe(409);
    const stranger = await createUser(t.db, { name: 'Stranger' });
    const ss = await createSession(t.db, stranger.userId);
    await call(invite, 'POST', '/api/v1/members/invite', {
      cookie: sid.admin,
      body: { emails: ['target@example.test'], provisionMachine: false },
    });
    const tok2 = (await latestOutbox(t.db, 'target@example.test', 'invite'))?.meta.token as string;
    const mismatch = await call(inviteAccept, 'POST', '/api/v1/invites/accept', { cookie: ss, body: { token: tok2 } });
    expect(mismatch.status).toBe(403);
    expect(mismatch.json.error.details.reason).toBe('invite_email_mismatch');
  });

  it('offboard preview + offboard + reactivate', async () => {
    const x = await seedOrg(t.db, { machines: true, agents: true });
    const adminSid = await createSession(t.db, x.admin.userId, { orgId: x.orgId });
    const memberSid = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    const prev = await call(offboard, 'GET', '/x', { cookie: adminSid, params: { userId: x.member.userId } });
    expect(prev.json.machines).toHaveLength(1);
    const bad = await call(offboard, 'POST', '/x', {
      cookie: adminSid,
      params: { userId: x.member.userId },
      body: { machine: 'burn' },
    });
    expect(bad.status).toBe(400);
    const done = await call(offboard, 'POST', '/x', {
      cookie: adminSid,
      params: { userId: x.member.userId },
      body: { machine: 'keep_off', agentsTo: null },
    });
    expect(done.status).toBe(200);
    expect((await call(org, 'GET', '/api/v1/org', { cookie: memberSid })).status).toBe(401);
    expect(
      (await call(reactivate, 'POST', '/x', { cookie: adminSid, params: { userId: x.member.userId } })).status,
    ).toBe(200);
    expect(
      (await call(reactivate, 'POST', '/x', { cookie: adminSid, params: { userId: x.member.userId } })).status,
    ).toBe(409);
  });
});

describe('/groups', () => {
  it('lists as { items } and creates (201)', async () => {
    const c = await call(groups, 'POST', '/api/v1/groups', {
      cookie: sid.admin,
      body: { name: 'Kế toán', templateId: o.templateIds[1] },
    });
    expect(c.status).toBe(201);
    expect(c.json).toMatchObject({ name: 'Kế toán', memberCount: 0 });
    expect(
      (await call(groups, 'POST', '/api/v1/groups', { cookie: sid.admin, body: { name: 'Kế toán' } })).status,
    ).toBe(409);
    const l = await call(groups, 'GET', '/api/v1/groups', { cookie: sid.support });
    expect(l.json.items.map((g: { name: string }) => g.name)).toContain('Kế toán');
    expect((await call(groups, 'GET', '/api/v1/groups', { cookie: sid.member })).status).toBe(403);
  });
});

describe('/org/transfer', () => {
  it('owner only; moves ownership', async () => {
    const x = await seedOrg(t.db);
    const ownerSid = await createSession(t.db, x.owner.userId, { orgId: x.orgId });
    const adminSid = await createSession(t.db, x.admin.userId, { orgId: x.orgId });
    expect(
      (await call(transfer, 'POST', '/api/v1/org/transfer', { cookie: adminSid, body: { userId: x.member.userId } }))
        .status,
    ).toBe(403);
    expect((await call(transfer, 'POST', '/api/v1/org/transfer', { cookie: ownerSid, body: {} })).status).toBe(400);
    const r = await call(transfer, 'POST', '/api/v1/org/transfer', {
      cookie: ownerSid,
      body: { userId: x.admin.userId },
    });
    expect(r.status).toBe(200);
    expect((await call(org, 'DELETE', '/api/v1/org', { cookie: ownerSid, body: { confirmName: x.name } })).status).toBe(
      403,
    );
  });
});

describe('/members/:id/sessions and /reset-login', () => {
  it('lists and ends sessions; resets sign-in', async () => {
    const x = await seedOrg(t.db);
    const adminSid = await createSession(t.db, x.admin.userId, { orgId: x.orgId });
    const memberSid = await createSession(t.db, x.member.userId, { orgId: x.orgId });
    const l = await call(sessionsRoute, 'GET', '/x', { cookie: memberSid, params: { userId: x.member.userId } });
    expect(l.json.items).toHaveLength(1);
    expect(
      (await call(sessionsRoute, 'GET', '/x', { cookie: memberSid, params: { userId: x.admin.userId } })).status,
    ).toBe(403);
    const d = await call(sessionsRoute, 'DELETE', '/x', { cookie: adminSid, params: { userId: x.member.userId } });
    expect(d.json).toEqual({ ended: 1 });
    expect((await call(org, 'GET', '/api/v1/org', { cookie: memberSid })).status).toBe(401);
    expect(
      (await call(resetLogin, 'POST', '/x', { cookie: adminSid, params: { userId: x.member.userId } })).status,
    ).toBe(200);
    expect(
      (await call(resetLogin, 'POST', '/x', { cookie: adminSid, params: { userId: x.owner.userId } })).status,
    ).toBe(403);
  });
});
