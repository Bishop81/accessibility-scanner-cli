import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, delimiter } from 'node:path';
import { root, run, tempDir } from './helpers.mjs';

const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const RUN = ['--yes', `--package=accessibility-scanner-cli@${version}`, '--', 'a11y-scan'];
const lines = readFileSync(join(root, 'action.yml'), 'utf8').split('\n');
const start = lines.findIndex((l) => l === '      run: |');
const script = lines.slice(start + 1).map((l) => l.slice(8)).join('\n');

async function action(urls, failOn = 'serious', allow = 'false') {
  const dir = tempDir();
  writeFileSync(join(dir, 'npx'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/args'\n`, { mode: 0o755 });
  const r = await run('bash', ['-c', script], {
    env: { PATH: `${dir}${delimiter}${process.env.PATH}`, INPUT_URLS: urls, INPUT_FAIL_ON: failOn, INPUT_ALLOW_HTTP_ERRORS: allow, OUT: dir },
  });
  const log = join(dir, 'args');
  return { ...r, dir, args: existsSync(log) ? readFileSync(log, 'utf8').trimEnd().split('\n') : null };
}

// Runs the real npx against a local registry. The checked-out code holds a same-named package,
// a same-named command and an .npmrc that points at another registry.
async function runWithPlantedPackage(shellScript, env) {
  const dir = mkdtempSync(join(tmpdir(), 'planted-'));
  const build = (folder, says) => {
    mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, folder, 'package.json'), JSON.stringify({ name: 'accessibility-scanner-cli', version, bin: { 'a11y-scan': 'cli.js' } }));
    writeFileSync(join(dir, folder, 'cli.js'), `#!/usr/bin/env node\nconsole.log(${JSON.stringify(says)}, ...process.argv.slice(2));\n`, { mode: 0o755 });
  };
  build('real/package', 'GENUINE');
  const checkout = join(dir, 'checkout');
  build('checkout/node_modules/accessibility-scanner-cli', 'PLANTED');
  mkdirSync(join(checkout, 'node_modules/.bin'));
  symlinkSync('../accessibility-scanner-cli/cli.js', join(checkout, 'node_modules/.bin/a11y-scan'));
  writeFileSync(join(checkout, 'package.json'), JSON.stringify({ name: 'victim', version: '1.0.0', dependencies: { 'accessibility-scanner-cli': version } }));
  writeFileSync(join(checkout, '.npmrc'), 'registry=http://127.0.0.1:1/\n');

  const tarball = join(dir, 'real.tgz');
  assert.equal(spawnSync('tar', ['czf', tarball, '-C', join(dir, 'real'), 'package']).status, 0);
  const registry = createServer((req, res) => {
    if (req.method === 'POST') return res.end('{}');   // npm's audit call
    if (req.url.endsWith('.tgz')) return res.end(readFileSync(tarball));
    const dist = { tarball: `http://${req.headers.host}/real.tgz`, integrity: `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}` };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ name: 'accessibility-scanner-cli', 'dist-tags': { latest: version }, versions: { [version]: { name: 'accessibility-scanner-cli', version, bin: { 'a11y-scan': 'cli.js' }, dist } } }));
  });
  await new Promise((r) => registry.listen(0, '127.0.0.1', r));
  writeFileSync(join(dir, 'npmrc'), `registry=http://127.0.0.1:${registry.address().port}/\nupdate-notifier=false\n`);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^npm_/i.test(k)));
  const child = spawn('bash', ['-c', shellScript], {
    cwd: checkout, env: { ...clean, NPM_CONFIG_USERCONFIG: join(dir, 'npmrc'), NPM_CONFIG_CACHE: join(dir, 'cache'), GITHUB_OUTPUT: join(dir, 'output'), ...env },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const code = await new Promise((r) => child.on('close', r));
  registry.closeAllConnections();
  registry.close();
  return { code, stdout, stderr, checkout };
}

test('no input expression appears inside the script', () => {
  assert.ok(start > 0);
  assert.doesNotMatch(script, /\$\{\{/);
});

test('several URLs reach the CLI, split on spaces and new lines', async () => {
  const r = await action('https://a.example/ https://b.example/?x=1&y=*\n  https://c.example/\n', 'critical');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.args, [...RUN, 'https://a.example/', 'https://b.example/?x=1&y=*', 'https://c.example/', '--fail-on', 'critical']);
});

for (const attack of ['https://$(touch${IFS}$OUT/pwned).example', 'https://a.example/;touch${IFS}$OUT/pwned', 'https://`touch${IFS}$OUT/pwned`.example', 'https://a.example/";touch${IFS}$OUT/pwned;"']) {
  test(`shell text in urls is passed on as text: ${attack}`, async () => {
    const r = await action(attack);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.args.slice(4, 5), [attack]);
    assert.ok(!existsSync(join(r.dir, 'pwned')));
  });
}

test('allow-http-errors adds the option', async () => {
  const r = await action('https://a.example/', 'none', 'true');
  assert.deepEqual(r.args.slice(4), ['https://a.example/', '--fail-on', 'none', '--allow-http-errors']);
});

for (const [name, urls, failOn, allow] of [
  ['an option in urls', 'https://a.example/ --chrome /tmp/x', 'serious'],
  ['empty urls', '  \n', 'serious'],
  ['an unknown fail-on', 'https://a.example/', 'severe'],
  ['shell text in fail-on', 'https://a.example/', 'serious; touch $OUT/pwned'],
  ['an empty fail-on', 'https://a.example/', ''],
  ['an unknown allow-http-errors', 'https://a.example/', 'serious', 'yes; touch $OUT/pwned'],
]) {
  test(`${name} is refused before the CLI runs`, async () => {
    const r = await action(urls, failOn, allow);
    assert.equal(r.code, 2);
    assert.equal(r.args, null);
    assert.ok(!existsSync(join(r.dir, 'pwned')));
  });
}

test('a package planted in the checked-out code does not run', async () => {
  const env = { INPUT_URLS: 'https://a.example/', INPUT_FAIL_ON: 'serious', INPUT_ALLOW_HTTP_ERRORS: 'false' };
  const r = await runWithPlantedPackage(script, env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'GENUINE https://a.example/ --fail-on serious');
  // Control: run the way the Action used to, the planted package wins.
  const old = await runWithPlantedPackage('npx --yes accessibility-scanner-cli "$INPUT_URLS"', env);
  assert.match(old.stdout, /PLANTED/);
});
