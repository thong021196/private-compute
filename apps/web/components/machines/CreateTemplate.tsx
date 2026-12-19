'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { post } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { Modal } from '../ui/Modal';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

export function CreateTemplate() {
  const { t } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [form, setForm] = useState({ name: '', os: 'Windows 11 Pro', apps: '', sourceRef: '', forAgents: false });
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((f) => ({ ...f, [k]: e.target.type === 'checkbox' ? e.target.checked : e.target.value }));
  const valid = form.name.trim() && form.os.trim() && form.sourceRef.trim();
  return (
    <>
      <button type="button" className="btn btn-secondary" onClick={() => setOpen(true)}>
        <Icon name="plus" />
        {t('templates.create')}
      </button>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title={t('templates.create')}
        footer={
          <>
            <span className="small muted">{t('templates.createHint')}</span>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!valid || busy}
              onClick={async () => {
                setBusy(true);
                setErr(null);
                try {
                  await post('/templates', {
                    ...form,
                    name: form.name.trim(),
                    os: form.os.trim(),
                    apps: form.apps.trim(),
                    sourceRef: form.sourceRef.trim(),
                  });
                  setOpen(false);
                  toast({ message: t('templates.created', { name: form.name.trim() }) });
                  setForm({ name: '', os: 'Windows 11 Pro', apps: '', sourceRef: '', forAgents: false });
                  router.refresh();
                } catch (e) {
                  setErr(errMsg(e));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {busy ? <span className="spin" aria-hidden="true" /> : null}
              {t('templates.save')}
            </button>
          </>
        }
      >
        <div style={{ display: 'grid', gap: 14 }}>
          <label className="field">
            <span className="lbl">{t('templates.name')}</span>
            <input
              className="input"
              value={form.name}
              onChange={set('name')}
              maxLength={60}
              placeholder={t('templates.namePh')}
              data-autofocus
            />
          </label>
          <div className="grid g2">
            <label className="field">
              <span className="lbl">{t('templates.os')}</span>
              <input className="input" value={form.os} onChange={set('os')} maxLength={60} />
            </label>
            <label className="field">
              <span className="lbl">{t('templates.source')}</span>
              <input
                className="input mono"
                value={form.sourceRef}
                onChange={set('sourceRef')}
                placeholder="9001 · D:\\Templates\\office.vhdx"
              />
            </label>
          </div>
          <label className="field">
            <span className="lbl">{t('templates.apps')}</span>
            <input className="input" value={form.apps} onChange={set('apps')} placeholder={t('templates.appsPh')} />
            <span className="help">{t('templates.sourceHelp')}</span>
          </label>
          <label className="set" style={{ padding: 0, border: 0, minHeight: 0 }}>
            <span>
              <span className="t1" style={{ display: 'block' }}>
                {t('templates.forAgents')}
              </span>
              <span className="t2" style={{ display: 'block' }}>
                {t('templates.forAgentsD')}
              </span>
            </span>
            <input type="checkbox" className="sw" checked={form.forAgents} onChange={set('forAgents')} />
          </label>
          {err ? (
            <div className="note err" role="alert">
              <Icon name="alert" />
              <span>{err}</span>
            </div>
          ) : null}
        </div>
      </Modal>
    </>
  );
}
