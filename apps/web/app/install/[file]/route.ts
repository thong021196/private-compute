import { readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Serves the host-agent installers referenced by the connect-server wizard
 * (`/install/host-agent.sh`, `/install/host-agent.ps1`) from the repository's deploy/ folder.
 */
const FILES: Record<string, { file: string; type: string }> = {
  'host-agent.sh': { file: 'install-host-agent.sh', type: 'text/x-shellscript; charset=utf-8' },
  'host-agent.ps1': { file: 'install-host-agent.ps1', type: 'text/plain; charset=utf-8' },
};

export async function GET(_req: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  const entry = FILES[file];
  if (!entry) return new Response('Not found', { status: 404 });
  const roots = [
    process.env.PC_DEPLOY_DIR,
    path.join(/*turbopackIgnore: true*/ process.cwd(), 'deploy'),
    path.join(/*turbopackIgnore: true*/ process.cwd(), '..', '..', 'deploy'),
  ].filter(Boolean) as string[];
  for (const root of roots) {
    try {
      const body = await readFile(path.join(/*turbopackIgnore: true*/ root, entry.file), 'utf8');
      return new Response(body, { headers: { 'content-type': entry.type, 'cache-control': 'public, max-age=300' } });
    } catch {
      /* try next */
    }
  }
  return new Response('Installer not available', { status: 404 });
}
