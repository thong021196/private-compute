/**
 * Runs once when the server starts. Production refuses to start without its encryption keys
 * (the API would answer 503 anyway); development prints a warning and uses the public dev keys.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') await import('./instrumentation-node');
}
