// Public surface of @pc/core (SPEC.md §6).
export * from './contracts';
export { createDb, type Db, getDb, setDb } from './db';
export * from './errors';
export * from './ids';
export { cidrContains, ipInCidrs, isPrivateIp, normalizeCidr, parseCidr, parseIp } from './lib/cidr';
export { safeEqual } from './lib/crypto';
// Helpers other workspaces may need (gateway desktop tunnel, MCP scope pre-checks, UI search parity).
export {
  DESKTOP_CIPHER,
  type DesktopTokenPayload,
  decryptDesktopToken,
  encryptDesktopToken,
} from './lib/desktop-token';
export { desktopTokenKey, env } from './lib/env';
export { MAIL, type MailContent, renderHtml } from './lib/mail';
export { resetOidcCaches } from './lib/oidc';
export { defaultPolicies, normalizeCidrList } from './lib/policies';
export { DEFAULT_SCOPES, decideAction, normalizeAgentPath, pathAllowed, TOOL_KIND, urlAllowed } from './lib/scope';
export {
  assertDataKeyConfigured,
  decryptSecret,
  encryptSecret,
  isEncrypted,
  SECRET_CONTEXT,
  SecretDecryptError,
} from './lib/secret-box';
export { fold } from './lib/text';
export { migrationsDir, migrationsHash, runMigrations } from './migrations';
export * as schema from './schema';
export { AGENT_TOKEN_PREFIX, agents } from './services/agents';
export { audit } from './services/audit';
export { auth, SESSION_COOKIE } from './services/auth';
export { HOST_TOKEN_PREFIX, hosts, normalizeRegistrationCode } from './services/hosts';
export { machines, SIZES } from './services/machines';
export {
  createSmtpTransport,
  type DeliverOptions,
  type DeliverReport,
  deliverOutbox,
  type MailTransport,
  mailRetryDelaySec,
  type OutgoingMail,
} from './services/mailer';
export { members } from './services/members';
export { operator } from './services/operator';
export { orgs, starterTemplates } from './services/orgs';
export {
  SCIM,
  SCIM_TOKEN_PREFIX,
  ScimError,
  type ScimListResponse,
  type ScimUser,
  scim,
  scimBaseUrl,
  scimListQuery,
} from './services/scim';
export {
  assertSecurityConfig,
  deleteOrgSecret,
  getOrgSecret,
  ORG_SECRET,
  type ReencryptReport,
  reencryptSecrets,
  setOrgSecret,
} from './services/security';
export {
  normalizeDomain,
  PUBLIC_EMAIL_DOMAINS,
  redirectUri as ssoRedirectUri,
  SSO_TXT_PREFIX,
  SSO_TXT_VALUE_PREFIX,
  setTxtResolver,
  sso,
} from './services/sso';
