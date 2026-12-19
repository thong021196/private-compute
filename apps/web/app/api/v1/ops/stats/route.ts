import { operator } from '@pc/core';
import { handler } from '@/lib/api';

export const GET = handler({ auth: 'operator' }, ({ ctx }) => operator.platformStats(ctx));
