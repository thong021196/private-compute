import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { one } from '../src/lib/sql';
import { fold } from '../src/lib/text';
import { createTestDb, seedOrg, type TestDb } from '../src/testing';

let t: TestDb;
beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t?.drop();
});

describe('test database + migrations', () => {
  it('is migrated and has pc_fold matching JS fold()', async () => {
    const samples = [
      'Máy của Lan',
      'ĐỖ HÀ',
      'Nguyễn Minh',
      'Phạm Thu',
      'Bùi Khoa',
      'Hoàng Mai',
      'Trợ lý Kế toán',
      'Ẵ Ỡ ữ ự ỹ',
    ];
    for (const s of samples) {
      const r = await one<{ f: string }>(t.db, sql`select pc_fold(${s}) as f`);
      expect(r?.f).toBe(fold(s));
    }
  });

  it('seedOrg creates a usable org', async () => {
    const o = await seedOrg(t.db, { machines: true, agents: true });
    expect(o.templateIds).toHaveLength(5);
    expect(o.hostIds).toHaveLength(1);
    expect(o.agentId).toBeTruthy();
    expect(o.ctx.admin.actor).toMatchObject({ type: 'user', role: 'admin', orgId: o.orgId });
  });

  it('two test DBs are isolated', async () => {
    const t2 = await createTestDb();
    try {
      await seedOrg(t2.db);
      const a = await one<{ n: number }>(t.db, sql`select count(*)::int as n from orgs`);
      const b = await one<{ n: number }>(t2.db, sql`select count(*)::int as n from orgs`);
      expect(b?.n).toBe(1);
      expect(a?.n).toBe(1);
    } finally {
      await t2.drop();
    }
  });
});
