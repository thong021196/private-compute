/**
 * Request-scoped data loaders for server components. React `cache` dedupes them within one render, so a layout
 * and its page share a single query (e.g. the shell row, the user's machine list). Each loader resolves the
 * request context through the (also cached) `getCtx()`.
 */
import 'server-only';
import { agents, machines, orgs } from '@pc/core';
import { cache } from 'react';
import { getCtx } from './session';

/** Admin console shell: org + my orgs + my name/email + sidebar totals in one query (layout and pages share it). */
export const loadAdminShell = cache(async () => orgs.shell(await getCtx(), { counts: true }));

/** Employee portal shell: org + my orgs + my name/email + account card (factors, devices) in one query. */
export const loadUserShell = cache(async () => orgs.shell(await getCtx(), { account: true }));

/** Machines the signed-in user can use (owned, granted, running their agents), first 100. */
export const loadMyMachines = cache(async () => machines.listMachines(await getCtx(), { mine: true, limit: 100 }));

/** Agents visible to the user (members: their own), first 100. */
export const loadVisibleAgents = cache(async () => agents.listAgents(await getCtx(), { limit: 100 }));
