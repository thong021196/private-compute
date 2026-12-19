import { sso } from '@pc/core';
import { handler } from '@/lib/api';

/** Fetches the IdP discovery document + signing keys and records the result (`{ ok, error? }`). */
export const POST = handler(({ ctx, params }) => sso.testConnection(ctx, params.id ?? ''));
