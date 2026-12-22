'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tmpDir, writeJson } = require('./helpers.js');

const NODE = 'https://nodejs.org/dist/index.json';
const IMAGE = 'https://hub.docker.com/v2/repositories/library/node/tags/22.24.0-alpine3.24';
const PACKAGE = 'https://registry.npmjs.org/doclines/latest';
const MCP = 'https://api.github.com/repos/modelcontextprotocol/modelcontextprotocol/releases?per_page=100';
const ADVISORY = 'https://example.com/advisories/first';
const SECOND_ADVISORY = 'https://example.com/advisories/second';
const LOCK_AUDIT = 'npm audit (package-lock.json)';
const FRESH_AUDIT = 'npm audit (fresh install)';
const FRESH_RESOLVE = 'npm install (fresh install)';
const ROOT = tmpDir('everkeep-upstream-test-');
const PACKAGE_JSON = { name: 'everkeep-test', version: '1.0.0', dependencies: { doclines: '0.1.2' } };
const LOCK = { lockfileVersion: 3, packages: {
  '': PACKAGE_JSON,
  'node_modules/doclines': { version: '0.1.2' },
  'node_modules/transitive': { version: '1.0.0' },
  'node_modules/@scope/utility': { version: '2.0.0' },
  'node_modules/optional': { version: '1.0.0', optional: true },
} };
writeJson(path.join(ROOT, 'package.json'), PACKAGE_JSON);
writeJson(path.join(ROOT, 'package-lock.json'), LOCK);

const load = () => import('../tools/check-upstream.mjs');
const node = (version, security = false) => ({ version: `v${version}`, security });
const release = (tag_name, flags = {}) => ({ tag_name, draft: false, prerelease: false, ...flags });
const vulnerability = (severity, ...via) => ({ severity, via });
const audit = (vulnerabilities = {}, status = 0) => ({
  stdout: JSON.stringify({
    auditReportVersion: 2,
    vulnerabilities,
    metadata: { vulnerabilities: { total: Object.keys(vulnerabilities).length } },
  }),
  status,
});
const status = code => new Response(null, { status: code });
const resolved = { stdout: '{}', status: 0 };

function setup({
  routes = {},
  dockerfile = 'FROM node:22.24.0-alpine3.24\n',
  auditRunner = () => audit(),
  freshAuditRunner = () => audit(),
  freshLock = LOCK,
  resolveRunner = cwd => {
    writeJson(path.join(cwd, 'package-lock.json'), freshLock);
    return resolved;
  },
  githubToken = '',
} = {}) {
  const defaults = {
    [NODE]: [node('22.24.0')],
    [IMAGE]: { name: '22.24.0-alpine3.24' },
    [PACKAGE]: { version: '0.1.2' },
    [MCP]: [release('2026-07-28')],
  };
  const calls = [];
  const auditDirs = [];
  const resolveDirs = [];
  const options = {
    root: ROOT,
    dockerfile,
    dependencies: { doclines: '0.1.2' },
    supportedVersions: ['2026-07-28', '2025-11-25'],
    auditRunner(cwd) {
      auditDirs.push(cwd);
      return cwd === ROOT ? auditRunner(cwd) : freshAuditRunner(cwd);
    },
    resolveRunner(cwd) {
      resolveDirs.push(cwd);
      return resolveRunner(cwd);
    },
    githubToken,
    async fetch(url, request) {
      calls.push({ url, ...request });
      assert.ok(Object.hasOwn(routes, url) || Object.hasOwn(defaults, url), url);
      const reply = Object.hasOwn(routes, url) ? routes[url] : defaults[url];
      return typeof reply === 'function' ? reply() : Response.json(reply);
    },
  };
  return { options, calls, auditDirs, resolveDirs };
}

