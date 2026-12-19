'use client';

import { useState } from 'react';
import { post } from '@/lib/client-api';
import { useT } from '../i18n/I18nProvider';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';

export function ResendInvite({ email, label }: { email: string; label?: string }) {
  const { t } = useT();
  const toast = useToast();
  const errMsg = useApiError();
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-secondary btn-sm"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await post('/members/resend', { email });
          toast({ message: t('overview.attn.resent', { who: label ?? email }) });
        } catch (e) {
          toast({ message: errMsg(e), tone: 'err' });
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? <span className="spin" aria-hidden="true" /> : null}
      {t('overview.attn.resend')}
    </button>
  );
}
