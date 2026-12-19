'use client';

import { useEffect, useState } from 'react';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';

export const OPEN_CMD_EVENT = 'pc:open-cmd';

export function FindButton() {
  const { t } = useT();
  const [mac, setMac] = useState(true);
  useEffect(() => {
    setMac(/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent));
  }, []);
  return (
    <button
      type="button"
      className="find"
      aria-keyshortcuts={mac ? 'Meta+K' : 'Control+K'}
      onClick={() => window.dispatchEvent(new CustomEvent(OPEN_CMD_EVENT))}
    >
      <Icon name="search" />
      <span>{t('nav.find')}</span>
      <span className="kbd" aria-hidden="true">
        {mac ? '⌘K' : 'Ctrl K'}
      </span>
    </button>
  );
}