test('Node uses the newest release in the image major and asks for its tag only when behind', async t => {
  const { checkUpstream } = await load();
  for (const [pinned, releases, expected] of [
    ['22.24.0', [node('22.24.0')], null],
    ['22.24.0', [node('24.10.0', true), node('22.24.0')], null],
    ['22.24.0', [node('27.0.0-alpha.0.4.0'), node('22.24.0')], null],
    ['22.24.0', [node('22.25.0-rc.1'), node('22.24.0')], null],
    ['22.23.3', [node('22.23.3'), node('22.24.0')], /22\.23\.3.*22\.24\.0$/],
    ['22.23.3', [node('22.24.0'), node('22.23.4', true)], /22\.23\.3.*22\.24\.0.*security/],
    ['22.9.0', [node('24.10.0', true), node('22.9.0'), node('22.24.0')], /22\.9\.0.*22\.24\.0$/],
  ]) {
    await t.test(`${pinned} versus ${releases.map(r => r.version).join(', ')}`, async () => {
      const { options, calls } = setup({
        dockerfile: `FROM node:${pinned}-alpine3.24\r\n`,
        routes: { [NODE]: releases },
      });
      const findings = await checkUpstream(options);
      assert.equal(calls.filter(({ url }) => url === IMAGE).length, expected ? 1 : 0);
      assert.deepEqual(findings.map(({ level }) => level), expected ? ['error'] : []);
      if (expected) assert.match(findings[0].message, expected);
    });
  }
});

test('a Dockerfile without a Node base reports an error and the independent checks run', async () => {
  const { checkUpstream } = await load();
  const { options, calls } = setup({ dockerfile: 'FROM alpine:3.24\n' });
  const [finding, ...rest] = await checkUpstream(options);
  assert.equal(finding.level, 'error');
  assert.match(finding.message, /^Dockerfile: .*FROM node/);
  assert.deepEqual(rest, []);
  assert.deepEqual(calls.map(({ url }) => url), [PACKAGE, MCP]);
});

test('a missing Docker tag downgrades Node to a warning, a 500 leaves errors after one retry', async () => {
  const { checkUpstream } = await load();
  const dockerfile = 'FROM node:22.23.3-alpine3.24';
  const missing = setup({ dockerfile, routes: { [IMAGE]: () => status(404) } });
  const [warning] = await checkUpstream(missing.options);
  assert.equal(warning.level, 'warning');
  assert.match(warning.message, /22\.23\.3.*22\.24\.0.*not available/);
  assert.equal(missing.calls.filter(({ url }) => url === IMAGE).length, 1);

  const failed = setup({ dockerfile, routes: { [IMAGE]: () => status(500) } });
  const findings = await checkUpstream(failed.options);
  assert.deepEqual(findings.map(({ level }) => level), ['error', 'error']);
  assert.match(findings[0].message, /22\.23\.3.*22\.24\.0/);
  assert.equal(findings[1].message, `${IMAGE}: HTTP 500`);
  assert.equal(failed.calls.filter(({ url }) => url === IMAGE).length, 2);
});

test('npm audit uses the JSON report and handles execution and format errors', async t => {
  const { checkUpstream } = await load();
  const one = { doclines: vulnerability('low', { url: ADVISORY }) };
  for (const [name, auditRunner, expected] of [
    ['clean', () => audit(), null],
    ['one finding', () => audit(one), `${LOCK_AUDIT}: doclines (low) - ${ADVISORY}`],
    ['exit code 1 with a finding', () => audit(one, 1), `${LOCK_AUDIT}: doclines (low) - ${ADVISORY}`],
    ['invalid JSON', () => ({ stdout: 'npm failed', status: 1 }), `${LOCK_AUDIT}: invalid JSON`],
    ['error field', () => ({ stdout: '{"error":{"code":"ENOTFOUND"}}', status: 1 }), `${LOCK_AUDIT}: ENOTFOUND`],
    ['missing fields', () => ({ stdout: '{}', status: 0 }), `${LOCK_AUDIT}: missing vulnerabilities object`],
    ['incomplete report', () => ({ stdout: '{"vulnerabilities":{}}', status: 0 }), `${LOCK_AUDIT}: invalid report version or vulnerability total`],
    ['process failure', () => { throw Object.assign(new Error('spawn failed'), { code: 'ENOENT' }); }, `${LOCK_AUDIT}: could not run npm (ENOENT)`],
  ]) {
    await t.test(name, async () => {
      const { options } = setup({ auditRunner });
      assert.deepEqual(await checkUpstream(options), expected ? [{ level: 'error', message: expected }] : []);
    });
  }
});

