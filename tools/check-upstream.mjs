#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const ROOT = path.resolve(import.meta.dirname, '..');
const NODE_INDEX = 'https://nodejs.org/dist/index.json';
const DOCKER_TAGS = 'https://hub.docker.com/v2/repositories/library/node/tags/';
const NPM_REGISTRY = 'https://registry.npmjs.org/';
const MCP_RELEASES = 'https://api.github.com/repos/modelcontextprotocol/modelcontextprotocol/releases?per_page=100';
const AUDIT = 'npm audit';
const AUDIT_ARGS = ['audit', '--omit=dev', '--omit=optional', '--json'];
const REQUEST_TIMEOUT_MS = 20_000;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const REVISION = /^\d{4}-\d{2}-\d{2}$/;
const execFileAsync = promisify(execFile);

class CheckError extends Error {}

const error = message => ({ level: 'error', message });
const warning = message => ({ level: 'warning', message });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isRevision = value => typeof value === 'string' && REVISION.test(value);

function unexpected(source, detail = 'unexpected response format') {
  return new CheckError(`${source}: ${detail}`);
}

async function collect(source, check) {
  try {
    return await check();
  } catch (e) {
    return [error(e instanceof CheckError ? e.message : `${source}: check failed`)];
  }
}

async function getJson(fetchImpl, url, { allowNotFound = false, headers } = {}) {
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetchImpl(url, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: 'manual',
        headers,
      });
    } catch (e) {
      if (attempt === 0) continue;
      throw unexpected(url, e?.name === 'TimeoutError' ? 'request timed out' : 'network error');
    }

    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      if (response.status === 404 && allowNotFound) return { status: 404 };
      if (response.status >= 500 && response.status < 600 && attempt === 0) continue;
      throw unexpected(url, `HTTP ${response.status}`);
    }

    try {
      return { status: 200, data: await response.json(), link: response.headers.get('link') };
    } catch (e) {
      if (e instanceof SyntaxError) throw unexpected(url, 'invalid JSON');
      if (attempt === 0) continue;
      throw unexpected(url, 'could not read response body');
    }
  }
}

function parseVersion(value) {
  const match = typeof value === 'string' && VERSION.exec(value);
  if (!match) return null;
  const numbers = match.slice(1, 4).map(Number);
  if (!numbers.every(Number.isSafeInteger)) return null;
  return { numbers, prerelease: Boolean(match[4]) };
}

function compare(a, b) {
  return a.numbers[0] - b.numbers[0] || a.numbers[1] - b.numbers[1] || a.numbers[2] - b.numbers[2];
}

async function checkNode(dockerfile, fetchImpl) {
  const base = /^[ \t]*FROM[ \t]+node:(\d+\.\d+\.\d+)-([a-z0-9][a-z0-9._-]*)(?=[ \t\r\n]|$)/im.exec(dockerfile);
  const current = parseVersion(base?.[1]);
  if (!current) throw unexpected('Dockerfile', 'expected a FROM node:<version>-<variant> line');

  const { data } = await getJson(fetchImpl, NODE_INDEX);
  if (!Array.isArray(data)) throw unexpected(NODE_INDEX);
  const releases = data.map(release => {
    const tag = release?.version;
    const version = typeof tag === 'string' && tag.startsWith('v') && parseVersion(tag.slice(1));
    if (!version || typeof release.security !== 'boolean') throw unexpected(NODE_INDEX);
    return { tag: tag.slice(1), version, security: release.security };
  }).filter(({ version }) => version.numbers[0] === current.numbers[0] && !version.prerelease);
  if (!releases.length) throw unexpected(NODE_INDEX, `no Node ${current.numbers[0]}.x releases`);
  const [newest] = releases.sort((a, b) => compare(b.version, a.version));
  if (compare(newest.version, current) <= 0) return [];

  const security = releases.some(release => release.security && compare(release.version, current) > 0);
  const message = `Dockerfile: Node ${base[1]} is behind ${newest.tag}` +
    (security ? ' (includes security releases)' : '');
  const tag = `${newest.tag}-${base[2]}`;
  const url = DOCKER_TAGS + tag;
  try {
    const { status, data: image } = await getJson(fetchImpl, url, { allowNotFound: true });
    if (status === 404) return [warning(`${message} - node:${tag} is not available on Docker Hub yet`)];
    if (image?.name !== tag) throw unexpected(url);
    return [error(message)];
  } catch (e) {
    return [error(message), error(e instanceof CheckError ? e.message : `${url}: check failed`)];
  }
}

export async function runNpmAudit(cwd) {
  const env = {
    ...process.env,
    npm_config_fetch_timeout: String(REQUEST_TIMEOUT_MS),
    npm_config_fetch_retries: '1',
  };
  delete env.GITHUB_TOKEN;
  const options = { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 };
  const windows = process.platform === 'win32';
  const command = windows ? `npm.cmd ${AUDIT_ARGS.join(' ')}` : 'npm';
  try {
    const { stdout } = await execFileAsync(command, windows ? [] : AUDIT_ARGS, { ...options, shell: windows });
    return { stdout, status: 0 };
  } catch (e) {
    if (!Number.isInteger(e.code)) throw e;
    return { stdout: e.stdout, status: e.code };
  }
}

