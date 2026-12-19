import { type MachineDto, machines, orgs } from '@pc/core';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { I18nProvider } from '@/components/i18n/I18nProvider';
import { DesktopViewer } from '@/components/session/DesktopViewer';
import { clientMessages, resolveLocale, serverT } from '@/lib/i18n';
import { requireUser, type SearchParams } from '@/lib/server';

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { t } = serverT(await resolveLocale(params));
  return { title: t('meta.session'), robots: { index: false } };
}

export default async function SessionPage({
  params,
  searchParams,
}: {
  params: Promise<{ locale: string; machineId: string }>;
  searchParams: SearchParams;
}) {
  const locale = await resolveLocale(params);
  const { machineId } = await params;
  const sp = await searchParams;
  const { ctx, userId, role } = await requireUser(locale, `/${locale}/session/${machineId}`);
  let m: MachineDto;
  try {
    m = await machines.getMachine(ctx, machineId);
  } catch {
    notFound();
  }
  const org = await orgs.getOrg(ctx);
  const isOwner = m.owner?.userId === userId;
  const vr = typeof sp.vr === 'string' ? sp.vr : null;
  const backHref = isOwner || role === 'member' ? `/${locale}/me` : `/${locale}/app/machines/${m.id}`;
  return (
    <I18nProvider locale={locale} timeZone={org.timezone} messages={clientMessages(locale, ['session', 'me'])}>
      <main id="main">
        <h1 className="sr-only">{m.name}</h1>
        <DesktopViewer
          machineId={m.id}
          machineName={m.name}
          backHref={backHref}
          viewRequestId={vr}
          isOwner={isOwner}
          ownerName={m.owner?.name ?? null}
        />
      </main>
    </I18nProvider>
  );
}