test('audit follows via references and handles cycles, duplicate URLs and missing packages', async () => {
  const { checkUpstream } = await load();
  const valid = setup({ auditRunner: () => audit({
    first: vulnerability('critical', 'second', 'third'),
    second: vulnerability('high', 'first', { url: ADVISORY }),
    third: vulnerability('moderate', { url: ADVISORY }, { url: SECOND_ADVISORY }),
  }, 1) });
  const findings = await checkUpstream(valid.options);
  assert.deepEqual(findings.map(({ level }) => level), ['error', 'error', 'error']);
  for (const finding of findings) {
    assert.doesNotMatch(finding.message, /invalid report/);
    assert.equal(finding.message.split(ADVISORY).length - 1, 1);
    assert.ok(finding.message.includes(SECOND_ADVISORY));
  }

  const withoutAdvisory = setup({ auditRunner: () => audit({
    first: vulnerability('moderate', 'second'),
    second: vulnerability('low', 'first'),
  }, 1) });
  assert.deepEqual(await checkUpstream(withoutAdvisory.options), [
    { level: 'error', message: `${LOCK_AUDIT}: first (moderate) - invalid report: no advisory URL` },
    { level: 'error', message: `${LOCK_AUDIT}: second (low) - invalid report: no advisory URL` },
  ]);

  const missing = setup({ auditRunner: () => audit({
    first: vulnerability('high', 'missing', { url: ADVISORY }),
  }, 1) });
  assert.deepEqual(await checkUpstream(missing.options), [{
    level: 'error',
    message: `${LOCK_AUDIT}: first (high) - ${ADVISORY}, invalid report: missing via entry missing`,
  }]);
});

test('direct dependencies only warn for newer stable versions', async t => {
  const { checkUpstream } = await load();
  for (const [latest, warn] of [['0.1.2', false], ['0.1.10', true], ['0.2.0-rc.1', false]]) {
    await t.test(latest, async () => {
      const { options } = setup({ routes: { [PACKAGE]: { version: latest } } });
      assert.deepEqual(await checkUpstream(options), warn ? [{
        level: 'warning', message: `npm: doclines 0.1.2 is behind ${latest}`,
      }] : []);
    });
  }
});

test('MCP checks strictly dated, published stable releases across pages', async () => {
  const { checkUpstream } = await load();
  const page2 = `${MCP}&page=2`;
  const { options, calls } = setup({ routes: {
    [MCP]: () => Response.json([
      release('2099-01-01', { draft: true }),
      release('2099-02-01', { prerelease: true }),
      release('2099-03-01-final'),
      release('2099-04-01\n'),
      release('2026-07-28'),
    ], { headers: { Link: `<${page2}>; rel="next"` } }),
    [page2]: [release('2027-01-01'), release('2025-11-25')],
  } });
  assert.deepEqual(await checkUpstream(options), [{
    level: 'warning', message: 'MCP: server supports 2026-07-28, latest published revision is 2027-01-01',
  }]);
  assert.ok(calls.some(({ url }) => url === page2));

  const noStable = setup({ routes: { [MCP]: [release('2024-11-05-final')] } });
  assert.deepEqual(await checkUpstream(noStable.options), [{
    level: 'error', message: `${MCP}: no published dated MCP revision`,
  }]);
});

test('GitHub token stays on api.github.com and HTTP auth or rate failures name the source', async t => {
  const { runUpstream } = await load();
  const githubToken = 'test-token-value';
  for (const code of [302, 403, 429]) {
    await t.test(`HTTP ${code}`, async () => {
      const { options, calls } = setup({
        githubToken,
        routes: { [MCP]: () => new Response(githubToken, { status: code, headers: { Location: PACKAGE } }) },
      });
      const output = [];
      assert.equal(await runUpstream(options, line => output.push(line)), 1);
      const github = calls.find(({ url }) => url === MCP);
      assert.equal(github.headers.Authorization, `Bearer ${githubToken}`);
      assert.equal(github.redirect, 'manual');
      assert.ok(calls.filter(({ url }) => url !== MCP).every(({ headers }) => !headers?.Authorization));
      assert.deepEqual(output, [`error: ${MCP}: HTTP ${code}`, 'check-upstream: 1 error, 0 warnings']);
    });
  }
});

