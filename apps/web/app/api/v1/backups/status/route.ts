import { machines } from '@pc/core';
import { handler } from '@/lib/api';

export const GET = handler(({ ctx }) => machines.backupStatus(ctx));
