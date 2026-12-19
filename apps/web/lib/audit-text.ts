import type { AuditDto } from '@pc/core';

type TD = (key: string, vars?: Record<string, string | number>, fallback?: string) => string;

/** Translation key fragment for an audit action ("machine.add_physical" → "machine_add_physical"). */
export const actionKey = (action: string) => action.replace(/\./g, '_');

/** Who did it, in the reader's language ("system" rows from the platform become "Hệ thống" / "System"). */
export function actorName(e: Pick<AuditDto, 'actorType' | 'actorLabel'>, td: TD): string {
  return e.actorType === 'system' || !e.actorLabel ? td('common.system') : e.actorLabel;
}

/** Short label for the action column, e.g. "Accepted screen viewing". */
export function auditLabel(e: Pick<AuditDto, 'action'> & { meta?: AuditDto['meta'] }, td: TD): string {
  const tool = e.action === 'agent.action' && typeof e.meta?.tool === 'string' ? e.meta.tool : null;
  const label = td(`audit.label.${actionKey(e.action)}`, undefined, td('audit.otherAction'));
  if (tool) return td(`audit.tool.${tool}`, undefined, label);
  return label;
}

/** Full sentence for activity feeds, e.g. "Tran Lan accepted a screen-view request on Lan’s computer". */
export function auditSentence(
  e: Pick<AuditDto, 'action' | 'actorType' | 'actorLabel' | 'targetLabel' | 'meta' | 'result'>,
  td: TD,
): string {
  const vars: Record<string, string | number> = {
    actor: actorName(e, td),
    target: e.targetLabel || '',
  };
  for (const [k, v] of Object.entries(e.meta ?? {})) if (typeof v === 'string' || typeof v === 'number') vars[k] = v;
  const key = `audit.sentence.${actionKey(e.action)}`;
  const fallback = `${vars.actor} · ${auditLabel(e, td)}${e.targetLabel ? ` · ${e.targetLabel}` : ''}`;
  const s = td(key, vars, fallback);
  return s.includes('{') ? fallback : s;
}

export const resultTone = (r: AuditDto['result']) =>
  r === 'ok' ? 'green' : r === 'blocked' || r === 'failed' ? 'red' : 'amber';
