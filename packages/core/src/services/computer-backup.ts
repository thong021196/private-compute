/**
 * File backups of Ubuntu computers people added themselves or that run on an Ubuntu server (`filesBackedUp`). Each computer has its own restic repository, encrypted
 * with its own password, in the storage named by PC_BACKUP_REMOTE. The computer reaches it only through the gateway,
 * with a pass that lasts for one job, can add but never delete, and opens no other computer's repository. Without
 * PC_BACKUP_REMOTE there are no such backups and the screens say so.
 */
import { sql } from 'drizzle-orm';
import type { Db } from '../db';
import { newId } from '../ids';
import { randomToken } from '../lib/crypto';
import { env } from '../lib/env';
import { signInternalToken, verifyInternalToken } from '../lib/internal-token';
import { decryptSecret, encryptSecret, SECRET_CONTEXT } from '../lib/secret-box';
import { arr, one, rows } from '../lib/sql';
import { dbTx } from '../lib/tx';
import { filesBackedUp } from '../lib/ubuntu-servers';
import { createJobs, linuxOs } from './machines';

const AUDIENCE = 'computer_backup';
const PASS_MS = 12 * 3_600_000;
const EVERY_HOURS = 20; // once a day, at whatever time the computer is on
const RETRY_HOURS = 2;
const START_AT_ONCE = 100; // per maintenance pass, so that not everyone uploads at the same time
const KEEP_AFTER_REMOVAL_DAYS = 30;

export interface Repository {
  id: string;
  orgId: string;
  password: string;
}

/** What the computer's agent gets with a backup or restore job. Never stored. */
export interface RepositoryPass {
  url: string;
  password: string;
}

async function repository(db: Db, orgId: string, machineId: string): Promise<Repository> {
  await db.execute(
    sql`insert into computer_backups (machine_id, org_id, password)
        values (${machineId}, ${orgId}, ${encryptSecret(randomToken(32), SECRET_CONTEXT.computerBackup(machineId))})
        on conflict do nothing`,
  );
  return (await findRepository(db, orgId, machineId)) as Repository;
}

async function findRepository(db: Db, orgId: string, machineId: string): Promise<Repository | null> {
  const r = await one<{ password: string }>(
    db,
    sql`select password from computer_backups where machine_id = ${machineId} and org_id = ${orgId}`,
  );
  if (!r) return null;
  return { id: machineId, orgId, password: decryptSecret(r.password, SECRET_CONTEXT.computerBackup(machineId)) };
}

type Job = { type: string; machineId: string | null; payload: Record<string, unknown> };

/** Adds the pass to backup and file-restore jobs of these computers, at the moment their agent collects them. */
async function withRepositoryPass<T extends Job>(db: Db, hostId: string, jobs: T[]): Promise<T[]> {
  const ids = jobs.filter((j) => j.type === 'backup' || j.type === 'restore_file').map((j) => j.machineId);
  if (ids.length === 0) return jobs;
  const computers = await rows<{ id: string; orgId: string }>(
    db,
    sql`select m.id, m.org_id as "orgId" from machines m join hosts h on h.id = m.host_id
        where m.id = any(${arr(ids as string[])}::text[]) and ${filesBackedUp}`,
  );
  return Promise.all(
    jobs.map(async (j) => {
      const m = computers.find((c) => c.id === j.machineId && ids.includes(c.id));
      if (!m || (j.type !== 'backup' && j.type !== 'restore_file')) return j;
      // A file may be restored onto another computer than the one it was backed up from (`sourceMachineId`).
      const id = typeof j.payload.sourceMachineId === 'string' ? j.payload.sourceMachineId : m.id;
      const repo = await repository(db, m.orgId, id);
      const pass = signInternalToken({
        aud: AUDIENCE,
        orgId: m.orgId,
        hostId,
        repositoryId: id,
        write: j.type === 'backup',
        exp: Date.now() + PASS_MS,
      });
      const url = new URL(`${env.gatewayUrl}/v1/computer-backups/${id}/`);
      url.username = 'pc';
      url.password = pass;
      const access: RepositoryPass = { url: url.toString(), password: repo.password };
      return { ...j, payload: { ...j.payload, repository: access } };
    }),
  );
}

function checkRepositoryPass(pass: string, repositoryId: string): { orgId: string; write: boolean } | null {
  const p = verifyInternalToken(pass, AUDIENCE, { maxTtlMs: PASS_MS });
  return p && p.repositoryId === repositoryId ? { orgId: p.orgId, write: p.write === true } : null;
}

/** Counts an upload against the computer's allowance; false = it does not fit. */
async function chargeRepository(db: Db, repositoryId: string, bytes: number): Promise<boolean> {
  const r = await one<{ ok: number }>(
    db,
    sql`update computer_backups set used_bytes = used_bytes + ${bytes}
        where machine_id = ${repositoryId} and used_bytes + ${bytes} <= ${env.computerBackupQuotaBytes} returning 1 as ok`,
  );
  return !!r;
}

