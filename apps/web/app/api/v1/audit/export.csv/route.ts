import { audit } from '@pc/core';
import { z } from 'zod';
import { handler } from '@/lib/api';

/** CSV download of the audit log (UTF-8 with BOM so Excel shows Vietnamese correctly). */
export const GET = handler({ query: z.object({ since: z.string().max(40).optional() }) }, async ({ ctx, query }) => {
  const csv = await audit.exportCsv(ctx, query);
  const stamp = new Date().toISOString().slice(0, 10);
  return new Response(csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="audit-${stamp}.csv"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  });
});