function advisories(report, name) {
  const urls = new Set();
  const problems = new Set();
  const pending = [name];
  const visited = new Set();
  while (pending.length) {
    const next = pending.pop();
    if (visited.has(next)) continue;
    visited.add(next);
    if (!Object.hasOwn(report, next)) {
      problems.add(`missing via entry ${next}`);
      continue;
    }
    const via = report[next]?.via;
    if (!Array.isArray(via)) {
      problems.add(`invalid via list for ${next}`);
      continue;
    }
    for (const entry of via) {
      if (typeof entry === 'string' && entry) pending.push(entry);
      else if (typeof entry?.url === 'string' && /^https?:\/\/[^\s]+$/.test(entry.url)) urls.add(entry.url);
      else problems.add(`invalid advisory for ${next}`);
    }
  }
  return { urls: [...urls], problems: [...problems] };
}

async function checkAudit(auditRunner, root) {
  const { stdout } = await auditRunner(root);
  let report;
  try {
    report = JSON.parse(stdout);
  } catch {
    throw unexpected(AUDIT, 'invalid JSON');
  }
  if (isObject(report) && Object.hasOwn(report, 'error')) throw unexpected(AUDIT, 'reported an error');
  if (!isObject(report?.vulnerabilities)) throw unexpected(AUDIT, 'missing vulnerabilities object');

  const findings = [];
  const entries = Object.entries(report.vulnerabilities);
  if (report.auditReportVersion !== 2 || report.metadata?.vulnerabilities?.total !== entries.length) {
    findings.push(error(`${AUDIT}: invalid report version or vulnerability total`));
  }
  for (const [name, vulnerability] of entries) {
    const severity = vulnerability?.severity;
    const label = ['info', 'low', 'moderate', 'high', 'critical'].includes(severity) ? severity : 'unknown severity';
    const { urls, problems } = advisories(report.vulnerabilities, name);
    if (label !== severity) problems.push('invalid severity');
    if (!urls.length) problems.push('no advisory URL');
    const details = [...urls, ...problems.map(problem => `invalid report: ${problem}`)];
    findings.push(error(`${AUDIT}: ${name} (${label}) - ${details.join(', ')}`));
  }
  return findings;
}

async function checkDependency(name, version, fetchImpl) {
  const current = parseVersion(version);
  if (!current) throw unexpected('package.json', `expected a pinned version for ${name}`);
  const url = `${NPM_REGISTRY}${encodeURIComponent(name)}/latest`;
  const { data } = await getJson(fetchImpl, url);
  const latest = parseVersion(data?.version);
  if (!latest) throw unexpected(url);
  const order = compare(latest, current);
  if (latest.prerelease || order < 0 || (order === 0 && !current.prerelease)) return [];
  return [warning(`npm: ${name} ${version} is behind ${data.version}`)];
}

async function checkDependencies(dependencies, fetchImpl) {
  if (!isObject(dependencies)) throw unexpected('package.json', 'expected a dependencies object');
  const findings = await Promise.all(Object.entries(dependencies).map(([name, version]) =>
    collect(`package.json: ${name}`, () => checkDependency(name, version, fetchImpl))
  ));
  return findings.flat();
}

async function checkMcp(supported, fetchImpl, githubToken) {
  if (!Array.isArray(supported) || !supported.length || !supported.every(isRevision)) {
    throw unexpected('src/server.js', 'expected dated MODERN_PROTOCOL_VERSIONS');
  }
  const headers = { Accept: 'application/vnd.github+json' };
  if (githubToken) headers.Authorization = `Bearer ${githubToken}`;
  let latest = '';
  for (let page = 1; ; page++) {
    const url = page === 1 ? MCP_RELEASES : `${MCP_RELEASES}&page=${page}`;
    const { data, link } = await getJson(fetchImpl, url, { headers });
    if (!Array.isArray(data)) throw unexpected(url);
    for (const release of data) {
      if (typeof release?.draft !== 'boolean' || typeof release.prerelease !== 'boolean' || typeof release.tag_name !== 'string') {
        throw unexpected(url);
      }
      const { draft, prerelease, tag_name: tag } = release;
      if (!draft && !prerelease && isRevision(tag) && tag > latest) latest = tag;
    }
    if (!/<[^>]+>;\s*rel="next"/.test(link ?? '')) break;
  }
  if (!latest) throw unexpected(MCP_RELEASES, 'no published dated MCP revision');
  const newestSupported = [...supported].sort().at(-1);
  return latest > newestSupported ? [warning(`MCP: server supports ${newestSupported}, latest published revision is ${latest}`)] : [];
}

export async function checkUpstream({
  root = ROOT,
  fetch: fetchImpl = globalThis.fetch,
  auditRunner = runNpmAudit,
  githubToken = process.env.GITHUB_TOKEN,
  dockerfile,
  dependencies,
  supportedVersions,
} = {}) {
  const read = file => fs.readFileSync(path.join(root, file), 'utf8');
  const findings = await Promise.all([
    collect('Dockerfile', () => checkNode(dockerfile ?? read('Dockerfile'), fetchImpl)),
    collect(AUDIT, () => checkAudit(auditRunner, root)),
    collect('package.json', () => checkDependencies(dependencies ?? JSON.parse(read('package.json')).dependencies, fetchImpl)),
    collect('src/server.js', () => checkMcp(
      supportedVersions ?? createRequire(import.meta.url)(path.join(root, 'src', 'server.js')).MODERN_PROTOCOL_VERSIONS,
      fetchImpl, githubToken
    )),
  ]);
  return findings.flat();
}

export async function runUpstream(options, print = console.log) {
  const findings = await checkUpstream(options);
  for (const { level, message } of findings) print(`${level}: ${message.replace(/[^\x20-\x7e]/g, '?')}`);
  const errors = findings.filter(finding => finding.level === 'error').length;
  const warnings = findings.length - errors;
  print(`check-upstream: ${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'}`);
  return errors ? 1 : 0;
}

function isMain() {
  try {
    return import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = await runUpstream();
