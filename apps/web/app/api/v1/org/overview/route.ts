import { orgs } from '@pc/core';
import { handler } from '@/lib/api';

export const GET = handler(({ ctx }) => orgs.overview(ctx));