/** Starts the daily backup of every such computer that is on and was not backed up in the last hours. */
async function runComputerBackups(db: Db): Promise<{ jobs: number }> {
  if (!env.computerBackups) return { jobs: 0 };
  return dbTx(db, async (tx) => {
    const due = await rows<{ id: string; orgId: string; hostId: string; externalRef: string }>(
      tx,
      sql`select m.id, m.org_id as "orgId", m.host_id as "hostId", m.external_ref as "externalRef"
          from machines m join hosts h on h.id = m.host_id join orgs o on o.id = m.org_id
          where ${filesBackedUp} and m.status = 'running' and h.status = 'online' and o.deleted_at is null and ${linuxOs(sql`m.os`)}
            and not exists (select 1 from backups b where b.machine_id = m.id
                  and b.started_at > now() - make_interval(hours => case when b.status = 'failed' then ${RETRY_HOURS}::int else ${EVERY_HOURS}::int end))
          order by m.last_backup_at nulls first, m.id limit ${START_AT_ONCE} for update of m skip locked`,
    );
    for (const m of due) await startComputerBackup(tx, m, null);
    return { jobs: due.length };
  });
}

async function startComputerBackup(
  tx: Db,
  m: { id: string; orgId: string; hostId: string | null; externalRef: string | null },
  createdBy: string | null,
): Promise<string> {
  const backupId = newId('bak');
  await tx.execute(
    sql`insert into backups (id, org_id, machine_id, status) values (${backupId}, ${m.orgId}, ${m.id}, 'running')`,
  );
  const [jobId] = await createJobs(tx, [
    {
      orgId: m.orgId,
      hostId: m.hostId,
      machineId: m.id,
      type: 'backup',
      payload: { machineId: m.id, externalRef: m.externalRef, backupId },
      createdBy,
    },
  ]);
  return jobId as string;
}

export type RepositoryChore = { repository: Repository; delete: boolean };

/**
 * One repository that needs attention, or null: drop old copies once a week, or delete everything 30 days after the
 * computer was removed. The gateway does the work, because the computers themselves may not delete anything.
 */
async function nextRepositoryChore(db: Db): Promise<RepositoryChore | null> {
  await db.execute(
    sql`update computer_backups c set removed_at = now() where removed_at is null
        and not exists (select 1 from machines m join orgs o on o.id = m.org_id where m.id = c.machine_id and o.deleted_at is null)`,
  );
  const r = await one<{ id: string; orgId: string; removed: boolean }>(
    db,
    sql`update computer_backups set tidied_at = now()
        where machine_id = (
          select machine_id from computer_backups
          where case when removed_at is null then tidied_at < now() - interval '7 days'
                else removed_at < now() - make_interval(days => ${KEEP_AFTER_REMOVAL_DAYS}) and tidied_at < now() - interval '1 day' end
          order by tidied_at limit 1 for update skip locked)
        returning machine_id as id, org_id as "orgId", removed_at is not null as removed`,
  );
  const found = r && (await findRepository(db, r.orgId, r.id));
  return found ? { repository: found, delete: r.removed } : null;
}

/** After tidying: the real size, and which copies are left. After deleting (`null`): the repository is gone. */
async function finishRepositoryChore(
  db: Db,
  repositoryId: string,
  left: { bytes: number; snapshots: string[] } | null,
): Promise<void> {
  if (!left) {
    await db.execute(sql`delete from computer_backups where machine_id = ${repositoryId}`);
    return;
  }
  await db.execute(sql`update computer_backups set used_bytes = ${left.bytes} where machine_id = ${repositoryId}`);
  await db.execute(
    sql`delete from backups where machine_id = ${repositoryId} and status = 'ok' and location is not null
        and location <> all(${arr(left.snapshots)}::text[]) and finished_at < now() - interval '1 day'`,
  );
}

/** Everything the gateway needs, bound to its database. */
export const computerBackups = (db: Db) => ({
  addPass: <T extends Job>(hostId: string, jobs: T[]) => withRepositoryPass(db, hostId, jobs),
  check: checkRepositoryPass,
  find: (orgId: string, repositoryId: string) => findRepository(db, orgId, repositoryId),
  charge: (repositoryId: string, bytes: number) => chargeRepository(db, repositoryId, bytes),
  start: () => runComputerBackups(db),
  nextChore: () => nextRepositoryChore(db),
  finishChore: (repositoryId: string, left: { bytes: number; snapshots: string[] } | null) =>
    finishRepositoryChore(db, repositoryId, left),
});
export type ComputerBackups = ReturnType<typeof computerBackups>;
