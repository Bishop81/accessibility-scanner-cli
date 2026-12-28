import test from 'node:test';
import assert from 'node:assert/strict';
import { cli, serve, fakeChrome, realChrome, rendererSeccomp } from './helpers.mjs';

const GOOD = '<!doctype html><html lang="en"><head><title>Good</title></head><body><main><h1>Good page</h1></main></body></html>';
const BAD = '<!doctype html><html lang="en"><head><title>Bad</title></head><body><main><h1>Bad page</h1><img src="data:,"></main></body></html>';
// A port that was just in use and is now closed: the connection is refused.
const deadUrl = async () => { const site = await serve(() => {}); site.close(); return site.url; };
const needsChrome = { skip: realChrome ? false : 'Google Chrome is not installed' };

test('Chrome is started with its sandbox by default', async () => {
  const chrome = fakeChrome();
  const r = await cli(['http://127.0.0.1:1', '--chrome', chrome.path]);
  assert.equal(r.code, 2);
  assert.ok(chrome.args().includes('--disable-gpu'));
  assert.ok(!chrome.args().includes('--no-sandbox'));
});

for (const [name, args, env] of [
  ['--no-sandbox', ['--no-sandbox'], {}],
  ['A11Y_NO_SANDBOX=1', [], { A11Y_NO_SANDBOX: '1' }],
]) {
  test(`${name} turns the sandbox off and says so`, async () => {
    const chrome = fakeChrome();
    const r = await cli(['http://127.0.0.1:1', '--chrome', chrome.path, ...args], { env });
    assert.ok(chrome.args().includes('--no-sandbox'));
    assert.match(r.stderr, /without its sandbox/);
  });
}

test('A11Y_NO_SANDBOX=0 leaves the sandbox on', async () => {
  const chrome = fakeChrome();
  await cli(['http://127.0.0.1:1', '--chrome', chrome.path], { env: { A11Y_NO_SANDBOX: '0' } });
  assert.ok(!chrome.args().includes('--no-sandbox'));
});

for (const message of ['No usable sandbox! Update your kernel', 'Running as root without --no-sandbox is not supported']) {
  test(`a sandbox failure is explained: ${message}`, async () => {
    const r = await cli(['http://127.0.0.1:1', '--chrome', fakeChrome(message).path]);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /A11Y_NO_SANDBOX=1/);
  });
}

test('an unrelated launch failure does not suggest turning the sandbox off', async () => {
  const r = await cli(['http://127.0.0.1:1', '--chrome', fakeChrome('missing library').path]);
  assert.equal(r.code, 2);
  assert.doesNotMatch(r.stderr, /A11Y_NO_SANDBOX/);
  assert.match(r.stderr, /CHROME_PATH/);
});

test('a good page passes, and its renderer really is sandboxed', needsChrome, async () => {
  let child, seccomp;
  const site = await serve((req, res) => {
    if (req.url === '/probe.js' && process.platform === 'linux') seccomp = rendererSeccomp(child.pid);
    res.setHeader('content-type', req.url === '/' ? 'text/html' : 'text/javascript');
    res.end(req.url === '/' ? GOOD.replace('</body>', '<script src="/probe.js"></script></body>') : '');
  });
  try {
    const r = await cli([site.url, '--chrome', realChrome], { onStart: (c) => { child = c; } });
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Passed/);
    if (process.platform === 'linux') {
      assert.ok(seccomp.length > 0);
      assert.ok(seccomp.every((mode) => mode === 2), `seccomp modes: ${seccomp}`);
    }
  } finally { site.close(); }
});

test('violations exit 1, and none ignores them', needsChrome, async () => {
  const site = await serve((req, res) => { res.setHeader('content-type', 'text/html'); res.end(BAD); });
  try {
    const failing = await cli([site.url, '--chrome', realChrome, '--json']);
    assert.equal(failing.code, 1);
    const json = JSON.parse(failing.stdout);
    assert.deepEqual([json.status, json.exitCode, json.notScanned], ['violations', 1, []]);
    assert.ok(json.results[0].violations.some((v) => v.id === 'image-alt'));
    assert.equal((await cli([site.url, '--chrome', realChrome, '--fail-on', 'none'])).code, 0);
  } finally { site.close(); }
});

for (const failOn of ['serious', 'none']) {
  test(`a page that never loaded exits 3 with --fail-on ${failOn}`, needsChrome, async () => {
    const dead = await deadUrl();
    const r = await cli([dead, '--chrome', realChrome, '--fail-on', failOn]);
    assert.equal(r.code, 3);
    assert.doesNotMatch(r.stdout, /Passed/);
    assert.match(r.stdout, /ERR_CONNECTION_REFUSED/);
    assert.ok(r.stdout.includes('Not scanned:') && r.stdout.split('Not scanned:')[1].includes(dead));
  });
}

test('one unscanned page among scanned ones exits 3, in the report and in JSON', needsChrome, async () => {
  const site = await serve((req, res) => { res.setHeader('content-type', 'text/html'); res.end(BAD); });
  try {
    const dead = await deadUrl();
    const args = [site.url, dead, '--chrome', realChrome];
    const text = await cli(args);
    assert.equal(text.code, 3);
    assert.match(text.stdout, /Failing/);
    assert.match(text.stdout, /Not scanned/);
    const r = await cli([...args, '--json']);
    assert.equal(r.code, 3);
    const json = JSON.parse(r.stdout);
    assert.deepEqual([json.status, json.exitCode, json.notScanned], ['notScanned', 3, [dead]]);
    assert.ok(json.results[1].error);
  } finally { site.close(); }
});

