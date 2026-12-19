'use client';

import type { AuditDto } from '@pc/core';
import { type ReactNode, useRef, useState } from 'react';
import { actorName, auditLabel, auditSentence, resultTone } from '@/lib/audit-text';
import { jobErrorMessage } from '@/lib/job-errors';
import { useT } from '../i18n/I18nProvider';
import { initials } from '../ui/Status';

/** Audit table with a selectable row and a details rail (Properties of the event + raw JSON). */
export function AuditView({ items, pager }: { items: AuditDto[]; pager: ReactNode }) {
  const { t, td, fmt } = useT();
  const [sel, setSel] = useState(0);
  const rail = useRef<HTMLDivElement>(null);
  const e = items[sel] ?? null;
  const pick = (i: number) => {
    setSel(i);
    // On narrow screens the details sit below the table: bring them into view.
    if (window.matchMedia('(max-width: 900px)').matches) {
      const smooth = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      requestAnimationFrame(() =>
        rail.current?.scrollIntoView({ block: 'start', behavior: smooth ? 'smooth' : 'auto' }),
      );
    }
  };
  return (
    <div className="split">
      <div className="col" style={{ flexBasis: 640 }}>
        <div className="tbl">
          <table className="t">
            <thead>
              <tr>
                <th scope="col" style={{ width: '15%' }}>
                  {t('audit.col.at')}
                </th>
                <th scope="col" className="hide-sm" style={{ width: '22%' }}>
                  {t('audit.col.who')}
                </th>
                <th scope="col" style={{ width: '27%', minWidth: 180 }}>
                  {t('audit.col.action')}
                </th>
                <th scope="col" style={{ width: '20%', minWidth: 140 }}>
                  {t('audit.col.target')}
                </th>
                <th scope="col" style={{ width: '16%' }}>
                  {t('audit.col.result')}
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((x, i) => (
                <tr key={x.id} className={i === sel ? 'sel' : undefined} aria-selected={i === sel}>
                  <td className="num small nw">{fmt.cal(x.at)}</td>
                  <td className="hide-sm">
                    <span className="st">
                      <span className={`av${x.actorType === 'agent' ? ' ai' : ''}`} aria-hidden="true">
                        {x.actorType === 'agent'
                          ? 'AI'
                          : x.actorType === 'system' || x.actorType === 'host'
                            ? 'HT'
                            : initials(x.actorLabel)}
                      </span>
                      <span className="small">{actorName(x, td)}</span>
                    </span>
                  </td>
                  <td>
                    <button type="button" className="row-btn" onClick={() => pick(i)} aria-pressed={i === sel}>
                      <span className="cell-main">{auditLabel(x, td)}</span>
                      <span className="cell-sub show-sm">{actorName(x, td)}</span>
                    </button>
                  </td>
                  <td className="small muted">{x.targetLabel || t('common.dash')}</td>
                  <td>
                    <span className="st small">
                      <span className={`dot d-${resultTone(x.result)}`} aria-hidden="true" />
                      {t(`common.result.${x.result}`)}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {items.length === 0 ? (
            <div className="empty">
              <div className="h3">{t('audit.emptyT')}</div>
              <div className="small muted">{t('audit.emptyD')}</div>
            </div>
          ) : null}
        </div>
        {pager}
      </div>
      <div className="rail" ref={rail} style={{ scrollMarginTop: 16 }}>
        <section className="card" aria-labelledby="ev-h" aria-live="polite">
          <div className="card-h">
            <div>
              <div className="small muted">{t('audit.detail')}</div>
              <h2 id="ev-h" className="h2">
                {e ? auditLabel(e, td) : t('common.dash')}
              </h2>
            </div>
          </div>
          {e ? (
            <>
              <div className="card-b">
                <dl className="kv">
                  <dt>{t('audit.d.at')}</dt>
                  <dd className="num">{fmt.dateTime(e.at)}</dd>
                  <dt>{t('audit.d.who')}</dt>
                  <dd>
                    {e.actorType === 'system'
                      ? actorName(e, td)
                      : `${actorName(e, td)} · ${t(`audit.kind.${e.actorType}`)}`}
                  </dd>
                  <dt>{t('audit.d.target')}</dt>
                  <dd>{e.targetLabel || t('common.dash')}</dd>
                  <dt>{t('audit.d.from')}</dt>
                  <dd className={e.ip ? 'mono' : undefined}>{e.ip ?? t('common.dash')}</dd>
                  <dt>{t('audit.d.result')}</dt>
                  <dd>{t(`common.result.${e.result}`)}</dd>
                  {typeof e.meta?.errorCode === 'string' ? (
                    <>
                      <dt>{t('audit.d.reason')}</dt>
                      <dd>{jobErrorMessage(td, { errorCode: e.meta.errorCode })}</dd>
                    </>
                  ) : null}
                </dl>
                <p className="small" style={{ margin: '14px 0 0' }}>
                  {auditSentence(e, td)}
                </p>
              </div>
              <div className="card-b" style={{ paddingTop: 0 }}>
                <div style={{ fontSize: 12, color: 'var(--g900)', marginBottom: 6 }}>{t('audit.d.raw')}</div>
                <div className="code" style={{ fontSize: 12, lineHeight: '18px' }}>
                  {JSON.stringify(
                    {
                      id: e.id,
                      at: e.at,
                      actorType: e.actorType,
                      actor: e.actorLabel,
                      action: e.action,
                      targetType: e.targetType,
                      target: e.targetLabel,
                      result: e.result,
                      ip: e.ip,
                      meta: e.meta,
                    },
                    null,
                    2,
                  )}
                </div>
              </div>
            </>
          ) : (
            <div className="card-b small muted">{t('audit.d.pick')}</div>
          )}
        </section>
      </div>
    </div>
  );
}
