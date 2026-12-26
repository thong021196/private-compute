'use client';

import type { DesktopGrant, ViewRequestDto } from '@pc/core';
import type Guacamole from 'guacamole-common-js';
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from '@/components/ui/Link';
import { ApiError, get, post } from '@/lib/client-api';
import { Icon } from '../Icon';
import { useT } from '../i18n/I18nProvider';
import { Modal } from '../ui/Modal';
import { useApiError } from '../ui/useApiError';
import { useLatest } from '../ui/useLatest';

export type Conn = 'connecting' | 'connected' | 'disconnected' | 'error';

/** Reasons the gateway sends (apps/gateway/src/desktop.ts); each has a text in session.err. */
/** Faults that pass by themselves: worth trying again without asking. */
const TEMPORARY = new Set<Reason>(['HOST_OFFLINE', 'SERVICE_DOWN', 'DESKTOP_OFF']);
/** About five minutes; after that the person decides. */
const RETRIES = 30;
const REASONS = [
  'HOST_OFFLINE',
  'AGENT_OLD',
  'DESKTOP_OFF',
  'NOT_READY',
  'TIMEOUT',
  'NOT_IN_USE',
  'ENDED',
  'IDLE',
  'SERVICE_DOWN',
  'BUSY',
] as const;
type Reason = (typeof REASONS)[number];
interface Credentials {
  username: string;
  password: string;
}
const userKey = (machineId: string) => `pc-login:${machineId}`;

/**
 * Desktop viewer. Gets a short-lived grant from POST /api/v1/machines/:id/desktop and opens the gateway's
 * desktop tunnel with guacamole-common-js (loaded on demand).
 * - Full screen (/session/[machineId]) by default.
 * - `embedded`: fills its container (AI live view): no toolbar, keyboard captured only on the screen element, compact
 *   connecting / error states with a retry button. `mode` asks for a view-only or a control grant.
 */
