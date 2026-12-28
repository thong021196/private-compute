import { type SQL, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Ctx, GroupDto, MemberDto, MemberService, Role } from '../contracts';
import type { Db } from '../db';
import { AppError } from '../errors';
import { newId } from '../ids';
import { randomToken, sha256 } from '../lib/crypto';
import { invalidateCtx } from '../lib/ctx-cache';
import { env } from '../lib/env';
import { isUniqueViolation, notFound, parse } from '../lib/errors';
import { MAIL, queueEmail } from '../lib/mail';
import { clampLimit, decodeCursor, keysetBefore, pageWithTotal, toPage } from '../lib/pagination';
import { limit } from '../lib/rate-limit';
import { isStaff, orgOf, requireAdmin, requireStaff, userOf } from '../lib/rbac';
import { arr, one, rows, searchWhere, where } from '../lib/sql';
import { cleanName, defaultMachineName, normalizeEmail } from '../lib/text';
import { dbTx, inTx } from '../lib/tx';
import { freeDiskGb } from '../lib/ubuntu-servers';
import { actorFields, recordAudit, writeAudit } from './audit';
import { aiCapable, createJobs, provisionMachines, SIZES, type SizeKey, UBUNTU_ONLY } from './machines';
import { loadOrg } from './orgs';

const INVITE_TTL_MS = 7 * 86_400_000;
const REACTIVATE_WINDOW_MS = 30 * 86_400_000;
const idSchema = z.string().min(1).max(64);

type MemberRow = {
  userId: string;
  email: string;
  name: string;
  role: Role;
  status: MemberDto['status'];
  lastSeenAt: Date | null;
  createdAt: Date;
  groups: string[] | null;
  machineCount: number;
  hasPasskey: boolean;
  hasTotp: boolean;
  _ck: string;
};

const memberColumns = sql`m.user_id as "userId", u.email, u.name, m.role, m.status, m.last_seen_at as "lastSeenAt",
    m.created_at as "createdAt", m.created_at::text as _ck,
    coalesce((select array_agg(g.name order by g.name) from group_members gm join groups g on g.id = gm.group_id
              where gm.user_id = m.user_id and g.org_id = m.org_id), '{}') as groups,
    (select count(*)::int from machines mc where mc.org_id = m.org_id and mc.owner_user_id = m.user_id and mc.status <> 'deleting') as "machineCount",
    exists(select 1 from webauthn_credentials w where w.user_id = m.user_id) as "hasPasskey",
    exists(select 1 from totp_secrets t where t.user_id = m.user_id and t.confirmed_at is not null) as "hasTotp"`;
const memberFrom = sql`from memberships m join users u on u.id = m.user_id`;
const memberSelect = sql`select ${memberColumns} ${memberFrom}`;

const toMemberDto = (r: MemberRow): MemberDto & { joinedAt: string } => ({
  userId: r.userId,
  email: r.email,
  name: r.name,
  role: r.role,
  status: r.status,
  groups: r.groups ?? [],
  machineCount: r.machineCount,
  mfa: r.hasPasskey && r.hasTotp ? 'passkey+totp' : r.hasPasskey ? 'passkey' : r.hasTotp ? 'totp' : 'none',
  lastSeenAt: r.lastSeenAt ? r.lastSeenAt.toISOString() : null,
  joinedAt: r.createdAt.toISOString(),
});

async function memberRow(db: Db, orgId: string, userId: string): Promise<MemberRow> {
  const r = await one<MemberRow>(db, sql`${memberSelect} where m.org_id = ${orgId} and m.user_id = ${userId}`);
  if (!r) throw notFound('Member');
  return r;
}

async function rawMembership(db: Db, orgId: string, userId: string) {
  const r = await one<{
    role: Role;
    status: string;
    name: string;
    email: string;
    offboardedAt: Date | null;
    offboard: Record<string, unknown>;
  }>(
    db,
    sql`select m.role, m.status, u.name, u.email, m.offboarded_at as "offboardedAt", m.offboard
        from memberships m join users u on u.id = m.user_id where m.org_id = ${orgId} and m.user_id = ${userId} for update of m`,
  );
  if (!r) throw notFound('Member');
  return r;
}

function inviteUrl(locale: string, token: string): string {
  return `${env.appUrl}/${locale === 'en' ? 'en' : 'vi'}/invite/${token}`;
}

