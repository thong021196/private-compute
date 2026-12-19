'use client';

import type { JobDto } from '@pc/core';
import { useEffect, useRef, useState } from 'react';
import { get, qs } from '@/lib/client-api';
import { isTerminalJob } from '@/lib/job-errors';

/** Polls GET /jobs?batchId= until every job of the batch has finished (existing jobs polling, 1.5 s). */
export function useBatchJobs(batchId: string | null): { jobs: JobDto[]; done: boolean } {
  const [jobs, setJobs] = useState<JobDto[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setJobs([]);
    if (!batchId) return;
    let alive = true;
    const tick = async () => {
      try {
        const r = await get<{ items: JobDto[] }>(`/jobs${qs({ batchId, limit: 100 })}`);
        if (!alive) return;
        setJobs(r.items);
        const finished = r.items.length > 0 && r.items.every((j) => isTerminalJob(j.status));
        if (!finished) timer.current = setTimeout(tick, 1500);
      } catch {
        if (alive) timer.current = setTimeout(tick, 3000);
      }
    };
    tick();
    return () => {
      alive = false;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [batchId]);
  return { jobs, done: jobs.length > 0 && jobs.every((j) => isTerminalJob(j.status)) };
}
