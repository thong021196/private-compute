'use client';

import { useT } from '../i18n/I18nProvider';
import { CopyButton } from '../ui/CopyButton';

/** How a template comes to exist: always on the server, never by filling in a form here. */
export function TemplateHelp({ gatewayUrl, open }: { gatewayUrl: string; open: boolean }) {
  const { t } = useT();
  const command = `curl -fsSL ${gatewayUrl}/install/linux | sudo sh -s -- --ubuntu-template`;
  return (
    <details className="card" open={open} style={{ marginTop: 16 }}>
      <summary className="card-b h3" style={{ cursor: 'pointer' }}>
        {t('templates.how.title')}
      </summary>
      <div className="card-b" style={{ display: 'grid', gap: 20, paddingTop: 0 }}>
        <section>
          <h3 className="t1">{t('templates.how.ubuntu')}</h3>
          <p className="small muted">{t('templates.how.ubuntuD')}</p>
          <div className="code">{command}</div>
          <div style={{ marginTop: 12 }}>
            <CopyButton text={command} label={t('templates.how.copy')} />
          </div>
        </section>
        <section>
          <h3 className="t1">{t('templates.how.windows')}</h3>
          <p className="small muted">{t('templates.how.proxmox')}</p>
          <p className="small muted">{t('templates.how.hyperv')}</p>
        </section>
      </div>
    </details>
  );
}
