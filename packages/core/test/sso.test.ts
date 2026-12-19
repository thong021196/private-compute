import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { auth, orgs, resetOidcCaches, setTxtResolver, sso } from '../src/index';
import { sha256 } from '../src/lib/crypto';
import { decryptSecret, SECRET_CONTEXT } from '../src/lib/secret-box';
import { one } from '../src/lib/sql';
import { emailFromClaims } from '../src/services/sso';
import {
  addMember,
  auditRows,
  createTestDb,
  type FakeOidc,
  type SeededOrg,
  seedOrg,
  startFakeOidc,
  type TestDb,
  totpCode,
} from '../src/testing';
import { expectAppError, expectCode } from './helpers/expect';

let t: TestDb;
let idp: FakeOidc;
let x: SeededOrg;
let connId: string;
const DOMAIN = 'minhan-sso.vn';

beforeAll(async () => {
  t = await createTestDb();
  idp = await startFakeOidc();
  x = await seedOrg(t.db);
  await t.db.execute(sql`update users set email = ${`lan@${DOMAIN}`} where id = ${x.member.userId}`);
  x.member.email = `lan@${DOMAIN}`;
});
afterAll(async () => {
  setTxtResolver(null);
  await idp?.close();
  await t?.drop();
});
beforeEach(() => resetOidcCaches());

const verifyDomainRow = (orgId: string, domain: string) =>
  t.db.execute(sql`update sso_domains set verified_at = now() where org_id = ${orgId} and domain = ${domain}`);

/** Runs start → IdP → callback; returns the callback promise. */
async function login(
  claims: Record<string, unknown>,
  opts: {
    tamper?: Parameters<FakeOidc['authorize']>[2];
    binding?: string | null;
    connectionId?: string;
    locale?: 'en' | 'vi';
  } = {},
) {
  const start = await sso.startLogin(t.db, {
    connectionId: opts.connectionId ?? connId,
    locale: opts.locale ?? 'vi',
    emailHint: typeof claims.email === 'string' ? claims.email : undefined,
  });
  const { code, state } = idp.authorize(start.redirectUrl, claims, opts.tamper);
  return {
    start,
    state,
    code,
    result: sso.completeLogin(t.db, {
      code,
      state,
      browserBinding: opts.binding === undefined ? start.browserBinding : opts.binding,
      ip: '203.0.113.10',
      userAgent: 'vitest',
    }),
  };
}