test('every HTTP source retries network errors and 5xx, and reports malformed JSON or shape', async t => {
  const { checkUpstream } = await load();
  for (const [url, success] of [
    [NODE, [node('22.24.0')]],
    [IMAGE, { name: '22.24.0-alpine3.24' }],
    [PACKAGE, { version: '0.1.2' }],
    [MCP, [release('2026-07-28')]],
  ]) {
    await t.test(new URL(url).hostname, async () => {
      const dockerfile = url === IMAGE ? 'FROM node:22.23.3-alpine3.24' : 'FROM node:22.24.0-alpine3.24';
      for (const [respond, attempts, failure] of [
        [() => { throw new TypeError('fetch failed'); }, 2, 'network error'],
        [attempt => attempt === 1 ? status(503) : Response.json(success), 2, null],
        [attempt => { if (attempt === 1) throw new TypeError('fetch failed'); return Response.json(success); }, 2, null],
        [() => new Response('bad json'), 1, 'invalid JSON'],
        [() => Response.json({}), 1, 'unexpected response format'],
      ]) {
        let tried = 0;
        const { options, calls } = setup({ dockerfile, routes: { [url]: () => respond(++tried) } });
        const findings = await checkUpstream(options);
        assert.equal(tried, attempts);
        const relevant = findings.filter(finding => finding.message.startsWith(`${url}:`));
        assert.deepEqual(relevant, failure ? [{ level: 'error', message: `${url}: ${failure}` }] : []);
        const signals = calls.filter(call => call.url === url).map(call => call.signal);
        assert.ok(signals.every(signal => signal instanceof AbortSignal));
        assert.equal(new Set(signals).size, attempts);
      }
    });
  }
});

test('prints all findings and one summary, and only errors make the exit code 1', async () => {
  const { runUpstream } = await load();
  const routes = {
    [NODE]: [node('22.24.0', true)],
    [PACKAGE]: { version: '0.1.3' },
    [MCP]: [release('2027-01-01')],
  };
  const { options } = setup({
    dockerfile: 'FROM node:22.23.3-alpine3.24',
    routes,
    auditRunner: () => audit({ example: vulnerability('info', { url: ADVISORY }) }, 1),
  });
  const output = [];
  assert.equal(await runUpstream(options, line => output.push(line)), 1);
  assert.deepEqual(output, [
    'error: Dockerfile: Node 22.23.3 is behind 22.24.0 (includes security releases)',
    `error: ${LOCK_AUDIT}: example (info) - ${ADVISORY}`,
    'warning: npm: doclines 0.1.2 is behind 0.1.3',
    'warning: MCP: server supports 2026-07-28, latest published revision is 2027-01-01',
    'check-upstream: 2 errors, 2 warnings',
  ]);

  output.length = 0;
  assert.equal(await runUpstream(setup({ routes }).options, line => output.push(line)), 0);
  assert.deepEqual(output, [
    'warning: npm: doclines 0.1.2 is behind 0.1.3',
    'warning: MCP: server supports 2026-07-28, latest published revision is 2027-01-01',
    'check-upstream: 0 errors, 2 warnings',
  ]);
});

test('audits both dependency trees and labels each finding', async t => {
  const { runUpstream } = await load();
  const clean = () => audit();
  const vulnerable = () => audit({ transitive: vulnerability('high', { url: ADVISORY }) }, 1);
  for (const [name, auditRunner, freshAuditRunner, trees] of [
    ['both clean', clean, clean, []],
    ['lock only', vulnerable, clean, [LOCK_AUDIT]],
    ['fresh only', clean, vulnerable, [FRESH_AUDIT]],
    ['both vulnerable', vulnerable, vulnerable, [LOCK_AUDIT, FRESH_AUDIT]],
  ]) {
    await t.test(name, async () => {
      const { options, auditDirs, resolveDirs } = setup({
        auditRunner,
        freshAuditRunner,
        resolveRunner(cwd) {
          assert.deepEqual(fs.readdirSync(cwd), ['package.json']);
          assert.deepEqual(fs.readFileSync(path.join(cwd, 'package.json')), fs.readFileSync(path.join(ROOT, 'package.json')));
          writeJson(path.join(cwd, 'package-lock.json'), LOCK);
          return resolved;
        },
      });
      const output = [];
      assert.equal(await runUpstream(options, line => output.push(line)), trees.length ? 1 : 0);
      assert.deepEqual(output.slice(0, -1), trees.map(tree => `error: ${tree}: transitive (high) - ${ADVISORY}`));
      assert.equal(resolveDirs.length, 1);
      assert.deepEqual(auditDirs, [ROOT, resolveDirs[0]]);
      assert.ok(!fs.existsSync(resolveDirs[0]), 'the fresh tree is removed after auditing');
    });
  }
});

