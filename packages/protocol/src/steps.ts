/**
 * Stable job step keys reported in job_update.step. The web UI maps them to
 * i18n keys `jobs.steps.<key>` (EN + VI).
 */
export const PROVISION_STEPS = [
  { key: 'reserve_resources', progress: 10 },
  { key: 'create_disk', progress: 35 },
  { key: 'boot_install_connector', progress: 65 },
  { key: 'create_user', progress: 85 },
  { key: 'notify', progress: 100 },
] as const;

export type ProvisionStep = (typeof PROVISION_STEPS)[number]['key'];

/** Steps used by the other job types. */
export const JOB_STEPS = {
  queued: 'queued',
  started: 'started',
  starting: 'starting',
  stopping: 'stopping',
  restarting: 'restarting',
  resizing: 'resizing',
  deleting: 'deleting',
  backing_up: 'backing_up',
  uploading: 'uploading',
  restoring: 'restoring',
  done: 'done',
  failed: 'failed',
} as const;