async function issueInvite(
  db: Db,
  input: {
    orgId: string;
    orgName: string;
    orgLocale: string;
    email: string;
    role: Role;
    groupId: string | null;
    provisionMachine: boolean;
    invitedBy: string;
    inviterName: string;
  },
): Promise<string> {
  const token = randomToken(32);
  const id = newId('inv');
  await db.execute(
    sql`delete from invites where org_id = ${input.orgId} and email = ${input.email} and accepted_at is null`,
  );
  await db.execute(
    sql`insert into invites (id, org_id, email, role, group_id, provision_machine, token_hash, invited_by, expires_at)
        values (${id}, ${input.orgId}, ${input.email}, ${input.role}::role, ${input.groupId}, ${input.provisionMachine}, ${sha256(token)},
                ${input.invitedBy}, ${new Date(Date.now() + INVITE_TTL_MS)})`,
  );
  const url = inviteUrl(input.orgLocale, token);
  const m = MAIL.invite(input.orgLocale, input.orgName, input.inviterName, url);
  await queueEmail(db, {
    to: input.email,
    ...m,
    meta: { kind: 'invite', inviteId: id, orgId: input.orgId, ...(env.isProduction ? {} : { token, url }) },
  });
  return id;
}

/** Picks the online host with the most free RAM that has the template and room for `size` (for auto-provision on invite accept). */
async function pickHost(db: Db, orgId: string, templateId: string, size: SizeKey): Promise<string | null> {
  const { ramMb, diskGb } = SIZES[size];
  const r = await one<{ id: string }>(
    db,
    sql`select h.id from hosts h
        left join lateral (select coalesce(sum(ram_mb) filter (where status <> 'deleting'), 0) as ram
                           from machines m where m.host_id = h.id) a on true
        where h.org_id = ${orgId} and h.kind = 'server' and h.status = 'online'
          and exists (select 1 from host_templates t where t.host_id = h.id and t.template_id = ${templateId})
          and h.ram_mb - a.ram >= ${ramMb} and ${freeDiskGb} >= ${diskGb}
          and (${size !== 'light'} or h.platform = 'incus')
        order by h.ram_mb - a.ram desc limit 1`,
  );
  return r?.id ?? null;
}

type InviteRow = {
  id: string;
  orgId: string;
  email: string;
  role: Role;
  groupId: string | null;
  provisionMachine: boolean;
  invitedBy: string | null;
  expiresAt: Date;
  acceptedAt: Date | null;
  deletedAt: Date | null;
};

const inviteSelect = sql`select i.id, i.org_id as "orgId", i.email, i.role, i.group_id as "groupId", i.provision_machine as "provisionMachine",
           i.invited_by as "invitedBy", i.expires_at as "expiresAt", i.accepted_at as "acceptedAt", o.deleted_at as "deletedAt"
    from invites i join orgs o on o.id = i.org_id`;