describe('SSO connections (admin)', () => {
  it('validates input: domains, provider fields, issuer scheme', async () => {
    const base = { clientId: 'cid', clientSecret: 'shh', allowedDomains: [DOMAIN] };
    await expectAppError(sso.createConnection(x.ctx.owner, { ...base, provider: 'oidc' }), 'VALIDATION', {
      field: 'issuer',
    });
    await expectAppError(sso.createConnection(x.ctx.owner, { ...base, provider: 'microsoft' }), 'VALIDATION', {
      reason: 'tenant_required',
    });
    await expectAppError(
      sso.createConnection(x.ctx.owner, { ...base, provider: 'microsoft', tenantId: 'common' }),
      'VALIDATION',
    );
    await expectAppError(
      sso.createConnection(x.ctx.owner, { ...base, provider: 'google', allowedDomains: ['gmail.com'] }),
      'VALIDATION',
      { reason: 'public_email_domain' },
    );
    await expectAppError(
      sso.createConnection(x.ctx.owner, { ...base, provider: 'google', allowedDomains: ['not a domain'] }),
      'VALIDATION',
      { reason: 'invalid_domain' },
    );
    await expectAppError(
      sso.createConnection(x.ctx.owner, { ...base, provider: 'oidc', issuer: 'http://idp.example.com' }),
      'VALIDATION',
    );
    await expectAppError(
      sso.createConnection(x.ctx.owner, { ...base, provider: 'google', allowedDomains: [] }),
      'VALIDATION',
    );
  });

  it('creates connections with an encrypted, write-only client secret (RBAC + audit)', async () => {
    await expectCode(
      sso.createConnection(x.ctx.support, {
        provider: 'google',
        clientId: 'a',
        clientSecret: 'b',
        allowedDomains: [DOMAIN],
      }),
      'FORBIDDEN',
    );
    await expectCode(sso.listConnections(x.ctx.member), 'FORBIDDEN');
    const ms = await sso.createConnection(x.ctx.owner, {
      provider: 'microsoft',
      tenantId: '72F988BF-86F1-41AF-91AB-2D7CD011DB47',
      clientId: 'ms-client',
      clientSecret: 'ms-secret',
      allowedDomains: ['@Contoso.com', 'contoso.com'],
    });
    expect(ms).toMatchObject({
      provider: 'microsoft',
      name: 'Microsoft Entra ID',
      issuer: 'https://login.microsoftonline.com/72f988bf-86f1-41af-91ab-2d7cd011db47/v2.0',
      tenantId: '72f988bf-86f1-41af-91ab-2d7cd011db47',
      allowedDomains: ['contoso.com'],
      enabled: false,
      clientSecretSet: true,
      redirectUri: 'http://localhost:3000/api/v1/auth/sso/callback',
    });
    expect(JSON.stringify(ms)).not.toContain('ms-secret');
    expect(ms.domains).toEqual([
      expect.objectContaining({ domain: 'contoso.com', verified: false, txtName: '_pc-verification.contoso.com' }),
    ]);
    const c = await sso.createConnection(x.ctx.admin, {
      provider: 'oidc',
      name: 'Keycloak công ty',
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: idp.clientSecret,
      allowedDomains: [DOMAIN],
      enabled: true,
    });
    connId = c.id;
    const row = await one<{ enc: string }>(
      t.db,
      sql`select client_secret_enc as enc from sso_connections where id = ${c.id}`,
    );
    expect(row?.enc).toMatch(/^v1:/);
    expect(row?.enc).not.toContain(idp.clientSecret);
    expect(decryptSecret(row?.enc ?? '', SECRET_CONTEXT.ssoClientSecret(c.id))).toBe(idp.clientSecret);
    expect((await sso.listConnections(x.ctx.owner)).map((l) => l.id)).toEqual([ms.id, c.id]);
    expect((await auditRows(t.db, x.orgId, 'sso.create')).length).toBe(2);
    expect((await orgs.overview(x.ctx.owner)).setup.ssoConnected).toBe(true);
    // Tenancy: other orgs cannot see or touch it.
    const other = await seedOrg(t.db);
    await expectCode(sso.updateConnection(other.ctx.owner, c.id, { enabled: false }), 'NOT_FOUND');
    await expectCode(sso.deleteConnection(other.ctx.owner, ms.id), 'NOT_FOUND');
    // Update + delete.
    const upd = await sso.updateConnection(x.ctx.owner, ms.id, {
      clientSecret: 'rotated',
      allowedDomains: ['contoso.com', 'fabrikam.com'],
    });
    expect(upd.domains.map((d) => d.domain).sort()).toEqual(['contoso.com', 'fabrikam.com']);
    expect((await auditRows(t.db, x.orgId, 'sso.update')).at(-1)?.meta).toEqual({
      changed: ['clientSecret', 'allowedDomains'],
    });
    await sso.deleteConnection(x.ctx.owner, ms.id);
    expect(
      await one(t.db, sql`select 1 as ok from sso_domains where org_id = ${x.orgId} and domain = 'fabrikam.com'`),
    ).toBeUndefined();
  });

  it('tests the connection against the provider (discovery + JWKS) and records the result', async () => {
    const ok = await sso.testConnection(x.ctx.owner, connId);
    expect(ok).toMatchObject({ ok: true, issuer: idp.issuer, jwksUri: `${idp.issuer}/jwks` });
    idp.setDiscoveryIssuer('https://evil.example');
    expect(await sso.testConnection(x.ctx.owner, connId)).toEqual({ ok: false, error: 'issuer_mismatch' });
    idp.setDiscoveryIssuer(null);
    const dead = await sso.createConnection(x.ctx.owner, {
      provider: 'oidc',
      issuer: 'http://127.0.0.1:9',
      clientId: 'x',
      clientSecret: 'y',
      allowedDomains: ['dead.example'],
    });
    expect(await sso.testConnection(x.ctx.owner, dead.id)).toEqual({ ok: false, error: 'unreachable' });
    const list = await sso.listConnections(x.ctx.owner);
    expect(list.find((l) => l.id === connId)?.lastTestOk).toBe(false);
    expect(list.find((l) => l.id === dead.id)?.lastTestOk).toBe(false);
    await sso.deleteConnection(x.ctx.owner, dead.id);
    expect((await sso.testConnection(x.ctx.owner, connId)).ok).toBe(true);
  });

  it('verifies domains with a DNS TXT record; one org per verified domain', async () => {
    const [d] = (await sso.listConnections(x.ctx.owner)).find((c) => c.id === connId)?.domains ?? [];
    if (!d) throw new Error('domain missing');
    setTxtResolver(async () => [['some-other-record']]);
    await expectAppError(sso.verifyDomain(x.ctx.owner, connId, DOMAIN), 'VALIDATION', {
      reason: 'dns_record_missing',
      txtName: `_pc-verification.${DOMAIN}`,
    });
    setTxtResolver(async (name) => (name === d.txtName ? [[d.txtValue.slice(0, 10), d.txtValue.slice(10)]] : []));
    const v = await sso.verifyDomain(x.ctx.owner, connId, DOMAIN.toUpperCase());
    expect(v).toMatchObject({ domain: DOMAIN, verified: true });
    await expectCode(sso.verifyDomain(x.ctx.owner, connId, 'other.example'), 'NOT_FOUND');
    // A second org can list the domain but never verify it.
    const rival = await seedOrg(t.db);
    const rc = await sso.createConnection(rival.ctx.owner, {
      provider: 'oidc',
      issuer: idp.issuer,
      clientId: 'rival',
      clientSecret: 'rival',
      allowedDomains: [DOMAIN],
      enabled: true,
    });
    const rd = rc.domains[0];
    setTxtResolver(async () => [[rd?.txtValue ?? '']]);
    await expectAppError(sso.verifyDomain(rival.ctx.owner, rc.id, DOMAIN), 'CONFLICT', {
      reason: 'domain_verified_elsewhere',
    });
    // Discovery prefers the verified claim.
    expect(await sso.discover(t.db, { email: `someone@${DOMAIN}` })).toMatchObject({ sso: true, connectionId: connId });
    await sso.deleteConnection(rival.ctx.owner, rc.id);
    await t.db.execute(sql`update sso_domains set verified_at = null where org_id = ${x.orgId}`);
  });
});

