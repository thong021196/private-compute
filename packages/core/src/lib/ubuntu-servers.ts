/** Where computers on an Ubuntu server (platform `incus`) differ from virtual ones. In the queries, `h` is hosts. */
import { sql } from 'drizzle-orm';

/**
 * Disk space for new computers. A virtual computer's disk counts once it is written; one that is being made is not
 * written yet. On an Ubuntu server a computer's space is set aside for it, used or not.
 */
export const freeDiskGb = sql`(h.disk_gb - case when h.platform = 'incus'
    then (select coalesce(sum(x.disk_gb), 0) from machines x where x.host_id = h.id and x.status <> 'deleting')
    else h.disk_used_gb + (select coalesce(sum(x.disk_gb), 0) from machines x where x.host_id = h.id and x.status = 'creating')
  end)::int`;

/**
 * Whose files are backed up one by one, away from the computer (services/computer-backup.ts): added computers, and those
 * on an Ubuntu server, where a copy of the whole computer would stay on the same server.
 */
export const FILES_BACKED_UP: readonly (string | null)[] = ['pc', 'incus'];
export const filesBackedUp = sql`(h.platform in ('pc', 'incus'))`;
