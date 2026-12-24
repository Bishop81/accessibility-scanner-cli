import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, delimiter } from 'node:path';
import { root, run, tempDir } from './helpers.mjs';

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

test('no input expression appears inside the script', () => {
  assert.ok(start > 0);
  assert.doesNotMatch(script, /\$\{\{/);
});

test('several URLs reach the CLI, split on spaces and new lines', async () => {
  const r = await action('https://a.example/ https://b.example/?x=1&y=*\n  https://c.example/\n', 'critical');
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(r.args, ['--yes', 'accessibility-scanner-cli', 'https://a.example/', 'https://b.example/?x=1&y=*', 'https://c.example/', '--fail-on', 'critical']);
});

for (const attack of ['https://$(touch${IFS}$OUT/pwned).example', 'https://a.example/;touch${IFS}$OUT/pwned', 'https://`touch${IFS}$OUT/pwned`.example', 'https://a.example/";touch${IFS}$OUT/pwned;"']) {
  test(`shell text in urls is passed on as text: ${attack}`, async () => {
    const r = await action(attack);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(r.args.slice(2, 3), [attack]);
    assert.ok(!existsSync(join(r.dir, 'pwned')));
  });
}

test('allow-http-errors adds the option', async () => {
  const r = await action('https://a.example/', 'none', 'true');
  assert.deepEqual(r.args.slice(2), ['https://a.example/', '--fail-on', 'none', '--allow-http-errors']);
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
