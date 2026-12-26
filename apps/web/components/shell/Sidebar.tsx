'use client';

import { usePathname, useRouter } from 'next/navigation';
import { useState } from 'react';
import Link from '@/components/ui/Link';
import { post } from '@/lib/client-api';
import { Icon, type IconName } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { LangSwitch } from '../ui/LangSwitch';
import { initials } from '../ui/Status';
import { useToast } from '../ui/Toast';
import { useApiError } from '../ui/useApiError';
import { usePopover } from '../ui/usePopover';

export interface SidebarProps {
  variant: 'admin' | 'employee' | 'operator';
  org: { id: string; name: string; sub: string };
  orgs: { id: string; name: string; role: string }[];
  user: { name: string; sub: string };
  counts?: Partial<Record<'machines' | 'hosts' | 'people' | 'agents' | 'mine' | 'myai' | 'orgs' | 'fleet', number>>;
  /** Shows a link to the admin console for admins visiting /me and to /me for admins. */
  crossLink?: 'admin' | 'me' | null;
}

interface Item {
  key: string;
  href: string;
  icon: IconName;
  label: string;
  count?: number;
  exact?: boolean;
  hash?: boolean;
}

export function Sidebar({ variant, org, orgs, user, counts = {}, crossLink }: SidebarProps) {
  const { t, locale, fmt } = useT();
  const pathname = usePathname() ?? '';
  const [mobileOpen, setMobileOpen] = useState(false);
  const base = `/${locale}`;
  const items: Item[] =
    variant === 'admin'
      ? [
          { key: 'home', href: `${base}/app`, icon: 'home', label: t('nav.overview'), exact: true },
          {
            key: 'machines',
            href: `${base}/app/machines`,
            icon: 'monitor',
            label: t('nav.machines'),
            count: counts.machines,
          },
          { key: 'hosts', href: `${base}/app/hosts`, icon: 'server', label: t('nav.hosts'), count: counts.hosts },
          { key: 'people', href: `${base}/app/people`, icon: 'users', label: t('nav.people'), count: counts.people },
          { key: 'agents', href: `${base}/app/agents`, icon: 'ai', label: t('nav.agents'), count: counts.agents },
          { key: 'backups', href: `${base}/app/backups`, icon: 'backup', label: t('nav.backups') },
          { key: 'audit', href: `${base}/app/audit`, icon: 'log', label: t('nav.audit') },
          { key: 'settings', href: `${base}/app/settings`, icon: 'settings', label: t('nav.settings') },
        ]
      : variant === 'employee'
        ? [
            {
              key: 'mine',
              href: `${base}/me`,
              icon: 'monitor',
              label: t('nav.myMachines'),
              count: counts.mine,
              exact: true,
            },
            { key: 'myai', href: `${base}/me#ai`, icon: 'ai', label: t('nav.myAi'), count: counts.myai, hash: true },
            { key: 'files', href: `${base}/me#folders`, icon: 'folder', label: t('nav.sharedFolders'), hash: true },
            { key: 'account', href: `${base}/me#account`, icon: 'user', label: t('nav.account'), hash: true },
          ]
        : [
            { key: 'op', href: `${base}/ops`, icon: 'gauge', label: t('nav.opHealth'), exact: true },
            {
              key: 'orgs',
              href: `${base}/ops#orgs`,
              icon: 'users',
              label: t('nav.opOrgs'),
              count: counts.orgs,
              hash: true,
            },
            {
              key: 'fleet',
              href: `${base}/ops#fleet`,
              icon: 'server',
              label: t('nav.opFleet'),
              count: counts.fleet,
              hash: true,
            },
            { key: 'rollout', href: `${base}/ops#rollout`, icon: 'git', label: t('nav.opRollout'), hash: true },
          ];
  const isActive = (it: Item) => {
    if (it.hash) return false;
    return it.exact ? pathname === it.href : pathname === it.href || pathname.startsWith(`${it.href}/`);
  };

  return (
    <nav className={`nav${mobileOpen ? ' open' : ''}`} aria-label={t('nav.main')}>
      <div className="nav-top">
        <OrgSwitcher variant={variant} org={org} orgs={orgs} />
        <button
          type="button"
          className="btn btn-ghost icon-btn"
          aria-expanded={mobileOpen}
          aria-label={t('nav.menu')}
          onClick={() => setMobileOpen((v) => !v)}
        >
          <Icon name={mobileOpen ? 'x' : 'columns'} />
        </button>
      </div>
      <div className="nav-desk">
        <OrgSwitcher variant={variant} org={org} orgs={orgs} />
      </div>
      <div className="nav-body">
        {items.map((it) => (
          <Link
            key={it.key}
            href={it.href}
            className="nav-a"
            aria-current={isActive(it) ? 'page' : undefined}
            onClick={() => setMobileOpen(false)}
          >
            <Icon name={it.icon} />
            {it.label}
            {it.count !== undefined ? <span className="cnt">{fmt.num(it.count)}</span> : null}
          </Link>
        ))}
        {crossLink === 'me' ? (
          <Link href={`${base}/me`} className="nav-a dim">
            <Icon name="user" />
            {t('nav.myMachines')}
          </Link>
        ) : null}
        {crossLink === 'admin' ? (
          <Link href={`${base}/app`} className="nav-a dim">
            <Icon name="shield" />
            {t('nav.adminConsole')}
          </Link>
        ) : null}
        <div style={{ flex: 1, minHeight: 24 }} />
        <Link href={`${base}/docs`} className="nav-a dim">
          <Icon name="help" />
          {t('nav.help')}
        </Link>
        <UserMenu user={user} />
      </div>
    </nav>
  );
}