describe('SSO discovery', () => {
  it('routes an email by domain; public, unknown, disabled and ambiguous domains are not routed', async () => {
    expect(await sso.discover(t.db, { email: `Lan@${DOMAIN.toUpperCase()}` })).toEqual({
      sso: true,
      connectionId: connId,
      provider: 'oidc',
      name: 'Keycloak công ty',
      orgName: x.name,
    });
    expect(await sso.discover(t.db, { email: 'someone@gmail.com' })).toEqual({ sso: false });
    expect(await sso.discover(t.db, { email: 'someone@nowhere.example' })).toEqual({ sso: false });
    await expectCode(sso.discover(t.db, { email: 'not-an-email' }), 'VALIDATION');
    const rival = await seedOrg(t.db);
    const rc = await sso.createConnection(rival.ctx.owner, {
      provider: 'oidc',
      issuer: idp.issuer,
      clientId: 'r',
      clientSecret: 'r',
      allowedDomains: [DOMAIN],
      enabled: true,
    });
    expect(await sso.discover(t.db, { email: `a@${DOMAIN}` })).toEqual({ sso: false }); // two unverified claims
    await sso.updateConnection(rival.ctx.owner, rc.id, { enabled: false });
    expect(await sso.discover(t.db, { email: `a@${DOMAIN}` })).toMatchObject({ connectionId: connId });
  });
});