const respond = (status, html, headers = {}) => serve((req, res) => { res.writeHead(status, { 'content-type': 'text/html', ...headers }); res.end(html); });

for (const status of [400, 404, 500, 503]) {
  test(`HTTP ${status} counts as not scanned`, needsChrome, async () => {
    const site = await respond(status, GOOD);
    try {
      const args = [site.url, '--chrome', realChrome, '--fail-on', 'none'];
      const text = await cli(args);
      assert.equal(text.code, 3);
      assert.doesNotMatch(text.stdout, /Passed/);
      assert.ok(text.stdout.includes(`answered with HTTP ${status}`));
      const json = JSON.parse((await cli([...args, '--json'])).stdout);
      assert.deepEqual([json.status, json.exitCode, json.notScanned, json.results[0].httpStatus], ['notScanned', 3, [site.url], status]);
      assert.match(json.results[0].error, /error page/);
    } finally { site.close(); }
  });
}

test('--allow-http-errors scans the error page like any other', needsChrome, async () => {
  const good = await respond(404, GOOD), bad = await respond(404, BAD);
  try {
    assert.equal((await cli([good.url, '--chrome', realChrome, '--allow-http-errors'])).code, 0);
    assert.equal((await cli([bad.url, '--chrome', realChrome, '--allow-http-errors'])).code, 1);
  } finally { good.close(); bad.close(); }
});

test('a page that never loaded still exits 3 with --allow-http-errors', needsChrome, async () => {
  assert.equal((await cli([await deadUrl(), '--chrome', realChrome, '--allow-http-errors'])).code, 3);
});

test('a redirect is judged by the page it ends on', needsChrome, async () => {
  const site = await serve((req, res) => {
    const to = { '/ok': '/good', '/broken': '/missing' }[req.url];
    if (to) return res.writeHead(302, { location: to }).end();
    res.writeHead(req.url === '/good' ? 200 : 404, { 'content-type': 'text/html' });
    res.end(GOOD);
  });
  try {
    assert.equal((await cli([`${site.url}/ok`, '--chrome', realChrome])).code, 0);
    assert.equal((await cli([`${site.url}/broken`, '--chrome', realChrome])).code, 3);
  } finally { site.close(); }
});

// Text the policy keeps faint colors and images away from: only a scan of the page as visitors
// get it comes back clean.
const POLICY_PAGE = `<!doctype html><html lang="en"><head><title>t</title></head><body><main><h1>Hi</h1>
  <p style="color:#ccc">The policy blocks this inline color.</p><p id="s">x</p>
  <script>document.getElementById('s').innerHTML = '<img src="data:,">';</script></main></body></html>`;

for (const policy of ["default-src 'self'", "default-src 'none'", "default-src 'self'; require-trusted-types-for 'script'"]) {
  test(`a strict content security policy is scanned as visitors see it: ${policy}`, needsChrome, async () => {
    const site = await respond(200, POLICY_PAGE, { 'content-security-policy': policy });
    const bad = await respond(200, BAD, { 'content-security-policy': policy });
    try {
      const good = await cli([site.url, '--chrome', realChrome, '--fail-on', 'minor']);
      assert.equal(good.code, 0, good.stdout);
      assert.equal((await cli([bad.url, '--chrome', realChrome])).code, 1);
    } finally { site.close(); bad.close(); }
  });
}

test('a page that blocks all scripts ends as not scanned instead of hanging', { ...needsChrome, timeout: 150000 }, async () => {
  const site = await respond(200, GOOD, { 'content-security-policy': 'sandbox' });
  try {
    const r = await cli([site.url, '--chrome', realChrome]);
    assert.equal(r.code, 3);
    assert.match(r.stdout, /may block scripts/);
  } finally { site.close(); }
});

test('page text cannot send terminal codes or start its own line, and --json keeps it whole', needsChrome, async () => {
  const site = await respond(200, `<!doctype html><title>x</title><script>
    const evil = '\\u001b[2J\\u001b]0;title\\u0007\\u202e\\r\\n::error::OWNED\\n';
    const fake = { run: async () => ({ violations: [{ id: evil + 'id', impact: 'serious', help: evil + 'help', nodes: { length: evil } }],
      incomplete: { length: evil }, passes: { length: evil } }) };
    Object.defineProperty(window, 'axe', { get: () => fake, set() {} });
  </script>`);
  try {
    const text = await cli([site.url, '--chrome', realChrome]);
    assert.equal(text.code, 1);
    assert.match(text.stdout, /OWNED/);
    assert.doesNotMatch(text.stdout, /^\s*::error/m);
    const withoutOurColors = text.stdout.replace(/\u001b\[\d+m/g, '').replace(/\n/g, '');
    assert.doesNotMatch(withoutOurColors, /[\p{Cc}\u202e]/u);
    const json = JSON.parse((await cli([site.url, '--chrome', realChrome, '--json'])).stdout);
    assert.match(json.results[0].violations[0].id, /\u001b\[2J[\s\S]*\n::error::OWNED\nid$/);
  } finally { site.close(); }
});
