import { z } from 'zod';

/** Where an added computer keeps its file backups; the gateway adds it when the agent collects the job. */
export const repositorySchema = z.object({ url: z.url(), password: z.string().min(1) });
export type BackupRepository = z.infer<typeof repositorySchema>;