/** Accepts an invitation for `userId` (membership active, group, optional machine, audit). Runs inside `tx`. */
async function completeInvite(
  tx: Db,
  inv: InviteRow | undefined,
  userId: string,
  via: 'invite' | 'sso',
): Promise<{ orgId: string }> {
  if (!inv || inv.deletedAt) throw notFound('Invitation');
  if (inv.acceptedAt) throw new AppError('CONFLICT', 'This invitation was already used', { reason: 'invite_used' });
  if (inv.expiresAt.getTime() <= Date.now())
    throw new AppError('CONFLICT', 'This invitation has expired', { reason: 'invite_expired' });
  const user = await one<{ email: string; name: string }>(tx, sql`select email, name from users where id = ${userId}`);
  if (!user) throw notFound('User');
  if (normalizeEmail(user.email) !== inv.email) {
    throw new AppError('FORBIDDEN', 'This invitation was sent to a different email address', {
      reason: 'invite_email_mismatch',
    });
  }
  const m = await one<{ status: string }>(
    tx,
    sql`select status from memberships where org_id = ${inv.orgId} and user_id = ${userId} for update`,
  );
  if (m?.status === 'suspended')
    throw new AppError('FORBIDDEN', 'Your access to this organisation is suspended', { reason: 'suspended' });
  if (m) {
    await tx.execute(
      sql`update memberships set status = 'active', role = case when role = 'owner' then role else ${inv.role}::role end, last_seen_at = now()
          where org_id = ${inv.orgId} and user_id = ${userId}`,
    );
  } else {
    await tx.execute(
      sql`insert into memberships (org_id, user_id, role, status, last_seen_at) values (${inv.orgId}, ${userId}, ${inv.role}::role, 'active', now())`,
    );
  }
  if (inv.groupId) {
    await tx.execute(
      sql`insert into group_members (group_id, user_id) select ${inv.groupId}, ${userId}
          where exists(select 1 from groups where id = ${inv.groupId} and org_id = ${inv.orgId}) on conflict do nothing`,
    );
  }
  await tx.execute(sql`update invites set accepted_at = now() where id = ${inv.id}`);
  const userCtx: Ctx = {
    db: tx,
    actor: { type: 'user', userId: userId, orgId: inv.orgId, role: inv.role, label: user.name },
  };
  let machine: string | null = null;
  if (inv.provisionMachine) {
    const owns = await one<{ n: number }>(
      tx,
      sql`select count(*)::int as n from machines where org_id = ${inv.orgId} and owner_user_id = ${userId} and kind = 'employee'`,
    );
    const tpl = await one<{ id: string; os: string }>(
      tx,
      sql`select id, os from templates where id = coalesce((select g.template_id from groups g join templates t on t.id = g.template_id where g.id = ${inv.groupId}),
                          (select t.id from templates t where t.org_id = ${inv.orgId} order by t.created_at, t.name limit 1))`,
    );
    if ((owns?.n ?? 0) === 0 && tpl) {
      for (const size of ['medium', 'small', 'basic', 'light'] as const) {
        if (UBUNTU_ONLY.includes(size) && !aiCapable(tpl)) break; // too small for Windows
        const hostId = await pickHost(tx, inv.orgId, tpl.id, size);
        if (!hostId) continue;
        const org = await loadOrg(tx, inv.orgId);
        const res = await provisionMachines(userCtx, {
          specs: [{ name: defaultMachineName(user.name, org.locale), kind: 'employee', ownerUserId: userId }],
          templateId: tpl.id,
          size,
          hostId,
        }).catch((e) => {
          if (e instanceof AppError && e.code === 'CAPACITY') return null;
          throw e;
        });
        if (res) {
          machine = res.machineIds[0] ?? null;
          break;
        }
      }
    }
  }
  await recordAudit(userCtx, {
    action: 'member.join',
    targetType: 'user',
    targetId: userId,
    targetLabel: user.name,
    result: inv.provisionMachine && !machine ? 'warn' : 'ok',
    meta: {
      via,
      inviteId: inv.id,
      role: inv.role,
      machineId: machine,
      ...(inv.provisionMachine && !machine ? { machine: 'not_provisioned' } : {}),
    },
  });
  return { orgId: inv.orgId };
}

/**
 * SSO: accepts the newest pending, unexpired invitation of `userId` to `orgId` (the IdP proved the email address
 * through a verified domain). Returns null when there is none. Runs inside the caller's transaction.
 */
export async function acceptPendingInviteForUser(
  tx: Db,
  orgId: string,
  userId: string,
): Promise<{ orgId: string } | null> {
  const inv = await one<InviteRow>(
    tx,
    sql`${inviteSelect} join users u on u.email = i.email
        where i.org_id = ${orgId} and u.id = ${userId} and i.accepted_at is null and i.expires_at > now()
        order by i.created_at desc limit 1 for update of i`,
  );
  if (!inv) return null;
  return completeInvite(tx, inv, userId, 'sso');
}

export type OffboardInput = {
  machine: 'transfer' | 'keep_off' | 'delete_30d';
  transferTo?: string;
  agentsTo?: string | null;
};

