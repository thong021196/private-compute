'use client';

import { type ReactNode, useState } from 'react';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';

export interface OpsOrg {
  id: string;
  name: string;
  slug: string;
  plan: string;
  users: number;
  agents: number;
  hosts: number;
  hostsOffline: number;
  agentVersion: string;
  createdAt: string;
}

/** Operator org table with a details rail. Operators see counts only, never customer data. */
export function OrgTable({ items, latest, pager }: { items: OpsOrg[]; latest: string; pager: ReactNode }) {
  const { t, td, fmt } = useT();
  const [sel, setSel] = useState(0);
  const d = items[sel] ?? null;
  const tone = (o: OpsOrg) =>
    o.hostsOffline > 0
      ? 'red'
      : o.agentVersion && latest && o.agentVersion.localeCompare(latest, 'en', { numeric: true }) < 0
        ? 'amber'
        : 'green';
  const label = (o: OpsOrg) =>
    o.hostsOffline > 0
      ? t('ops.st.offline', { count: o.hostsOffline })
      : o.agentVersion && latest && o.agentVersion.localeCompare(latest, 'en', { numeric: true }) < 0
        ? t('ops.st.old')
        : t('ops.st.ok');
  return (
    <div className="split">
      <div className="col" style={{ flexBasis: 640 }}>
        <div className="tbl">
          <table className="t">
            <thead>
              <tr>
                <th scope="col" style={{ width: '30%' }}>
                  {t('ops.col.org')}
                </th>
                <th scope="col" style={{ width: '12%' }} className="r">
                  {t('ops.col.users')}
                </th>
                <th scope="col" style={{ width: '12%' }} className="r">
                  {t('ops.col.ai')}
                </th>
                <th scope="col" style={{ width: '14%' }} className="r">
                  {t('ops.col.hosts')}
                </th>
                <th scope="col" style={{ width: '12%' }}>
                  {t('ops.col.version')}
                </th>
                <th scope="col" style={{ width: '20%' }}>
                  {t('ops.col.status')}
                </th>
              </tr>
            </thead>
            <tbody>
              {items.map((o, i) => (
                <tr key={o.id} className={i === sel ? 'sel' : undefined}>
                  <td>
                    <button type="button" className="row-btn" onClick={() => setSel(i)} aria-pressed={i === sel}>
                      <span className="cell-main" style={{ display: 'block' }}>
                        {o.name}
                      </span>
                      <span className="cell-sub mono">{o.slug}</span>
                    </button>
                  </td>
                  <td className="r num">{fmt.num(o.users)}</td>
                  <td className="r num">{fmt.num(o.agents)}</td>
                  <td className="r num">{fmt.num(o.hosts)}</td>
                  <td className="num small">{o.agentVersion || t('common.dash')}</td>
                  <td>
                    <span className="st small">
                      <span className={`dot d-${tone(o)}`} aria-hidden="true" />
                      {label(o)}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {items.length === 0 ? (
            <div className="empty">
              <div className="h3">{t('ops.emptyT')}</div>
              <div className="small muted">{t('ops.emptyD')}</div>
            </div>
          ) : null}
        </div>
        {pager}
      </div>
      <div className="rail">
        <section className="card" aria-labelledby="od-h" aria-live="polite">
          <div className="card-h">
            <div>
              <div className="small muted">{t('ops.detail')}</div>
              <h2 id="od-h" className="h2">
                {d?.name ?? t('common.dash')}
              </h2>
            </div>
            {d ? <span className="badge">{td(`nav.planName.${d.plan}`, undefined, d.plan)}</span> : null}
          </div>
          {d ? (
            <>
              <div className="card-b">
                <dl className="kv">
                  <dt>{t('ops.d.id')}</dt>
                  <dd className="mono">{d.id}</dd>
                  <dt>{t('ops.col.users')}</dt>
                  <dd className="num">{fmt.num(d.users)}</dd>
                  <dt>{t('ops.col.ai')}</dt>
                  <dd className="num">{fmt.num(d.agents)}</dd>
                  <dt>{t('ops.col.hosts')}</dt>
                  <dd>
                    {d.hostsOffline
                      ? t('ops.d.hostsOff', { count: d.hosts, off: d.hostsOffline })
                      : t('ops.d.hostsOk', { count: d.hosts })}
                  </dd>
                  <dt>{t('ops.col.version')}</dt>
                  <dd className="num">{d.agentVersion || t('common.dash')}</dd>
                  <dt>{t('ops.d.since')}</dt>
                  <dd>{fmt.date(d.createdAt)}</dd>
                </dl>
              </div>
              <div className="card-b" style={{ paddingTop: 0 }}>
                <div className="note">
                  <Icon name="lock" />
                  <span>{t('ops.d.noAccess')}</span>
                </div>
              </div>
            </>
          ) : (
            <div className="card-b small muted">{t('ops.d.pick')}</div>
          )}
        </section>
      </div>
    </div>
  );
}
