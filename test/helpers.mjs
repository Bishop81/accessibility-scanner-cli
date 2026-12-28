import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = fileURLToPath(new URL('..', import.meta.url));
export const tempDir = () => mkdtempSync(join(tmpdir(), 'a11y-cli-'));

export function run(cmd, args, { env = {}, onStart } = {}) {
  return new Promise((resolve, reject) => {
    const base = { ...process.env };
    delete base.A11Y_NO_SANDBOX;
    const child = spawn(cmd, args, { cwd: root, env: { ...base, ...env } });
    onStart?.(child);
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

export const cli = (args, options) => run(process.execPath, [join(root, 'scan.mjs'), ...args], options);

export async function serve(handler) {
  const server = createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

// Stands in for Chrome: records how it was started, prints a message, and dies.
export function fakeChrome(message = 'fake chrome') {
  const dir = tempDir();
  const path = join(dir, 'chrome');
  const log = join(dir, 'args');
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "$@" > '${log}'\necho '${message}' >&2\nexit 1\n`, { mode: 0o755 });
  return { path, args: () => readFileSync(log, 'utf8').split('\n') };
}

export const realChrome = [process.env.CHROME_PATH, '/usr/bin/google-chrome', '/opt/google/chrome/chrome',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && existsSync(p));

// Seccomp mode of every renderer under a process. 2 means Chrome's sandbox filter is on.
export function rendererSeccomp(rootPid) {
  const procs = readdirSync('/proc').filter((d) => /^\d+$/.test(d)).flatMap((pid) => {
    try {
      const status = readFileSync(`/proc/${pid}/status`, 'utf8');
      return [{
        pid: Number(pid),
        ppid: Number(status.match(/^PPid:\s+(\d+)/m)[1]),
        seccomp: Number(status.match(/^Seccomp:\s+(\d+)/m)[1]),
        renderer: readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('--type=renderer'),
      }];
    } catch { return []; }
  });
  const family = new Set([rootPid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs) if (family.has(p.ppid) && !family.has(p.pid)) { family.add(p.pid); grew = true; }
  }
  return procs.filter((p) => p.renderer && family.has(p.pid)).map((p) => p.seccomp);
}
