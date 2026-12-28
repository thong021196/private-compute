/** What the agent can tell about the computer it runs on itself. */
import fs from 'node:fs/promises';
import os from 'node:os';

/** "Windows 11 Pro", "Ubuntu 24.04.5 LTS" */
export async function osName(): Promise<string> {
  if (process.platform === 'win32') return os.version();
  const release = await fs.readFile('/etc/os-release', 'utf8').catch(() => '');
  return /^PRETTY_NAME="?([^"\n]+)/m.exec(release)?.[1] ?? `${os.type()} ${os.release()}`;
}

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    idle += c.times.idle;
    total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
  }
  return { idle, total };
}

/** Every call answers how busy the processor was since the call before. */
export function cpuMeter(): () => number {
  let last = cpuTimes();
  return () => {
    const now = cpuTimes();
    const total = now.total - last.total;
    const idle = now.idle - last.idle;
    last = now;
    return total > 0 ? Math.max(0, Math.min(100, Math.round((1 - idle / total) * 100))) : 0;
  };
}