test('lock comparison ignores placement, duplicate versions and optional entries', async t => {
  const { runUpstream } = await load();
  const prefix = 'warning: package-lock.json differs from a fresh install: ';
  for (const [name, edit, differences] of [
    ['equal', () => {}, ''],
    ['updated, added and removed packages', packages => {
      packages['node_modules/transitive'].version = '1.1.0';
      packages['node_modules/added'] = { version: '3.0.0' };
      delete packages['node_modules/@scope/utility'];
    }, '@scope/utility 2.0.0 -> (absent), added (absent) -> 3.0.0, transitive 1.0.0 -> 1.1.0'],
    ['moved and duplicated packages', packages => {
      delete packages['node_modules/@scope/utility'];
      packages['node_modules/doclines/node_modules/@scope/utility'] = { version: '2.0.0' };
      packages['node_modules/doclines/node_modules/transitive'] = { version: '1.0.0' };
    }, ''],
    ['multiple versions of one package', packages => {
      packages['node_modules/doclines/node_modules/transitive'] = { version: '2.0.0' };
    }, 'transitive 1.0.0 -> 1.0.0 + 2.0.0'],
    ['different optional entries', packages => {
      delete packages['node_modules/optional'];
      packages['node_modules/other-optional'] = { version: '1.0.0', optional: true };
    }, ''],
  ]) {
    await t.test(name, async () => {
      const freshLock = structuredClone(LOCK);
      edit(freshLock.packages);
      const { options } = setup({ freshLock });
      const output = [];
      assert.equal(await runUpstream(options, line => output.push(line)), 0);
      assert.deepEqual(output, differences ? [prefix + differences, 'check-upstream: 0 errors, 1 warning'] : [
        'check-upstream: 0 errors, 0 warnings',
      ]);
    });
  }
});

test('a failed fresh resolution leaves the other checks running and removes its directory', async t => {
  const { runUpstream } = await load();
  const summary = 'FetchError: request failed, reason: connect ECONNREFUSED 127.0.0.1:9';
  for (const [name, resolveRunner, reason] of [
    ['install fails', () => ({
      stdout: JSON.stringify({ error: { code: 'ECONNREFUSED', summary, detail: 'unused detail' } }),
      status: 1,
    }), summary],
    ['process cannot start', () => { throw Object.assign(new Error('spawn failed'), { code: 'EINVAL' }); }, 'could not run npm (EINVAL)'],
    ['missing lock', () => resolved, 'missing package-lock.json'],
    ['malformed lock', cwd => {
      fs.writeFileSync(path.join(cwd, 'package-lock.json'), 'broken JSON');
      return resolved;
    }, 'package-lock.json is not JSON'],
  ]) {
    await t.test(name, async () => {
      const { options, auditDirs, resolveDirs } = setup({
        routes: { [PACKAGE]: { version: '0.1.3' } },
        auditRunner: () => audit({ doclines: vulnerability('low', { url: ADVISORY }) }, 1),
        resolveRunner,
      });
      const output = [];
      assert.equal(await runUpstream(options, line => output.push(line)), 1);
      assert.deepEqual(output, [
        `error: ${LOCK_AUDIT}: doclines (low) - ${ADVISORY}`,
        `error: ${FRESH_RESOLVE}: ${reason}`,
        'warning: npm: doclines 0.1.2 is behind 0.1.3',
        'check-upstream: 2 errors, 1 warning',
      ]);
      assert.deepEqual(auditDirs, [ROOT]);
      assert.equal(resolveDirs.length, 1);
      assert.ok(!fs.existsSync(resolveDirs[0]), 'the fresh tree is removed after failure');
    });
  }
});

test('npm failure reasons are single-line, bounded and omit URL credentials', async () => {
  const { runUpstream } = await load();
  const url = 'http://mock-user:mock-password@127.0.0.1:9/registry';
  const message = `request to ${url} failed, reason: connect ECONNREFUSED\r\n${'x'.repeat(250)}`;
  const { options, resolveDirs } = setup({
    auditRunner: () => ({ stdout: JSON.stringify({ message, error: { summary: '', detail: '' } }), status: 1 }),
    resolveRunner: () => ({ stdout: JSON.stringify({ error: { summary: message } }), status: 1 }),
  });
  const output = [];
  assert.equal(await runUpstream(options, line => output.push(line)), 1);
  for (const [index, source] of [LOCK_AUDIT, FRESH_RESOLVE].entries()) {
    const line = output[index];
    assert.ok(line.startsWith(`error: ${source}: request to http://[redacted]@127.0.0.1:9/registry`));
    assert.match(line, /ECONNREFUSED x/);
    assert.doesNotMatch(line, /[\r\n]|mock-user|mock-password/);
    assert.equal(line.length, 200);
  }
  assert.equal(output.length, 3);
  assert.equal(resolveDirs.length, 1);
  assert.ok(!fs.existsSync(resolveDirs[0]));
});