/** Offboarding inside the caller's transaction (members.offboard and SCIM deprovisioning). */
export async function offboardMember(
  c: Ctx,
  orgId: string,
  id: string,
  p: OffboardInput,
  createdBy: string | null,
): Promise<void> {
  const m = await rawMembership(c.db, orgId, id);
  if (m.role === 'owner') throw new AppError('FORBIDDEN', 'The owner cannot be offboarded');
  if (m.status === 'suspended')
    throw new AppError('CONFLICT', 'This person is already offboarded', { reason: 'already_offboarded' });
  const activeOther = async (uid: string, field: string) => {
    const r = await one(
      c.db,
      sql`select 1 as ok from memberships where org_id = ${orgId} and user_id = ${uid} and status = 'active'`,
    );
    if (!r || uid === id) throw new AppError('VALIDATION', 'Choose an active member', { field });
  };
  if (p.machine === 'transfer') {
    if (!p.transferTo) throw new AppError('VALIDATION', 'Choose who receives the machine', { field: 'transferTo' });
    await activeOther(p.transferTo, 'transferTo');
  }
  if (p.agentsTo) await activeOther(p.agentsTo, 'agentsTo');

  const owned = await rows<{
    id: string;
    name: string;
    kind: string;
    status: string;
    hostId: string | null;
    externalRef: string | null;
  }>(
    c.db,
    sql`select id, name, kind, status, host_id as "hostId", external_ref as "externalRef" from machines
        where org_id = ${orgId} and owner_user_id = ${id} for update`,
  );
  const ownedIds = owned.map((x) => x.id);
  if (ownedIds.length) {
    if (p.machine === 'transfer') {
      await c.db.execute(
        sql`update machines set owner_user_id = ${p.transferTo} where id = any(${arr(ownedIds)}::text[])`,
      );
    } else {
      const toStop = owned.filter((x) => x.kind !== 'physical' && x.hostId && x.status === 'running');
      await createJobs(
        c.db,
        toStop.map((x) => ({
          orgId,
          hostId: x.hostId,
          machineId: x.id,
          type: 'stop' as const,
          payload: { machineId: x.id, externalRef: x.externalRef, reason: 'offboard' },
          createdBy,
        })),
      );
      if (p.machine === 'delete_30d') {
        await c.db.execute(
          sql`update machines set delete_after = now() + interval '30 days' where id = any(${arr(ownedIds)}::text[])`,
        );
      }
    }
  }
  const agentRows = await rows<{ id: string }>(
    c.db,
    p.agentsTo
      ? sql`update ai_agents set owner_user_id = ${p.agentsTo} where org_id = ${orgId} and owner_user_id = ${id} returning id`
      : sql`update ai_agents set status = 'paused' where org_id = ${orgId} and owner_user_id = ${id} and status <> 'stopped' returning id`,
  );
  await c.db.execute(
    sql`delete from machine_access ma using machines mc where ma.machine_id = mc.id and mc.org_id = ${orgId} and ma.user_id = ${id}`,
  );
  await c.db.execute(
    sql`update view_requests set status = 'ended' where org_id = ${orgId} and requester_id = ${id} and status in ('pending', 'accepted')`,
  );
  await c.db.execute(sql`delete from invites where org_id = ${orgId} and email = ${m.email} and accepted_at is null`);
  await c.db.execute(sql`delete from sessions where user_id = ${id} and org_id = ${orgId}`);
  invalidateCtx({ userId: id });
  await c.db.execute(
    sql`update memberships set status = 'suspended', offboarded_at = now(),
          offboard = ${JSON.stringify({ ...p, previousStatus: m.status, machineIds: ownedIds, agentIds: agentRows.map((a) => a.id) })}::jsonb
        where org_id = ${orgId} and user_id = ${id}`,
  );
  await c.db.execute(
    sql`select pg_notify('pc_sessions', ${JSON.stringify({ orgId, userId: id, change: 'offboard' })})`,
  );
  await recordAudit(c, {
    orgId,
    action: 'member.offboard',
    targetType: 'user',
    targetId: id,
    targetLabel: m.name,
    meta: {
      machine: p.machine,
      transferTo: p.transferTo ?? null,
      agentsTo: p.agentsTo ?? null,
      machines: ownedIds.length,
      agents: agentRows.length,
    },
  });
}

/** Reopens an offboarded membership inside the caller's transaction (`force` skips the 30-day window: SCIM). */
export async function reactivateMember(
  c: Ctx,
  orgId: string,
  id: string,
  opts: { force?: boolean } = {},
): Promise<void> {
  const m = await rawMembership(c.db, orgId, id);
  if (m.status !== 'suspended')
    throw new AppError('CONFLICT', 'This person is not offboarded', { reason: 'not_offboarded' });
  if (!opts.force && m.offboardedAt && Date.now() - m.offboardedAt.getTime() > REACTIVATE_WINDOW_MS) {
    throw new AppError('CONFLICT', 'Accounts can only be reopened within 30 days', {
      reason: 'reactivate_window_expired',
    });
  }
  const prev = m.offboard?.previousStatus === 'invited' ? 'invited' : 'active';
  await c.db.execute(
    sql`update memberships set status = ${prev}::member_status, offboarded_at = null, offboard = '{}'::jsonb where org_id = ${orgId} and user_id = ${id}`,
  );
  invalidateCtx({ userId: id });
  await c.db.execute(sql`update machines set delete_after = null where org_id = ${orgId} and owner_user_id = ${id}`);
  await recordAudit(c, { orgId, action: 'member.reactivate', targetType: 'user', targetId: id, targetLabel: m.name });
}