describe('SSO login (authorization code + PKCE against a fake IdP)', () => {
  const claimsFor = (email: string, extra: Record<string, unknown> = {}) => ({
    sub: `sub-${email}`,
    email,
    email_verified: true,
    name: 'Trần Lan',
    ...extra,
  });

  it('builds an authorization request with PKCE S256, state and nonce stored server-side', async () => {
    const r = await sso.startLogin(t.db, { connectionId: connId, locale: 'en', emailHint: `lan@${DOMAIN}` });
    const u = new URL(r.redirectUrl);
    expect(`${u.origin}${u.pathname}`).toBe(`${idp.issuer}/authorize`);
    expect(Object.fromEntries(u.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: idp.clientId,
      redirect_uri: 'http://localhost:3000/api/v1/auth/sso/callback',
      scope: 'openid email profile',
      code_challenge_method: 'S256',
      login_hint: `lan@${DOMAIN}`,
    });
    const state = u.searchParams.get('state') as string;
    expect(state.length).toBeGreaterThanOrEqual(43);
    expect(u.searchParams.get('nonce')?.length).toBeGreaterThanOrEqual(43);
    expect(u.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = await one<{ verifier: string; nonce: string; exp: Date }>(
      t.db,
      sql`select code_verifier_enc as verifier, nonce_hash as nonce, expires_at as exp from sso_states where id = ${sha256(state)}`,
    );
    expect(row?.verifier).toMatch(/^v1:/);
    expect(row?.nonce).toBe(sha256(u.searchParams.get('nonce') as string));
    expect((row?.exp.getTime() ?? 0) - Date.now()).toBeLessThanOrEqual(10 * 60_000 + 1000);
    await expectAppError(sso.startLogin(t.db, { connectionId: 'sso_missing' }), 'UNAUTHENTICATED', {
      reason: 'sso_connection_unavailable',
    });
  });

  it('signs an existing member in: pre-MFA session pinned to the org, MFA still required', async () => {
    const { secret } = await auth.beginTotpSetup(t.db, x.member.userId);
    await t.db.execute(sql`update totp_secrets set confirmed_at = now() where user_id = ${x.member.userId}`);
    const { result } = await login(claimsFor(`lan@${DOMAIN}`));
    const r = await result;
    expect(r).toMatchObject({
      userId: x.member.userId,
      orgId: x.orgId,
      locale: 'vi',
      needsMfaSetup: false,
      next: '/vi/me',
      redirect: '/vi/login?mfa=1&next=%2Fvi%2Fme',
    });
    const s = await auth.whoami(t.db, r.sessionToken);
    expect(s.session).toMatchObject({ orgId: x.orgId, mfaPassed: false, authMethod: 'sso', pinnedOrgId: x.orgId });
    await expectCode(auth.ctxFromSession(t.db, r.sessionToken), 'MFA_REQUIRED');
    const done = await auth.verifyTotp(t.db, r.sessionToken, await totpCode(secret), { rotate: true });
    const ctx = await auth.ctxFromSession(t.db, done.sessionToken as string);
    expect(ctx.actor).toMatchObject({ userId: x.member.userId, orgId: x.orgId });
    // The SSO session cannot hop to another org the person belongs to.
    const other = await seedOrg(t.db);
    await addMember(t.db, other.orgId, x.member.userId, 'admin');
    await expectAppError(auth.switchOrg(t.db, done.sessionToken as string, other.orgId), 'FORBIDDEN', {
      reason: 'sso_session_pinned',
    });
    const ok = (await auditRows(t.db, x.orgId, 'auth.sso_login')).filter((a) => a.result === 'ok');
    expect(ok.at(-1)).toMatchObject({ actorId: x.member.userId, meta: { connectionId: connId, provider: 'oidc' } });
    const conn = (await sso.listConnections(x.ctx.owner)).find((c) => c.id === connId);
    expect(conn?.lastLoginAt).not.toBeNull();
    // Client authentication used client_secret_basic and PKCE verifier reached the token endpoint.
    const tokenCall = idp.calls.filter((c) => c.path === '/token').at(-1);
    expect(tokenCall?.auth).toMatch(/^Basic /);
    expect(tokenCall?.body?.code_verifier?.length).toBe(64);
  });

  it('rejects a tampered signature, a foreign key, wrong nonce, wrong audience, wrong issuer and expiry', async () => {
    const cases: [Parameters<FakeOidc['authorize']>[2], string][] = [
      [{ corruptSignature: true }, 'sso_id_token_invalid'],
      [{ signWithOtherKey: true }, 'sso_id_token_invalid'],
      [{ nonce: 'attacker-nonce' }, 'sso_nonce_mismatch'],
      [{ nonce: null }, 'sso_nonce_mismatch'],
      [{ aud: 'someone-else' }, 'sso_audience_mismatch'],
      [{ aud: [idp.clientId, 'other-client'] }, 'sso_audience_mismatch'],
      [{ iss: 'https://evil.example' }, 'sso_issuer_mismatch'],
      [{ expIn: -120, iatIn: -600 }, 'sso_token_expired'],
    ];
    for (const [tamper, reason] of cases) {
      const { result } = await login(claimsFor(`lan@${DOMAIN}`), { tamper });
      await expectAppError(result, 'UNAUTHENTICATED', { reason, locale: 'vi' });
    }
    // Several audiences are fine when azp names us.
    const { result } = await login(claimsFor(`lan@${DOMAIN}`), {
      tamper: { aud: [idp.clientId, 'x'], azp: idp.clientId },
    });
    expect((await result).userId).toBe(x.member.userId);
    const failed = (await auditRows(t.db, x.orgId, 'auth.sso_login')).filter((a) => a.result === 'failed');
    expect(failed.map((f) => f.meta.reason)).toEqual(expect.arrayContaining(cases.map((c) => c[1])));
  });

  it('rejects replayed or forged state, a foreign browser, IdP errors and unverified emails', async () => {
    const first = await login(claimsFor(`lan@${DOMAIN}`));
    await first.result;
    // Replay the same state (single use).
    await expectAppError(
      sso.completeLogin(t.db, { code: first.code, state: first.state, browserBinding: first.start.browserBinding }),
      'UNAUTHENTICATED',
      { reason: 'sso_state_invalid' },
    );
    await expectAppError(
      sso.completeLogin(t.db, { code: 'x', state: 'forged', browserBinding: 'b' }),
      'UNAUTHENTICATED',
      {
        reason: 'sso_state_invalid',
      },
    );
    await expectAppError(sso.completeLogin(t.db, { code: 'x', browserBinding: null }), 'UNAUTHENTICATED', {
      reason: 'sso_state_missing',
    });
    // Callback in a different browser (login CSRF): no / wrong binding cookie.
    await expectAppError((await login(claimsFor(`lan@${DOMAIN}`), { binding: null })).result, 'UNAUTHENTICATED', {
      reason: 'sso_browser_mismatch',
    });
    await expectAppError(
      (await login(claimsFor(`lan@${DOMAIN}`), { binding: 'x'.repeat(43) })).result,
      'UNAUTHENTICATED',
      {
        reason: 'sso_browser_mismatch',
      },
    );
    // Expired state.
    const late = await sso.startLogin(t.db, { connectionId: connId });
    const lateCode = idp.authorize(late.redirectUrl, claimsFor(`lan@${DOMAIN}`));
    await t.db.execute(
      sql`update sso_states set expires_at = now() - interval '1 second' where id = ${sha256(lateCode.state)}`,
    );
    await expectAppError(
      sso.completeLogin(t.db, { ...lateCode, browserBinding: late.browserBinding }),
      'UNAUTHENTICATED',
      { reason: 'sso_state_invalid' },
    );
    // IdP said no.
    const denied = await sso.startLogin(t.db, { connectionId: connId, locale: 'en' });
    const deniedState = new URL(denied.redirectUrl).searchParams.get('state') as string;
    await expectAppError(
      sso.completeLogin(t.db, { state: deniedState, error: 'access_denied', browserBinding: denied.browserBinding }),
      'UNAUTHENTICATED',
      { reason: 'sso_denied', locale: 'en' },
    );
    await expectAppError(
      (await login(claimsFor(`lan@${DOMAIN}`, { email_verified: false }))).result,
      'UNAUTHENTICATED',
      { reason: 'sso_email_unverified' },
    );
    await expectAppError((await login({ sub: 'no-email' })).result, 'UNAUTHENTICATED', { reason: 'sso_email_missing' });
  });

  it('enforces allowed domains and membership rules (invite / JIT only for verified domains)', async () => {
    await expectAppError((await login(claimsFor('lan@evil.example'))).result, 'FORBIDDEN', {
      reason: 'sso_domain_not_allowed',
    });
    // Unknown person, no JIT.
    await expectAppError((await login(claimsFor(`new.person@${DOMAIN}`))).result, 'FORBIDDEN', {
      reason: 'sso_not_a_member',
    });
    // JIT on, but the domain is not verified yet.
    await sso.updateConnection(x.ctx.owner, connId, { jitProvision: true });
    await expectAppError((await login(claimsFor(`new.person@${DOMAIN}`))).result, 'FORBIDDEN', {
      reason: 'sso_not_a_member',
    });
    // Pending invite + unverified domain: must accept from the email first.
    await t.db.execute(sql`delete from rate_limits`);
    const { members } = await import('../src/index');
    await members.invite(x.ctx.owner, { emails: [`invited@${DOMAIN}`], role: 'support', provisionMachine: false });
    await expectAppError((await login(claimsFor(`invited@${DOMAIN}`))).result, 'FORBIDDEN', {
      reason: 'sso_invite_pending',
    });

    await verifyDomainRow(x.orgId, DOMAIN);
    // Verified: the invitation is accepted by SSO…
    const inv = await (await login(claimsFor(`invited@${DOMAIN}`), { locale: 'en' })).result;
    expect(inv).toMatchObject({
      needsMfaSetup: true,
      next: '/en/app',
      redirect: '/en/login?mfa=setup&next=%2Fen%2Fapp',
    });
    const joined = (await auditRows(t.db, x.orgId, 'member.join')).at(-1);
    expect(joined).toMatchObject({ targetId: inv.userId, meta: { via: 'sso', role: 'support' } });
    // …and JIT creates unknown people as members.
    const jit = await (await login(claimsFor(`new.person@${DOMAIN}`, { name: 'Người Mới' }))).result;
    const u = await one<{ name: string; locale: string; status: string; by: string }>(
      t.db,
      sql`select u.name, u.locale, m.status, m.provisioned_by as by from users u join memberships m on m.user_id = u.id
          where u.id = ${jit.userId} and m.org_id = ${x.orgId}`,
    );
    expect(u).toEqual({ name: 'Người Mới', locale: 'vi', status: 'active', by: 'sso_jit' });
    expect(jit.needsMfaSetup).toBe(true);
    // Offboarded people are refused even with a valid IdP assertion.
    await t.db.execute(
      sql`update memberships set status = 'suspended' where org_id = ${x.orgId} and user_id = ${jit.userId}`,
    );
    await expectAppError((await login(claimsFor(`new.person@${DOMAIN}`))).result, 'FORBIDDEN', {
      reason: 'sso_account_suspended',
    });
    // Disabled connection: no new logins.
    const pending = await sso.startLogin(t.db, { connectionId: connId });
    const pc = idp.authorize(pending.redirectUrl, claimsFor(`lan@${DOMAIN}`));
    await sso.updateConnection(x.ctx.owner, connId, { enabled: false });
    await expectAppError(
      sso.completeLogin(t.db, { ...pc, browserBinding: pending.browserBinding }),
      'UNAUTHENTICATED',
      {
        reason: 'sso_connection_unavailable',
      },
    );
    await expectAppError(sso.startLogin(t.db, { connectionId: connId }), 'UNAUTHENTICATED', {
      reason: 'sso_connection_unavailable',
    });
    await sso.updateConnection(x.ctx.owner, connId, { enabled: true, jitProvision: false });
  });

  it('picks up IdP key rotation (unknown kid → JWKS refresh)', async () => {
    const first = await login(claimsFor(`lan@${DOMAIN}`));
    await first.result; // JWKS cached
    await idp.rotateKeys();
    const { result } = await login(claimsFor(`lan@${DOMAIN}`));
    expect((await result).userId).toBe(x.member.userId);
  });

  it('client_secret_post is used when the IdP only offers it', async () => {
    const idp2 = await startFakeOidc({ authMethods: ['client_secret_post'] });
    try {
      const c = await sso.createConnection(x.ctx.owner, {
        provider: 'oidc',
        issuer: idp2.issuer,
        clientId: idp2.clientId,
        clientSecret: idp2.clientSecret,
        allowedDomains: [DOMAIN],
        enabled: true,
      });
      const start = await sso.startLogin(t.db, { connectionId: c.id });
      const { code, state } = idp2.authorize(start.redirectUrl, claimsFor(`lan@${DOMAIN}`));
      const r = await sso.completeLogin(t.db, { code, state, browserBinding: start.browserBinding });
      expect(r.userId).toBe(x.member.userId);
      const call = idp2.calls.find((k) => k.path === '/token');
      expect(call?.auth).toBeUndefined();
      expect(call?.body?.client_secret).toBe(idp2.clientSecret);
      await sso.deleteConnection(x.ctx.owner, c.id);
    } finally {
      await idp2.close();
    }
  });
});

describe('provider claim rules', () => {
  it('Microsoft: verified email (xms_edov) or the administrator-managed UPN; others need email_verified', () => {
    expect(emailFromClaims('microsoft', { email: 'a@contoso.com', xms_edov: true })).toEqual({
      email: 'a@contoso.com',
      verified: true,
    });
    expect(
      emailFromClaims('microsoft', { email: 'spoof@contoso.com', preferred_username: 'real@contoso.com' }),
    ).toEqual({
      email: 'real@contoso.com',
      verified: true,
    });
    expect(emailFromClaims('microsoft', { email: 'x@contoso.com' })).toEqual({
      email: 'x@contoso.com',
      verified: false,
    });
    expect(emailFromClaims('google', { email: 'a@b.com', email_verified: true })).toEqual({
      email: 'a@b.com',
      verified: true,
    });
    expect(emailFromClaims('oidc', { email: 'a@b.com' })).toEqual({ email: 'a@b.com', verified: false });
  });
});