function OrgSwitcher({ variant, org, orgs }: Pick<SidebarProps, 'variant' | 'org' | 'orgs'>) {
  const { t, locale } = useT();
  const router = useRouter();
  const toast = useToast();
  const errMsg = useApiError();
  const pop = usePopover();
  const mark = variant === 'operator' ? 'PC' : initials(org.name);
  return (
    <div className="pop" ref={pop.root} style={{ flex: 1, minWidth: 0 }}>
      <button
        ref={pop.trigger}
        type="button"
        className="org-btn"
        aria-haspopup="menu"
        aria-expanded={pop.open}
        onClick={pop.toggle}
        disabled={variant === 'operator'}
        style={variant === 'operator' ? { cursor: 'default' } : undefined}
      >
        <span className={`org-mark${variant === 'operator' ? ' op' : ''}`} aria-hidden="true">
          {mark}
        </span>
        <span style={{ flex: 1, minWidth: 0 }}>
          <span className="nav-name">{org.name}</span>
          <span className="nav-sub">{org.sub}</span>
        </span>
        {variant === 'operator' ? null : <span className="sr-only">{t('nav.switchOrg')}</span>}
        {variant === 'operator' ? null : (
          <span className="muted" style={{ display: 'inline-flex' }}>
            <Icon name="updown" />
          </span>
        )}
      </button>
      {pop.open ? (
        <div className="menu" role="menu" style={{ top: 56, left: 0, right: 0 }}>
          <div className="menu-h">{t('nav.yourOrgs')}</div>
          {orgs.map((o) => (
            <button
              key={o.id}
              type="button"
              role="menuitem"
              className="menu-i"
              aria-current={o.id === org.id ? 'true' : undefined}
              onClick={async () => {
                if (o.id === org.id) return pop.close();
                try {
                  await post('/orgs/switch', { orgId: o.id });
                  pop.close(false);
                  router.push(`/${locale}/app`);
                  router.refresh();
                } catch (e) {
                  toast({ message: errMsg(e), tone: 'err' });
                }
              }}
            >
              <span className="org-mark" style={{ width: 22, height: 22, fontSize: 10 }}>
                {initials(o.name)}
              </span>
              <span
                style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              >
                {o.name}
              </span>
              {o.id === org.id ? <Icon name="check" /> : null}
            </button>
          ))}
          <div className="menu-sep" />
          <Link href={`/${locale}/signup?step=org`} role="menuitem" className="menu-i">
            <Icon name="plus" />
            {t('nav.createOrg')}
          </Link>
        </div>
      ) : null}
    </div>
  );
}

function UserMenu({ user }: { user: SidebarProps['user'] }) {
  const { t, locale } = useT();
  const pop = usePopover();
  const [busy, setBusy] = useState(false);
  return (
    <div className="nav-user pop" ref={pop.root}>
      <span className="nav-av" aria-hidden="true">
        {initials(user.name)}
      </span>
      <span style={{ flex: 1, minWidth: 0 }}>
        <span className="nav-name">{user.name}</span>
        <span className="nav-sub">{user.sub}</span>
      </span>
      <button
        ref={pop.trigger}
        type="button"
        className="btn btn-ghost icon-btn"
        aria-haspopup="menu"
        aria-expanded={pop.open}
        aria-label={t('nav.accountMenu')}
        onClick={pop.toggle}
      >
        <Icon name="more" />
      </button>
      {pop.open ? (
        <div className="menu" role="menu" style={{ bottom: 44, left: 0, right: 0 }}>
          <div className="menu-h">{t('nav.language')}</div>
          <div style={{ padding: '2px 10px 8px' }}>
            <LangSwitch />
          </div>
          <div className="menu-sep" />
          <button
            type="button"
            role="menuitem"
            className="menu-i"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                await post('/auth/logout');
              } catch {
                /* ignore: cookie is cleared server-side when possible */
              }
              window.location.assign(`/${locale}/login`);
            }}
          >
            <Icon name="logout" />
            {t('nav.signOut')}
          </button>
        </div>
      ) : null}
    </div>
  );
}
