import { scim } from '@pc/core';
import { scimHandler } from '@/lib/api';

export const GET = scimHandler(() => scim.serviceProviderConfig());