export const members: MemberService = {
  async listMembers(ctx, q) {
    requireStaff(ctx);
    const orgId = orgOf(ctx);
    const p = parse(
      z.object({
        q: z.string().max(200).optional(),
        cursor: z.string().max(500).nullish(),
        limit: z.number().int().optional(),
        role: z.enum(['owner', 'admin', 'support', 'member', 'admin_any']).optional(),
        status: z.enum(['invited', 'active', 'suspended']).optional(),
        groupId: z.string().max(64).optional(),
      }),
      q ?? {},
    );
    const lim = clampLimit(p.limit);
    const cursor = decodeCursor(p.cursor);
    const roleFilter: SQL | undefined =
      p.role === 'admin_any' ? sql`m.role in ('owner', 'admin')` : p.role ? sql`m.role = ${p.role}::role` : undefined;
    const filters = where(
      sql`m.org_id = ${orgId}`,
      roleFilter,
      p.status ? sql`m.status = ${p.status}::member_status` : undefined,
      p.groupId
        ? sql`exists(select 1 from group_members gm where gm.group_id = ${p.groupId} and gm.user_id = m.user_id)`
        : undefined,
      searchWhere(sql`u.search`, p.q),
    );
    const { rows: fetched, total } = await pageWithTotal<MemberRow>(
      ctx.db,
      (totalColumn) =>
        sql`select ${memberColumns}, ${totalColumn} ${memberFrom}
            where ${filters} and ${keysetBefore(sql`m.created_at`, sql`m.user_id`, cursor) ?? sql`true`}
            order by m.created_at desc, m.user_id desc limit ${lim + 1}`,
      sql`select count(*)::int as n from memberships m join users u on u.id = m.user_id where ${filters}`,
      !!cursor,
    );
    return toPage(fetched, lim, (r) => r.userId, toMemberDto, total);
  },

  async countMembers(ctx) {
    requireStaff(ctx);
    const r = await one<{ all: number; admin: number; staff: number; invited: number }>(
      ctx.db,
      sql`select count(*)::int as "all", (count(*) filter (where m.role in ('owner', 'admin')))::int as admin,
                 (count(*) filter (where m.role = 'member'))::int as staff,
                 (count(*) filter (where m.status = 'invited'))::int as invited
          from memberships m join users u on u.id = m.user_id where m.org_id = ${orgOf(ctx)}`,
    );
    return r ?? { all: 0, admin: 0, staff: 0, invited: 0 };
  },

  async getMember(ctx, userId) {
    const u = userOf(ctx);
    const id = parse(idSchema, userId);
    if (!isStaff(u.role) && id !== u.userId) throw notFound('Member');
    return toMemberDto(await memberRow(ctx.db, orgOf(ctx), id));
  },

  async invite(ctx, input) {
    const actor = requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const p = parse(
      z.object({
        emails: z.array(z.email().max(254)).min(1).max(200),
        role: z.enum(['owner', 'admin', 'support', 'member']),
        groupId: idSchema.nullish(),
        provisionMachine: z.boolean().optional(),
      }),
      input,
    );
    if (p.role === 'owner')
      throw new AppError('VALIDATION', 'Transfer ownership instead of inviting an owner', { field: 'role' });
    const emails = [...new Set(p.emails.map(normalizeEmail))];
    return inTx(ctx, async (c) => {
      const org = await loadOrg(c.db, orgId);
      if (p.groupId) {
        const g = await one(c.db, sql`select id from groups where id = ${p.groupId} and org_id = ${orgId}`);
        if (!g) throw notFound('Group');
      }
      const existing = await rows<{ email: string; userId: string; status: string | null }>(
        c.db,
        sql`select u.email, u.id as "userId", m.status from users u
            left join memberships m on m.user_id = u.id and m.org_id = ${orgId}
            where u.email = any(${arr(emails)}::text[])`,
      );
      const byEmail = new Map(existing.map((e) => [e.email, e]));
      const skipped: string[] = [];
      const audits: Parameters<typeof writeAudit>[1] = [];
      const base = actorFields(c);
      let invited = 0;
      for (const email of emails) {
        const ex = byEmail.get(email);
        if (ex?.status === 'active' || ex?.status === 'suspended') {
          skipped.push(email);
          continue;
        }
        let userId = ex?.userId;
        if (!userId) {
          userId = newId('usr');
          await c.db.execute(
            sql`insert into users (id, email, name, locale) values (${userId}, ${email}, ${email.split('@')[0] ?? email}, ${org.locale})`,
          );
        }
        if (!ex?.status) {
          await c.db.execute(
            sql`insert into memberships (org_id, user_id, role, status) values (${orgId}, ${userId}, ${p.role}::role, 'invited')`,
          );
        } else {
          await c.db.execute(
            sql`update memberships set role = ${p.role}::role where org_id = ${orgId} and user_id = ${userId}`,
          );
        }
        const inviteId = await issueInvite(c.db, {
          orgId,
          orgName: org.name,
          orgLocale: org.locale,
          email,
          role: p.role,
          groupId: p.groupId ?? null,
          provisionMachine: p.provisionMachine ?? true,
          invitedBy: actor.userId,
          inviterName: actor.label,
        });
        audits.push({
          ...base,
          ip: c.ip ?? null,
          action: 'member.invite',
          targetType: 'user',
          targetId: userId,
          targetLabel: email,
          meta: { inviteId, role: p.role, groupId: p.groupId ?? null },
        });
        invited++;
      }
      await writeAudit(c.db, audits);
      return { invited, skipped };
    });
  },

  async acceptInvite(db, input) {
    const p = parse(z.object({ token: z.string().min(10).max(200), userId: idSchema }), input);
    return dbTx(db, async (tx) => {
      const inv = await one<InviteRow>(
        tx,
        sql`${inviteSelect} where i.token_hash = ${sha256(p.token)} for update of i`,
      );
      return completeInvite(tx, inv, p.userId, 'invite');
    });
  },

  async previewInvite(db, token) {
    const t = parse(z.string().min(10).max(200), token);
    const r = await one<{
      orgId: string;
      orgName: string;
      orgLocale: string;
      inviterName: string | null;
      email: string;
      role: Role;
      expiresAt: Date;
      acceptedAt: Date | null;
    }>(
      db,
      sql`select i.org_id as "orgId", o.name as "orgName", o.locale as "orgLocale", u.name as "inviterName", i.email, i.role,
                 i.expires_at as "expiresAt", i.accepted_at as "acceptedAt"
          from invites i join orgs o on o.id = i.org_id left join users u on u.id = i.invited_by
          where i.token_hash = ${sha256(t)} and o.deleted_at is null`,
    );
    if (!r) throw notFound('Invitation');
    return {
      orgId: r.orgId,
      orgName: r.orgName,
      orgLocale: r.orgLocale === 'en' ? 'en' : 'vi',
      inviterName: r.inviterName,
      email: r.email,
      role: r.role,
      expiresAt: r.expiresAt.toISOString(),
      status: r.acceptedAt ? 'accepted' : r.expiresAt.getTime() <= Date.now() ? 'expired' : 'pending',
    };
  },

  async resendInvite(ctx, email) {
    const actor = requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const e = normalizeEmail(parse(z.email().max(254), email));
    await limit(ctx.db, `invite_resend:${orgId}:${e}`, 5, 3600);
    await inTx(ctx, async (c) => {
      const inv = await one<{ id: string; role: Role; groupId: string | null; provisionMachine: boolean }>(
        c.db,
        sql`select id, role, group_id as "groupId", provision_machine as "provisionMachine" from invites
            where org_id = ${orgId} and email = ${e} and accepted_at is null order by created_at desc limit 1`,
      );
      if (!inv) throw notFound('Invitation');
      const org = await loadOrg(c.db, orgId);
      const inviteId = await issueInvite(c.db, {
        orgId,
        orgName: org.name,
        orgLocale: org.locale,
        email: e,
        role: inv.role,
        groupId: inv.groupId,
        provisionMachine: inv.provisionMachine,
        invitedBy: actor.userId,
        inviterName: actor.label,
      });
      const u = await one<{ id: string }>(c.db, sql`select id from users where email = ${e}`);
      await recordAudit(c, {
        action: 'member.invite_resend',
        targetType: 'user',
        targetId: u?.id ?? null,
        targetLabel: e,
        meta: { inviteId },
      });
    });
  },

  async updateMember(ctx, userId, patch) {
    const actor = requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const id = parse(idSchema, userId);
    const p = parse(
      z.strictObject({
        role: z.enum(['owner', 'admin', 'support', 'member']).optional(),
        groupIds: z.array(idSchema).max(100).optional(),
      }),
      patch ?? {},
    );
    return inTx(ctx, async (c) => {
      const m = await rawMembership(c.db, orgId, id);
      const meta: Record<string, unknown> = {};
      if (p.role !== undefined && p.role !== m.role) {
        if (p.role === 'owner')
          throw new AppError('VALIDATION', 'Use transfer ownership to make someone the owner', { field: 'role' });
        if (m.role === 'owner') throw new AppError('FORBIDDEN', "The owner's role cannot be changed");
        if (id === actor.userId) throw new AppError('VALIDATION', 'You cannot change your own role', { field: 'role' });
        await c.db.execute(
          sql`update memberships set role = ${p.role}::role where org_id = ${orgId} and user_id = ${id}`,
        );
        // Privilege change: the member's sessions in this org get a fresh id on their next request.
        await c.db.execute(sql`update sessions set rotate_required = true where org_id = ${orgId} and user_id = ${id}`);
        invalidateCtx({ userId: id });
        meta.role = { from: m.role, to: p.role };
      }
      if (p.groupIds) {
        const ids = [...new Set(p.groupIds)];
        const found = ids.length
          ? await rows<{ id: string }>(
              c.db,
              sql`select id from groups where org_id = ${orgId} and id = any(${arr(ids)}::text[])`,
            )
          : [];
        if (found.length !== ids.length) throw notFound('Group');
        await c.db.execute(
          sql`delete from group_members gm using groups g where gm.group_id = g.id and g.org_id = ${orgId} and gm.user_id = ${id}`,
        );
        if (ids.length) {
          await c.db.execute(
            sql`insert into group_members (group_id, user_id) values ${sql.join(
              ids.map((g) => sql`(${g}, ${id})`),
              sql`, `,
            )}`,
          );
        }
        meta.groupIds = ids;
      }
      if (Object.keys(meta).length) {
        await recordAudit(c, { action: 'member.update', targetType: 'user', targetId: id, targetLabel: m.name, meta });
      }
      return toMemberDto(await memberRow(c.db, orgId, id));
    });
  },

  async listSessions(ctx, userId) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const id = parse(idSchema, userId);
    if (id !== u.userId) requireAdmin(ctx);
    await memberRow(ctx.db, orgId, id);
    const r = await rows<{
      id: string;
      createdAt: Date;
      expiresAt: Date;
      ip: string | null;
      userAgent: string | null;
      mfaPassed: boolean;
    }>(
      ctx.db,
      sql`select left(id, 12) as id, created_at as "createdAt", expires_at as "expiresAt", ip, user_agent as "userAgent", mfa_passed as "mfaPassed"
          from sessions where user_id = ${id} and org_id = ${orgId} and expires_at > now() order by created_at desc limit 50`,
    );
    return r.map((x) => ({ ...x, createdAt: x.createdAt.toISOString(), expiresAt: x.expiresAt.toISOString() }));
  },

  async signOutEverywhere(ctx, userId) {
    const u = userOf(ctx);
    const orgId = orgOf(ctx);
    const id = parse(idSchema, userId);
    if (id !== u.userId) requireAdmin(ctx);
    return inTx(ctx, async (c) => {
      const m = await rawMembership(c.db, orgId, id);
      if (id !== u.userId && m.role === 'owner')
        throw new AppError('FORBIDDEN', "Only the owner can end the owner's sessions");
      const r = await rows<{ id: string }>(
        c.db,
        sql`delete from sessions where user_id = ${id} and org_id = ${orgId} returning id`,
      );
      invalidateCtx({ userId: id });
      await c.db.execute(
        sql`select pg_notify('pc_sessions', ${JSON.stringify({ orgId, userId: id, change: 'sign_out_all' })})`,
      );
      await recordAudit(c, {
        action: 'member.sign_out_all',
        targetType: 'user',
        targetId: id,
        targetLabel: m.name,
        meta: { ended: r.length },
      });
      return { ended: r.length };
    });
  },

  async resetLogin(ctx, userId) {
    const actor = requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const id = parse(idSchema, userId);
    if (id === actor.userId)
      throw new AppError('VALIDATION', 'Use your security settings to change your own sign-in', { field: 'userId' });
    await inTx(ctx, async (c) => {
      const m = await rawMembership(c.db, orgId, id);
      // Admins may reset members/support; only the owner may reset an admin; nobody resets the owner here.
      if (m.role === 'owner' || (m.role === 'admin' && actor.role !== 'owner')) {
        throw new AppError('FORBIDDEN', 'Not allowed to reset this person’s sign-in', { reason: 'role' });
      }
      // Identity is global: refuse when the person also belongs to another organisation.
      const others = await one<{ n: number }>(
        c.db,
        sql`select count(*)::int as n from memberships where user_id = ${id} and org_id <> ${orgId} and status <> 'suspended'`,
      );
      if ((others?.n ?? 0) > 0)
        throw new AppError('FORBIDDEN', 'This person also belongs to another organisation', {
          reason: 'multi_org_user',
        });
      await c.db.execute(sql`delete from totp_secrets where user_id = ${id}`);
      await c.db.execute(sql`delete from webauthn_credentials where user_id = ${id}`);
      await c.db.execute(sql`delete from recovery_codes where user_id = ${id}`);
      await c.db.execute(sql`delete from sessions where user_id = ${id}`);
      invalidateCtx({ userId: id });
      await recordAudit(c, {
        action: 'member.reset_login',
        targetType: 'user',
        targetId: id,
        targetLabel: m.name,
        result: 'warn',
      });
    });
  },

  async offboardPreview(ctx, userId) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    await memberRow(ctx.db, orgId, userId);
    const [ms, ags] = await Promise.all([
      rows<{ id: string; name: string; kind: string; status: string }>(
        ctx.db,
        sql`select id, name, kind, status from machines where org_id = ${orgId} and owner_user_id = ${userId} order by name`,
      ),
      rows<{ id: string; name: string; status: string }>(
        ctx.db,
        sql`select id, name, status from ai_agents where org_id = ${orgId} and owner_user_id = ${userId} order by name`,
      ),
    ]);
    return { machines: ms, agents: ags };
  },

  async offboard(ctx, userId, input) {
    const actor = requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const id = parse(idSchema, userId);
    const p = parse(
      z.object({
        machine: z.enum(['transfer', 'keep_off', 'delete_30d']),
        transferTo: idSchema.optional(),
        agentsTo: idSchema.nullish(),
      }),
      input,
    );
    if (id === actor.userId) throw new AppError('VALIDATION', 'You cannot offboard yourself', { field: 'userId' });
    await inTx(ctx, (c) => offboardMember(c, orgId, id, p, actor.userId));
  },

  async reactivate(ctx, userId) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const id = parse(idSchema, userId);
    await inTx(ctx, (c) => reactivateMember(c, orgId, id));
  },

  async listGroups(ctx): Promise<GroupDto[]> {
    requireStaff(ctx);
    const orgId = orgOf(ctx);
    return rows<GroupDto>(
      ctx.db,
      sql`select g.id, g.name, g.template_id as "templateId", g.auto_provision as "autoProvision",
                 (select count(*)::int from group_members gm join memberships m on m.user_id = gm.user_id and m.org_id = g.org_id
                  where gm.group_id = g.id and m.status <> 'suspended') as "memberCount"
          from groups g where g.org_id = ${orgId} order by g.name`,
    );
  },

  async createGroup(ctx, input) {
    requireAdmin(ctx);
    const orgId = orgOf(ctx);
    const p = parse(
      z.object({
        name: z.string().transform(cleanName).pipe(z.string().min(1).max(60)),
        templateId: idSchema.nullish(),
        autoProvision: z.boolean().optional(),
      }),
      input,
    );
    const id = newId('grp');
    try {
      return await inTx(ctx, async (c) => {
        if (p.templateId) {
          const t = await one(c.db, sql`select id from templates where id = ${p.templateId} and org_id = ${orgId}`);
          if (!t) throw notFound('Template');
        }
        await c.db.execute(
          sql`insert into groups (id, org_id, name, template_id, auto_provision) values (${id}, ${orgId}, ${p.name}, ${p.templateId ?? null}, ${p.autoProvision ?? false})`,
        );
        await recordAudit(c, { action: 'group.create', targetType: 'group', targetId: id, targetLabel: p.name });
        return {
          id,
          name: p.name,
          memberCount: 0,
          templateId: p.templateId ?? null,
          autoProvision: p.autoProvision ?? false,
        };
      });
    } catch (e) {
      if (isUniqueViolation(e))
        throw new AppError('CONFLICT', 'A group with this name already exists', { field: 'name' });
      throw e;
    }
  },
};