export function DesktopViewer({
  machineId,
  machineName,
  backHref,
  viewRequestId,
  isOwner,
  ownerName,
  embedded = false,
  mode,
  onStatus,
}: {
  machineId: string;
  machineName: string;
  backHref: string;
  viewRequestId: string | null;
  isOwner: boolean;
  ownerName: string | null;
  embedded?: boolean;
  mode?: 'view' | 'control';
  onStatus?: (conn: Conn, errorCode: string | null) => void;
}) {
  const { t } = useT();
  const errMsg = useApiError();
  const errRef = useLatest(errMsg);
  const tRef = useLatest(t);
  const screenRef = useRef<HTMLDivElement>(null);
  const clientRef = useRef<Guacamole.Client | null>(null);
  const kbRef = useRef<Guacamole.Keyboard | null>(null);
  const G = useRef<typeof Guacamole | null>(null);
  const [conn, setConn] = useState<Conn>('connecting');
  const [phase, setPhase] = useState(1);
  const [grant, setGrant] = useState<DesktopGrant | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [upOpen, setUpOpen] = useState(false);
  const [uploads, setUploads] = useState<{ name: string; pct: number; done: boolean }[]>([]);
  const [asks, setAsks] = useState<ViewRequestDto[]>([]);
  const [viewers, setViewers] = useState<ViewRequestDto[]>([]);
  const [attempt, setAttempt] = useState(0);
  // After a drop in the middle of work the viewer comes back by itself (the PC slept, Wi-Fi changed, …).
  const opened = useRef(false);
  const tries = useRef(0);
  const [resume, setResume] = useState(false);
  const [now, setNow] = useState(() => new Date());
  // Windows sign-in: asked by the computer itself. Kept in memory for this viewer only, never sent to our API.
  const [ask, setAsk] = useState<{ wrong: boolean } | null>(null);
  const creds = useRef<Credentials | null>(null);
  const answer = useRef<((c: Credentials) => void) | null>(null);
  const [savedAs, setSavedAs] = useState<string | null>(null);
  const clipboard = useRef('');
  /** The account the system has for this computer did not work: let the person type one. */
  const askSignIn = useRef(false);
  const onStatusRef = useLatest(onStatus);
  useEffect(() => {
    onStatusRef.current?.(conn, errorCode);
  }, [conn, errorCode, onStatusRef]);

  const teardown = useCallback(() => {
    try {
      clientRef.current?.disconnect();
    } catch {
      /* already closed */
    }
    clientRef.current = null;
    if (kbRef.current) {
      kbRef.current.onkeydown = null;
      kbRef.current.onkeyup = null;
      kbRef.current.reset();
      kbRef.current = null;
    }
    if (screenRef.current) screenRef.current.innerHTML = '';
  }, []);

  // Connect (and reconnect when `attempt` changes).
  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` is the reconnect trigger
  useEffect(() => {
    let alive = true;
    let onResize: (() => void) | null = null;
    let onFocus: (() => void) | null = null;
    let sentCreds = false;
    setAsk(null);
    setConn('connecting');
    setPhase(1);
    setError(null);
    setErrorCode(null);
    setResume(false);
    const lost = (temporary: boolean) => setResume(temporary && opened.current && tries.current < RETRIES);
    (async () => {
      let g: DesktopGrant;
      try {
        g = await post<DesktopGrant>(`/machines/${machineId}/desktop`, {
          ...(viewRequestId ? { viewRequestId } : {}),
          ...(mode ? { mode } : {}),
          ...(askSignIn.current ? { askSignIn: true } : {}),
        });
      } catch (e) {
        if (!alive) return;
        setConn('error');
        const code = e instanceof ApiError ? e.code : 'UNKNOWN';
        setErrorCode(code);
        // No connection, or a server that is just being restarted or replaced by another one.
        lost(e instanceof ApiError && (e.status === 0 || e.status >= 500 || e.details?.reason === 'host_offline'));
        setError(errRef.current(e));
        return;
      }
      if (!alive) return;
      setGrant(g);
      setPhase(2);
      const mod = G.current ?? (await import('guacamole-common-js')).default;
      G.current = mod;
      if (!alive || !screenRef.current) return;
      setPhase(3);
      const tunnel = new mod.WebSocketTunnel(g.wsUrl);
      const client = new mod.Client(tunnel);
      clientRef.current = client;
      const display = client.getDisplay();
      // guacamole-common-js 1.6 decodes pictures with ImageDecoder, never closes the frames (Chrome warns about it) and
      // has no answer to a decode that fails: that picture would block every later one. Its own fallback path always
      // settles, so use that one.
      display.drawStream = (layer, x, y, stream, mimetype) => {
        const r = new mod.DataURIReader(stream, mimetype);
        r.onend = () => display.draw(layer, x, y, r.getURI());
      };
      const el = display.getElement();
      el.style.cursor = g.mode === 'view' ? 'default' : 'none';
      screenRef.current.innerHTML = '';
      screenRef.current.appendChild(el);
      const fit = () => {
        const box = screenRef.current;
        const w = display.getWidth();
        const h = display.getHeight();
        if (!box || !w || !h) return;
        display.scale(Math.min(box.clientWidth / w, box.clientHeight / h));
      };
      display.onresize = fit;
      onResize = fit;
      window.addEventListener('resize', fit);
      client.onstatechange = (state) => {
        if (!alive) return;
        if (state === 3) {
          setConn('connected');
          opened.current = true;
          tries.current = 0;
          void pushClipboard();
        }
        if (state === 5) setConn((c) => (c === 'error' ? c : 'disconnected'));
      };
      let reported = false;
      const failed = (status: Guacamole.Status) => {
        if (!alive) return;
        // Wrong Windows password (0x0301 unauthorized, 0x0303 forbidden): ask again instead of showing a failure.
        if (status.code === 0x0301 || status.code === 0x0303) {
          creds.current = null;
          answer.current = null;
          askSignIn.current = true;
          setAsk({ wrong: sentCreds });
          return;
        }
        const reason: Reason =
          status.code === 0x0209 // someone else signed in to the same computer
            ? 'BUSY'
            : REASONS.includes(status.message as Reason)
              ? (status.message as Reason)
              : status.code === 0x0207 || status.code === 0x0208
                ? 'DESKTOP_OFF'
                : 'SERVICE_DOWN';
        // The first reason is the real one; closing the tunnel reports a second, vaguer error.
        if (reported) return;
        reported = true;
        setConn('error');
        setErrorCode('TUNNEL');
        setError(tRef.current(`session.err.${reason}`));
        // Up to 0x0208 the way to the computer is the problem; above, someone or something ended the session.
        lost(TEMPORARY.has(reason) && status.code <= 0x0208);
      };
      client.onerror = failed;
      tunnel.onerror = failed;
      client.onrequired = (names) => {
        const reply = (c: Credentials) => {
          sentCreds = true;
          creds.current = c;
          setAsk(null);
          const [domain, user] = c.username.includes('\\')
            ? [c.username.slice(0, c.username.indexOf('\\')), c.username.slice(c.username.indexOf('\\') + 1)]
            : ['', c.username];
          const values: Record<string, string> = { username: user ?? '', password: c.password, domain: domain ?? '' };
          for (const n of names) {
            const w = new mod.StringWriter(client.createArgumentValueStream('text/plain', n));
            w.sendText(values[n] ?? '');
            w.sendEnd();
          }
        };
        if (creds.current) reply(creds.current);
        else {
          answer.current = reply;
          setAsk({ wrong: false });
        }
      };
      // Copy and paste between this device and the computer (the computer side enforces the company policy).
      client.onclipboard = (stream, mimetype) => {
        if (!/^text\//.test(mimetype)) return stream.sendAck('OK', 0x0000);
        const r = new mod.StringReader(stream);
        let text = '';
        r.ontext = (s) => {
          text += s;
        };
        r.onend = () => {
          clipboard.current = text;
          navigator.clipboard?.writeText(text).catch(() => {});
        };
      };
      const pushClipboard = async () => {
        if (g.mode === 'view') return;
        const text = await navigator.clipboard?.readText().catch(() => null);
        if (!text || text === clipboard.current || !alive) return;
        clipboard.current = text;
        const w = new mod.StringWriter(client.createClipboardStream('text/plain'));
        w.sendText(text);
        w.sendEnd();
      };
      onFocus = () => void pushClipboard();
      window.addEventListener('focus', onFocus);
      // Files dropped into the "Download" folder on the computer are saved to this device.
      client.onfile = (stream, mimetype, filename) => {
        const r = new mod.BlobReader(stream, mimetype);
        r.onend = () => {
          const a = document.createElement('a');
          a.href = URL.createObjectURL(r.getBlob());
          a.download = filename;
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
          setSavedAs(filename);
          setTimeout(() => setSavedAs(null), 6000);
        };
        stream.sendAck('OK', 0x0000);
      };
      if (g.mode !== 'view') {
        const mouse = new mod.Mouse(el);
        mouse.onEach(['mousedown', 'mouseup', 'mousemove'], (e) => client.sendMouseState(e.state, true));
        // Embedded: keys go to the machine only while its screen has focus (the page keeps its shortcuts).
        const kb = new mod.Keyboard(embedded ? screenRef.current : document);
        kb.onkeydown = (keysym) => {
          if (typing()) return true; // a form on top of the screen has the keyboard
          client.sendKeyEvent(1, keysym);
          return false;
        };
        kb.onkeyup = (keysym) => {
          if (!typing()) client.sendKeyEvent(0, keysym);
        };
        kbRef.current = kb;
      }
      if (onResize && g.mode !== 'view') {
        // The computer follows the window size, so text stays sharp instead of being scaled.
        const resize = () => {
          const b = screenRef.current;
          if (b?.clientWidth) client.sendSize(b.clientWidth, b.clientHeight);
        };
        let h: ReturnType<typeof setTimeout> | undefined;
        onResize = () => {
          fit();
          clearTimeout(h);
          h = setTimeout(resize, 250);
        };
        window.removeEventListener('resize', fit);
        window.addEventListener('resize', onResize);
      }
      const box = screenRef.current;
      const dpi = Math.round(96 * (window.devicePixelRatio || 1));
      client.connect(
        `token=${encodeURIComponent(g.token)}&width=${box.clientWidth}&height=${box.clientHeight}&dpi=${dpi}&timezone=${encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone)}`,
      );
    })();
    return () => {
      alive = false;
      if (onResize) window.removeEventListener('resize', onResize);
      if (onFocus) window.removeEventListener('focus', onFocus);
      teardown();
    };
  }, [machineId, viewRequestId, attempt, errRef, tRef, teardown, mode, embedded]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: every failed attempt schedules the next one
  useEffect(() => {
    if (!resume) return;
    const again = () => {
      tries.current++;
      setAttempt((a) => a + 1);
    };
    const h = setTimeout(again, Math.min(10_000, 2000 * (tries.current + 1)));
    window.addEventListener('online', again);
    return () => {
      clearTimeout(h);
      window.removeEventListener('online', again);
    };
  }, [resume, attempt]);

  // Clock for the watermark.
  useEffect(() => {
    const h = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(h);
  }, []);

  // The machine owner sees incoming view requests here too.
  useEffect(() => {
    if (!isOwner || embedded) return;
    let alive = true;
    const tick = async () => {
      try {
        const r = await get<ViewRequestDto[] | { items: ViewRequestDto[] }>('/view-requests/pending?active=1');
        const list = (Array.isArray(r) ? r : r.items).filter((x) => x.machineId === machineId);
        if (!alive) return;
        setAsks(list.filter((x) => x.status === 'pending'));
        setViewers(list.filter((x) => x.status === 'accepted')); // also those accepted elsewhere, or before a reload
      } catch {
        /* ignore */
      }
    };
    tick();
    const h = setInterval(tick, 5000);
    return () => {
      alive = false;
      clearInterval(h);
    };
  }, [isOwner, machineId, embedded]);

  const decide = async (r: ViewRequestDto, decision: 'accept' | 'deny') => {
    try {
      await post(`/view-requests/${r.id}/decide`, { decision });
      setAsks((a) => a.filter((x) => x.id !== r.id));
      if (decision === 'accept') setViewers((v) => [...v.filter((x) => x.id !== r.id), r]);
    } catch (e) {
      setError(errMsg(e));
    }
  };
  const endView = async (r: ViewRequestDto) => {
    await post(`/view-requests/${r.id}/end`).catch(() => {});
    setViewers((v) => v.filter((x) => x.id !== r.id));
  };

  const upload = (files: FileList | null) => {
    const client = clientRef.current;
    const mod = G.current;
    if (!files || !client || !mod) return;
    for (const f of Array.from(files)) {
      const stream = client.createFileStream(f.type || 'application/octet-stream', f.name);
      const drop = () => setUploads((u) => u.filter((x) => x.name !== f.name));
      setUploads((u) => [...u.filter((x) => x.name !== f.name), { name: f.name, pct: 0, done: false }]);
      // Send only once the computer said it is ready. BlobWriter starts at once and, when that first answer comes
      // late, reads two pieces at the same time: the exception closes the whole session.
      stream.onack = (ready) => {
        if (ready.isError()) return drop();
        const writer = new mod.BlobWriter(stream);
        writer.onprogress = (_b, offset) =>
          setUploads((u) => u.map((x) => (x.name === f.name ? { ...x, pct: Math.round((offset / f.size) * 100) } : x)));
        writer.oncomplete = () => {
          writer.sendEnd(); // closes the file on the computer
          setUploads((u) => u.map((x) => (x.name === f.name ? { ...x, pct: 100, done: true } : x)));
        };
        writer.onerror = drop;
        writer.sendBlob(f);
      };
    }
  };
  const sendCad = () => {
    const c = clientRef.current;
    if (!c) return;
    const keys = [0xffe3, 0xffe9, 0xffff]; // Ctrl, Alt, Delete
    for (const k of keys) c.sendKeyEvent(1, k);
    for (const k of [...keys].reverse()) c.sendKeyEvent(0, k);
  };
  const fullscreen = () => {
    const el = document.documentElement;
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    else el.requestFullscreen?.().catch(() => {});
  };
  const wm = grant?.watermark
    ? `${grant.watermark} · ${now.toLocaleString(undefined, { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`
    : null;
  const viewOnly = grant?.mode === 'view';
  const signIn = ask ? (
    <SignIn
      machineId={machineId}
      machineName={machineName}
      wrong={ask.wrong}
      onCancel={() => {
        setAsk(null);
        teardown();
        setConn('disconnected');
      }}
      onSubmit={(c) => {
        const go = answer.current;
        answer.current = null;
        if (go) go(c);
        else {
          // The computer closed the connection after a wrong password: start again with the new one.
          creds.current = c;
          setAttempt((a) => a + 1);
        }
      }}
    />
  ) : null;

  if (embedded) {
    return (
      <div className="desk desk-embedded" data-conn={conn} data-mode={grant?.mode ?? mode ?? ''}>
        <div
          ref={screenRef}
          className="desk-screen"
          aria-label={t('session.embedded.label', { name: machineName })}
          role="application"
          tabIndex={viewOnly ? -1 : 0}
        />
        {signIn}
        {conn === 'connecting' && !ask ? (
          <div className="dark-ovl" style={{ zIndex: 10 }} aria-live="polite">
            <div style={{ display: 'grid', gap: 8, justifyItems: 'center', textAlign: 'center', padding: 16 }}>
              <span className="spin" aria-hidden="true" />
              <div className="small" style={{ color: '#fff' }}>
                {t('session.embedded.connecting')}
              </div>
            </div>
          </div>
        ) : null}
        {(conn === 'disconnected' || conn === 'error') && !ask ? (
          <div className="dark-ovl" role="status">
            <div
              style={{
                display: 'grid',
                gap: 10,
                justifyItems: 'center',
                textAlign: 'center',
                maxWidth: 420,
                padding: 16,
              }}
            >
              <div className="h3" style={{ color: '#fff' }}>
                {resume ? t('session.resumeT') : conn === 'error' ? t('session.errorT') : t('session.offT')}
              </div>
              <div className="small muted2" data-error-code={errorCode ?? ''}>
                {conn === 'error' ? error : t('session.embedded.ended')}
              </div>
              {errorCode !== 'NOT_FOUND' && errorCode !== 'FORBIDDEN' ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ background: '#fff', color: '#171717' }}
                  onClick={() => setAttempt((a) => a + 1)}
                >
                  {t('session.reconnect')}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>
    );
  }

  return (
    <div className="app desk">
      <div
        ref={screenRef}
        className="desk-screen"
        aria-label={t('session.screen', { name: machineName })}
        role="application"
      />
      {wm && conn === 'connected' ? (
        <div className="wm" aria-hidden="true">
          {Array.from({ length: 9 }, (_, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: decorative repeated watermark
            <span key={i}>{wm}</span>
          ))}
        </div>
      ) : null}

      <div className="tb" role="toolbar" aria-label={t('session.toolbar')}>
        <span className="ib" style={{ cursor: 'default' }}>
          <Icon name="monitor" />
          {machineName}
        </span>
        <span className="ib" style={{ cursor: 'default', color: '#c9c9c9' }} aria-live="polite">
          <span
            className={`dot ${conn === 'connected' ? 'd-green' : conn === 'connecting' ? 'd-amber' : 'd-red'}`}
            aria-hidden="true"
          />
          {conn === 'connected'
            ? viewOnly
              ? t('session.viewOnly')
              : t('session.good')
            : conn === 'connecting'
              ? t('session.connectingShort')
              : t('session.offShort')}
        </span>
        <span className="sepv" aria-hidden="true" />
        <button
          type="button"
          className="ib"
          aria-label={t('session.upload')}
          title={t('session.upload')}
          onClick={() => setUpOpen((v) => !v)}
          disabled={viewOnly || conn !== 'connected'}
        >
          <Icon name="upload" />
        </button>
        <button
          type="button"
          className="ib"
          aria-label={t('session.cad')}
          title={t('session.cad')}
          onClick={sendCad}
          disabled={viewOnly || conn !== 'connected'}
        >
          <Icon name="keyboard" />
        </button>
        <button
          type="button"
          className="ib"
          aria-label={t('session.fullscreen')}
          title={t('session.fullscreen')}
          onClick={fullscreen}
        >
          <Icon name="expand" />
        </button>
        <span className="sepv" aria-hidden="true" />
        <button
          type="button"
          className="ib"
          onClick={() => {
            teardown();
            setConn('disconnected');
          }}
          disabled={conn !== 'connected' && conn !== 'connecting'}
        >
          {t('session.disconnect')}
        </button>
      </div>

      {viewers.map((v) => (
        <div key={v.id} className="pill" style={{ background: '#c62a2f' }} role="status">
          <Icon name="eye" />
          {v.mode === 'control'
            ? t('session.beingControlled', { name: v.requester.name })
            : t('session.beingViewed', { name: v.requester.name })}
          <button type="button" className="btn btn-sm" onClick={() => endView(v)}>
            {t('session.end')}
          </button>
        </div>
      ))}
      {viewRequestId && conn === 'connected' ? (
        <div className="pill" style={{ background: '#a35200' }} role="status">
          <Icon name="eye" />
          {t('session.youView', { name: ownerName ?? '' })}
        </div>
      ) : null}

      {signIn}
      {savedAs ? (
        <div className="pill" style={{ background: '#171717' }} role="status">
          <Icon name="download" />
          {t('session.downloaded', { name: savedAs })}
        </div>
      ) : null}
      {conn === 'connecting' && !ask ? (
        <div className="dark-ovl" style={{ zIndex: 10 }}>
          <div style={{ textAlign: 'center', display: 'grid', gap: 10, justifyItems: 'center' }} aria-live="polite">
            <span className="otile lg" style={{ background: '#2e2e2e', color: '#fff', boxShadow: 'none' }}>
              <Icon name="monitor" size={22} />
            </span>
            <div className="h2" style={{ color: '#fff' }}>
              {t('session.opening', { name: machineName })}
            </div>
            <div className="small muted2">
              {t('session.phase', { n: phase, step: t(`session.phases.p${phase}` as 'session.phases.p1') })}
            </div>
            <div className="steps" style={{ width: 200 }} aria-hidden="true">
              {[1, 2, 3].map((i) => (
                <span
                  key={i}
                  className={i <= phase ? 'on' : ''}
                  style={i <= phase ? { background: '#fff' } : { background: '#2e2e2e' }}
                />
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {(conn === 'disconnected' || conn === 'error') && !ask ? (
        <div className="dark-ovl">
          <div
            style={{
              textAlign: 'center',
              display: 'grid',
              gap: 12,
              justifyItems: 'center',
              maxWidth: 420,
              padding: 24,
            }}
            role="status"
          >
            <div className="h2" style={{ color: '#fff', fontSize: 20 }}>
              {resume
                ? t('session.resumeT')
                : conn === 'error'
                  ? errorCode === 'CONSENT_REQUIRED'
                    ? t('session.needConsentT')
                    : t('session.errorT')
                  : t('session.offT')}
            </div>
            <div className="small muted2">{conn === 'error' ? error : t('session.offD', { name: machineName })}</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
              {errorCode !== 'CONSENT_REQUIRED' && errorCode !== 'NOT_FOUND' && errorCode !== 'FORBIDDEN' ? (
                <button
                  type="button"
                  className="btn"
                  style={{ background: '#fff', color: '#171717' }}
                  onClick={() => setAttempt((a) => a + 1)}
                >
                  {t('session.reconnect')}
                </button>
              ) : null}
              <Link href={backHref} className="btn" style={{ background: '#2e2e2e', color: '#fff' }}>
                {t('session.back')}
              </Link>
            </div>
          </div>
        </div>
      ) : null}

      {upOpen ? (
        <section
          className="card"
          aria-labelledby="up-h"
          style={{
            position: 'absolute',
            top: 64,
            right: 16,
            width: 340,
            maxWidth: 'calc(100% - 32px)',
            zIndex: 22,
            boxShadow: 'var(--sh-pop)',
          }}
        >
          <div className="card-h">
            <h2 id="up-h" className="h3">
              {t('session.upload')}
            </h2>
            <button
              type="button"
              className="btn btn-ghost btn-sm icon-btn"
              aria-label={t('common.close')}
              onClick={() => setUpOpen(false)}
            >
              <Icon name="x" />
            </button>
          </div>
          <div className="card-b">
            <label
              style={{
                display: 'grid',
                placeItems: 'center',
                gap: 6,
                padding: 24,
                borderRadius: 'var(--r-md)',
                border: '1px dashed var(--g500)',
                textAlign: 'center',
                cursor: 'pointer',
              }}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                upload(e.dataTransfer.files);
              }}
            >
              <span className="muted">
                <Icon name="upload" size={20} />
              </span>
              <span style={{ fontWeight: 500 }}>{t('session.drop')}</span>
              <span className="small muted">{t('session.orPick')}</span>
              <input type="file" multiple className="sr-only" onChange={(e) => upload(e.target.files)} />
            </label>
            {uploads.length ? (
              <div style={{ display: 'grid', gap: 6, marginTop: 10 }}>
                {uploads.map((u) => (
                  <div
                    key={u.name}
                    className="small"
                    style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{u.name}</span>
                    <span className={u.done ? 'ok' : 'muted'}>{u.done ? t('common.done') : `${u.pct}%`}</span>
                  </div>
                ))}
              </div>
            ) : null}
            <div className="small muted" style={{ marginTop: 10 }}>
              {t('session.uploadNote')}
            </div>
          </div>
        </section>
      ) : null}

      {asks[0] ? (
        <Modal
          open
          role="alertdialog"
          onClose={() => {}}
          showClose={false}
          overlayClose={false}
          maxWidth={440}
          style={{ zIndex: 40, alignItems: 'center' }}
          title={
            asks[0].mode === 'control'
              ? t('me.consent.titleControl', { who: asks[0].requester.name })
              : t('me.consent.title', { who: asks[0].requester.name })
          }
          footer={
            <>
              <button type="button" className="btn btn-ghost" onClick={() => asks[0] && decide(asks[0], 'deny')}>
                {t('me.consent.deny')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                data-autofocus
                onClick={() => asks[0] && decide(asks[0], 'accept')}
              >
                {asks[0].mode === 'control' ? t('me.consent.allowControl') : t('me.consent.allow')}
              </button>
            </>
          }
        >
          <p style={{ margin: '0 0 8px' }}>
            {asks[0].reason ? t('me.consent.reason', { reason: asks[0].reason }) : null}{' '}
            {asks[0].mode === 'control' ? t('session.controlNote') : t('session.viewNote')}
          </p>
          <p className="small muted" style={{ margin: 0 }}>
            {t('session.consentFine')}
          </p>
        </Modal>
      ) : null}
    </div>
  );
}

/** True while an input (Windows sign-in, dialogs) has the keyboard. */
const typing = () => {
  const el = document.activeElement;
  return el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;
};

/** Windows user name + password for the computer. The name is remembered on this device, the password never. */
function SignIn({
  machineId,
  machineName,
  wrong,
  onSubmit,
  onCancel,
}: {
  machineId: string;
  machineName: string;
  wrong: boolean;
  onSubmit: (c: Credentials) => void;
  onCancel: () => void;
}) {
  const { t } = useT();
  const [username, setUsername] = useState(() => {
    try {
      return localStorage.getItem(userKey(machineId)) ?? '';
    } catch {
      return '';
    }
  });
  const [password, setPassword] = useState('');
  const userRef = useRef<HTMLInputElement>(null);
  const passRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    (userRef.current?.value ? passRef : userRef).current?.focus();
  }, []);
  return (
    <div className="dark-ovl" style={{ zIndex: 30 }}>
      <form
        className="card desk-signin"
        aria-labelledby="signin-h"
        style={{ width: 380, maxWidth: 'calc(100% - 32px)', textAlign: 'left', color: 'var(--g1000)' }}
        onSubmit={(e) => {
          e.preventDefault();
          try {
            localStorage.setItem(userKey(machineId), username.trim());
          } catch {
            /* private mode */
          }
          onSubmit({ username: username.trim(), password });
        }}
      >
        <div className="card-b" style={{ display: 'grid', gap: 14 }}>
          <div>
            <h2 id="signin-h" className="h2">
              {t('session.cred.title', { name: machineName })}
            </h2>
            <p className="small muted" style={{ margin: '4px 0 0' }}>
              {t('session.cred.desc')}
            </p>
          </div>
          {wrong ? (
            <div className="note err" role="alert">
              <Icon name="alert" />
              <span>{t('session.cred.wrong')}</span>
            </div>
          ) : null}
          <label className="field">
            <span className="lbl">{t('session.cred.user')}</span>
            <input
              ref={userRef}
              className="input"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              required
            />
            <span className="help">{t('session.cred.userHelp')}</span>
          </label>
          <label className="field">
            <span className="lbl">{t('session.cred.password')}</span>
            <input
              ref={passRef}
              className="input"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="off"
              required
            />
          </label>
        </div>
        <div className="card-f">
          <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
            {t('common.cancel')}
          </button>
          <button type="submit" className="btn btn-primary btn-sm">
            {t('session.cred.submit')}
          </button>
        </div>
      </form>
    </div>
  );
}
