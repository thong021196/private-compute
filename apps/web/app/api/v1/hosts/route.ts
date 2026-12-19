import { hosts } from '@pc/core';
import { handler, listQuery } from '@/lib/api';

export const GET = handler({ query: listQuery }, ({ ctx, query }) => hosts.listHosts(ctx, query));
