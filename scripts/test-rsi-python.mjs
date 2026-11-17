#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const analyzer = fileURLToPath(new URL('../resources/script-efficiency/scan_python.py', import.meta.url));
let cases = 0;
function cli(mode, payload, expectedStatus = 0) {
  const result = spawnSync('python3', [analyzer, mode], {
    input: JSON.stringify(payload), encoding: 'utf8', timeout: 10000, maxBuffer: 5 * 1024 * 1024,
  });
  assert.ifError(result.error);
  assert.equal(result.status, expectedStatus, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  assert.ok(Buffer.byteLength(result.stdout) <= 4 * 1024 * 1024 + 1);
  return JSON.parse(result.stdout);
}
function test(name, run) {
  run();
  cases++;
  console.log(`PASS ${name}`);
}
const setup = `import time
from playwright.sync_api import sync_playwright, expect
pw = sync_playwright().start()
browser = pw.chromium.launch()
page = browser.new_page()
locator = page.locator('#ready')
`;
const source = `${setup}time.sleep(2)
page.wait_for_selector('#ready', timeout=1000)
print('业务: test-key')
`;
function reject(tail, prefix = setup) {
  const result = cli('analyze', { source: prefix + tail });
  assert.equal(result.reason, 'no_eligible_sleep');
  assert.equal(result.candidate, undefined);
}

test('eligible sleep blanks exactly one line, preserving business text', () => {
  const result = cli('analyze', { source });
  assert.equal(result.version, 1);
  assert.equal(result.findings.length, 1);
  assert.equal(result.findings[0].seconds, 2);
  assert.equal(result.candidate.source, source.replace('time.sleep(2)', ''));
  assert.equal(cli('verify', { baseline: source, candidate: result.candidate.source }).ok, true);
});

test('aliases, context provenance, locator wait and expect guards', () => {
  const prefix = setup.replace('import time', 'from time import sleep as pause')
    .replace('sync_playwright, expect', 'sync_playwright as factory, expect as check')
    .replace('sync_playwright()', 'factory()')
    .replace('page = browser.new_page()', 'context = browser.new_context()\npage = context.new_page()');
  for (const guard of ["locator.wait_for(timeout=10)", "check(locator).to_be_visible(timeout=10)", "page.locator('#ready').wait_for(timeout=10)"]) {
    const baseline = `${prefix}pause(0.5)\n${guard}\n`;
    const result = cli('analyze', { source: baseline });
    assert.ok(result.candidate);
    assert.equal(cli('verify', { baseline, candidate: result.candidate.source }).ok, true);
  }
});

test('unrelated edit fails independent verification', () => {
  const candidate = cli('analyze', { source }).candidate.source.replace('test-key', 'sekret');
  const result = cli('verify', { baseline: source, candidate });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unrelated_edit');
});

test('guard deletion or timeout edit fails verification', () => {
  const candidate = cli('analyze', { source }).candidate.source;
  for (const changed of [candidate.replace('timeout=1000', 'timeout=0'), candidate.replace("page.wait_for_selector('#ready', timeout=1000)", '')]) {
    assert.equal(cli('verify', { baseline: source, candidate: changed }).ok, false);
  }
  assert.equal(cli('verify', { baseline: source, candidate: source }).ok, false);
});

test('sleep before click/fill or intervening statement rejected', () => {
  for (const action of ["page.click('#ready')", "locator.fill('sekret')", "print('test-key')"]) {
    reject(`time.sleep(2)\n${action}\nlocator.wait_for(timeout=1000)\n`);
  }
});

test('shadowed imports, reassigned receivers, nested shadows and mutations rejected', () => {
  for (const extra of [
    'time = object()\n', 'page = object()\n', 'def helper(time):\n    pass\n',
    'def helper():\n    import time\n', 'time.sleep = print\n',
    'alias = page\nalias.wait_for_selector = print\n',
    'from unknown import *\n', "globals()['time'] = None\n",
  ]) {
    reject(`time.sleep(2)\npage.wait_for_selector('#ready', timeout=1000)\n${extra}`);
  }
});

test('out of range and dynamic sleeps rejected', () => {
  for (const value of ['31', '0', '-1', 'True', '1e999', 'delay', '1 + 1']) {
    reject(`time.sleep(${value})\nlocator.wait_for(timeout=1000)\n`);
  }
});

test('missing, zero, nonfinite and dynamic timeouts rejected', () => {
  for (const arg of ['', 'timeout=0', 'timeout=-1', 'timeout=True', 'timeout=1e999', 'timeout=duration', '**options']) {
    reject(`time.sleep(2)\nlocator.wait_for(${arg})\n`);
  }
});

test('unknown receiver, annotation-only provenance and dynamic guards rejected', () => {
  reject('time.sleep(2)\nunknown.wait_for(timeout=1000)\n');
  reject("time.sleep(2)\npage.wait_for_selector(selector(), timeout=1000)\n");
  reject("time.sleep(2)\npage.wait_for_selector('#ready', timeout=1000)\n", 'import time\nfrom playwright.sync_api import Page\npage: Page\n');
});

test('nested suites and async sleep rejected', () => {
  reject('if True:\n    time.sleep(2)\n    locator.wait_for(timeout=1000)\n');
  reject('async def run():\n    await time.sleep(2)\n    await locator.wait_for(timeout=1000)\n');
});

test('comments, CRLF, multiline sleeps and Unicode preserved', () => {
  const baseline = `${setup}# 业务\ntime.sleep(\n    2\n)  # keep\n\nlocator.wait_for(timeout=1000)\n`.replaceAll('\n', '\r\n');
  const candidate = cli('analyze', { source: baseline }).candidate.source;
  assert.equal(candidate, baseline.replace('time.sleep(\r\n    2\r\n)', '\r\n\r\n'));
  assert.equal(cli('verify', { baseline, candidate }).ok, true);
  reject('time.sleep(2); print("test-key")\nlocator.wait_for(timeout=1000)\n');
  reject('time.sleep(2); locator.wait_for(timeout=1000)\n');
  reject('time.sleep(\n  # preserve embedded comment\n  2\n)\nlocator.wait_for(timeout=1000)\n');
});

test('multiple eligible removals and verified subset', () => {
  const baseline = `${setup}time.sleep(30)\nlocator.wait_for(timeout=1000)\ntime.sleep(0.25)\nexpect(locator).to_be_visible(timeout=1000)\n`;
  const result = cli('analyze', { source: baseline });
  assert.equal(result.findings.length, 2);
  assert.equal(cli('verify', { baseline, candidate: result.candidate.source }).ok, true);
  assert.equal(cli('verify', { baseline, candidate: baseline.replace('time.sleep(30)', '') }).ok, true);
});

test('invalid input is bounded and never includes source in errors', () => {
  const result = cli('analyze', { source: 'sekret = (' }, 1);
  assert.equal(result.reason, 'source_parse_error');
  assert.ok(!JSON.stringify(result).includes('sekret'));
  assert.equal(cli('verify', { baseline: source, candidate: 'sekret = (' }, 1).ok, false);
  assert.equal(cli('analyze', { source: 'x'.repeat(256 * 1024 + 1) }, 1).reason, 'source_too_large');
  assert.equal(cli('analyze', { source: null }, 1).reason, 'source_must_be_string');
  assert.equal(cli('unsupported', {}, 1).reason, 'invalid_subcommand');
  const malformed = spawnSync('python3', [analyzer, 'analyze'], { input: '{sekret', encoding: 'utf8' });
  assert.equal(malformed.status, 1);
  assert.equal(JSON.parse(malformed.stdout).reason, 'invalid_json');
  const huge = spawnSync('python3', [analyzer, 'analyze'], { input: ' '.repeat(4 * 1024 * 1024 + 1), encoding: 'utf8' });
  assert.equal(huge.status, 1);
  assert.equal(JSON.parse(huge.stdout).reason, 'input_too_large');
});

test('analysis never executes or imports target source', () => {
  const baseline = `raise RuntimeError('sekret')\nimport package_that_does_not_exist\n${source}`;
  const result = cli('analyze', { source: baseline });
  assert.ok(result.candidate);
  assert.equal(cli('verify', { baseline, candidate: result.candidate.source }).ok, true);
});

// Isolated fake readiness model with a deterministic virtual clock. These fixtures
// exercise readiness polling without importing, evaluating or replaying any source.
class FakeReadiness {
  constructor(readyAt) { this.readyAt = readyAt; this.now = 0; }
  sleep(ms) { this.now += ms; }
  waitFor(timeout) {
    const deadline = this.now + timeout;
    while (this.now < this.readyAt && this.now < deadline) this.now++;
    if (this.now < this.readyAt) throw new Error('readiness_timeout');
  }
}
function fixture(readyAt) {
  const result = cli('analyze', { source });
  assert.equal(cli('verify', { baseline: source, candidate: result.candidate.source }).ok, true);
  assert.equal(result.candidate.source, source.replace('time.sleep(2)', ''));
  const baseline = new FakeReadiness(readyAt);
  baseline.sleep(2000);
  baseline.waitFor(1000);
  const optimized = new FakeReadiness(readyAt);
  optimized.waitFor(1000);
  return { baseline, optimized };
}
test('early-ready fake fixture returns immediately', () => {
  const { baseline, optimized } = fixture(0);
  assert.equal(baseline.now, 2000);
  assert.equal(optimized.now, 0);
});
test('delayed-ready fake fixture waits then passes', () => {
  const { baseline, optimized } = fixture(125);
  assert.equal(baseline.now, 2000);
  assert.equal(optimized.now, 125);
});
test('fake readiness timeout still fails; no general equivalence claim', () => {
  const readiness = new FakeReadiness(1001);
  assert.throws(() => readiness.waitFor(1000), /readiness_timeout/);
});
console.log(`\n${cases} RSI Python analyzer tests passed`);
