'use strict';
// OAuth 2.1 authorization server for the HTTP endpoint: the discovery
// documents (RFC 9728 protected resource metadata, RFC 8414 authorization
// server metadata), the 401 challenge, the consent page (the owner signs in
// with the everkeep token), the token endpoint (authorization code with PKCE
// S256, refresh with rotation) and dynamic client registration (RFC 7591).
// Public clients only.

const crypto = require('crypto');
const store = require('./oauth-store');
const C = require('./oauth-clients');
const B = require('./body');
const P = require('./oauth-page');
const { sameSecret } = require('./http');

const PRM = '/.well-known/oauth-protected-resource';
const ASM = '/.well-known/oauth-authorization-server';
const OIDC = '/.well-known/openid-configuration';
const AUTHORIZE_PATH = '/oauth/authorize';
const TOKEN_PATH = '/oauth/token';
const REGISTER_PATH = '/oauth/register';
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const PUBLIC_ONLY = 'only public clients (token_endpoint_auth_method none) are supported';

const AUTH_REQUEST_TTL_MS = 10 * 60_000;
const AUTH_REQUESTS_MAX = 1000;
const WRONG_TOKEN_PER_REQUEST = 5;
const WRONG_TOKEN_WINDOW_MS = 10 * 60_000;
const WRONG_TOKEN_MAX = 20;
const CIMD_HINT = "If this server cannot reach the app's host (for example claude.ai from a region where it is unavailable), set oauth.cimd to false (env EVERKEEP_OAUTH_CIMD=false) and restart: apps then register themselves.";
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

// Names and paths derived from oauth.public_url.
function describe(publicUrl) {
  const u = new URL(publicUrl);
  const prefix = u.pathname.slice(0, -'/mcp'.length);
  const origin = u.origin;
  const issuer = origin + prefix;
  return {
    resource: publicUrl,
    origin,
    prefix,
    issuer,
    metadataUrl: issuer + PRM,
    prmPaths: new Set([PRM, PRM + '/mcp', PRM + u.pathname]),
    asPaths: new Set([ASM + prefix, OIDC + prefix, OIDC]),
  };
}

function protectedResourceMetadata(info) {
  return JSON.stringify({
    resource: info.resource,
    authorization_servers: [info.issuer],
    scopes_supported: ['vault'],
    bearer_methods_supported: ['header'],
    resource_name: 'Everkeep',
  });
}

function authorizationServerMetadata(info, cimd = true) {
  const doc = {
    issuer: info.issuer,
    authorization_endpoint: info.issuer + AUTHORIZE_PATH,
    token_endpoint: info.issuer + TOKEN_PATH,
    registration_endpoint: info.issuer + REGISTER_PATH,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['vault'],
    authorization_response_iss_parameter_supported: true,
  };
  if (cimd) doc.client_id_metadata_document_supported = true;
  return JSON.stringify(doc);
}

// Page headers; Referrer-Policy same-origin keeps the Origin header of the form POST.
const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
};

// The page CSP; formOrigin is the redirect URI's origin on the consent page.
function pagePolicy(formOrigin) {
  return `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${formOrigin ? ' ' + formOrigin : ''}; frame-ancestors 'none'; base-uri 'none'`;
}

// The first name that appears more than once, or null.
function duplicateName(params) {
  const seen = new Set();
  for (const name of params.keys()) {
    if (seen.has(name)) return name;
    seen.add(name);
  }
  return null;
}

// The token as pasted: the bare value, the Bearer line, the Authorization line or the connector path.
function normalizeToken(value) {
  let s = String(value).trim();
  s = s.replace(/^authorization:\s*/i, '');
  s = s.replace(/^bearer\s+/i, '');
  const m = /\/private_([^/]*)\/(?:mcp|policies)/.exec(s);
  return m ? m[1] : s;
}

const TOKEN_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Pragma': 'no-cache',
  'Access-Control-Allow-Origin': '*',
};

const REGISTER_HEADERS = {
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'Access-Control-Allow-Origin': '*',
};

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function createOAuth({ publicUrl, privatePath = true, stateDir, token, now = Date.now, log, clientOptions = {}, cimd = true }) {
  const info = describe(publicUrl);
  const st = store.createStore({ stateDir, token, now, log });
  const clients = C.createClients({ store: st, now, fetchOptions: clientOptions, cimd });
  const documents = { prm: protectedResourceMetadata(info), as: authorizationServerMetadata(info, cimd) };
  // requestId -> pending authorization request, oldest first.
  const pendingRequests = new Map();
  // Times of wrong tokens typed on the consent page.
  const wrongTimes = [];

  function route(pathname) {
    if (info.prmPaths.has(pathname)) return 'prm';
    if (info.asPaths.has(pathname)) return 'as';
    if (pathname === AUTHORIZE_PATH) return 'authorize';
    if (pathname === TOKEN_PATH) return 'token';
    if (pathname === REGISTER_PATH) return 'register';
    return null;
  }

  function challenge(kind) {
    const error = kind === 'invalid' ? 'error="invalid_token", ' : '';
    return `Bearer ${error}resource_metadata="${info.metadataUrl}", scope="vault"`;
  }

  function serveDocument(req, res, name, logAnswer) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'GET, OPTIONS' });
      res.end();
      return;
    }
    if (req.method !== 'GET') {
      logAnswer(req, 405, 'method not allowed');
      res.writeHead(405, { 'Allow': 'GET, OPTIONS' });
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=300',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(documents[name]);
  }

  async function serveToken(req, res, logAnswer) {
    const send = (status, body, extra = {}) => {
      res.writeHead(status, { ...TOKEN_HEADERS, ...extra });
      res.end(JSON.stringify(body));
    };
    const refuse = (status, error, description, extra) => {
      logAnswer(req, status, `oauth token: ${error}`);
      send(status, { error, error_description: description }, extra);
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...TOKEN_HEADERS, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
      res.end();
      return;
    }
    if (req.method !== 'POST') return refuse(405, 'invalid_request', 'use POST', { 'Allow': 'POST, OPTIONS' });
    if (req.headers.authorization !== undefined)
      return refuse(401, 'invalid_client', PUBLIC_ONLY, { 'WWW-Authenticate': 'Basic realm="everkeep"' });
    const media = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (media !== 'application/x-www-form-urlencoded')
      return refuse(400, 'invalid_request', 'the body must be application/x-www-form-urlencoded');

    const r = await B.readBody(req, { limit: 64 * 1024 });
    if (r.aborted) return;
    if (!r.ok) {
      B.sendTooLarge(req, res, 413, TOKEN_HEADERS, JSON.stringify({ error: 'invalid_request', error_description: 'request body too large' }), r.destroy);
      logAnswer(req, 413, 'oauth token: invalid_request');
      return;
    }

    const params = new URLSearchParams(r.body.toString('utf8'));
    const seen = new Set();
    for (const name of params.keys()) {
      if (seen.has(name)) return refuse(400, 'invalid_request', `parameter ${name} appears more than once`);
      seen.add(name);
    }
    // A parameter sent without a value counts as absent.
    const param = name => (params.get(name) || null);
    if (param('client_secret') !== null) return refuse(400, 'invalid_client', PUBLIC_ONLY);
    const clientId = param('client_id');
    if (clientId === null) return refuse(400, 'invalid_request', 'client_id is required');
    const resource = param('resource');
    if (resource !== null && resource !== info.resource) return refuse(400, 'invalid_target', 'the resource does not match');
    const scope = param('scope');
    if (scope !== null && scope !== 'vault') return refuse(400, 'invalid_scope', 'the only scope is vault');

    const grantType = param('grant_type');
    if (grantType === null) return refuse(400, 'invalid_request', 'grant_type is required');
    let result;
    if (grantType === 'authorization_code') {
      for (const name of ['code', 'redirect_uri', 'code_verifier'])
        if (param(name) === null) return refuse(400, 'invalid_request', `${name} is required`);
      if (!VERIFIER.test(param('code_verifier')))
        return refuse(400, 'invalid_request', 'code_verifier must be 43-128 characters of A-Z a-z 0-9 . _ ~ -');
      result = st.redeemCode({ code: param('code'), clientId, redirectUri: param('redirect_uri'), codeVerifier: param('code_verifier'), resource: info.resource });
    } else if (grantType === 'refresh_token') {
      if (param('refresh_token') === null) return refuse(400, 'invalid_request', 'refresh_token is required');
      result = st.refresh({ refreshToken: param('refresh_token'), clientId, resource: info.resource });
    } else {
      return refuse(400, 'unsupported_grant_type', 'grant_type must be authorization_code or refresh_token');
    }

    if (!result.ok) return refuse(400, result.error, result.description);
    send(200, { access_token: result.access_token, token_type: 'Bearer', expires_in: result.expires_in, refresh_token: result.refresh_token, scope: result.scope });
  }

  async function serveRegister(req, res, logAnswer) {
    const send = (status, body, extra = {}) => {
      res.writeHead(status, { ...REGISTER_HEADERS, ...extra });
      res.end(JSON.stringify(body));
    };
    const refuse = (status, error, description, extra) => {
      logAnswer(req, status, `oauth register: ${error}`);
      send(status, { error, error_description: description }, extra);
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...REGISTER_HEADERS, 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' });
      res.end();
      return;
    }
    if (req.method !== 'POST') return refuse(405, 'invalid_request', 'use POST', { 'Allow': 'POST, OPTIONS' });
    const media = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (media !== 'application/json') return refuse(400, 'invalid_client_metadata', 'the body must be application/json');

    const r = await B.readBody(req, { limit: 16 * 1024 });
    if (r.aborted) return;
    if (!r.ok) {
      B.sendTooLarge(req, res, 413, REGISTER_HEADERS, JSON.stringify({ error: 'invalid_client_metadata', error_description: 'request body too large' }), r.destroy);
      logAnswer(req, 413, 'oauth register: invalid_client_metadata');
      return;
    }

    let body = null;
    try { body = JSON.parse(r.body.toString('utf8')); } catch {}
    if (!isPlainObject(body)) return refuse(400, 'invalid_client_metadata', 'the body must be a JSON object');

    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > C.MAX_REDIRECT_URIS || !uris.every(u => typeof u === 'string'))
      return refuse(400, 'invalid_redirect_uri', 'redirect_uris must be 1-20 strings');
    for (const u of uris) {
      const problem = C.redirectUriProblem(u);
      if (problem !== null) return refuse(400, 'invalid_redirect_uri', problem);
    }
    if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== 'none')
      return refuse(400, 'invalid_client_metadata', 'only token_endpoint_auth_method none is supported');
    if (body.grant_types !== undefined && !(Array.isArray(body.grant_types) && body.grant_types.includes('authorization_code')))
      return refuse(400, 'invalid_client_metadata', 'grant_types must include authorization_code');
    if (body.response_types !== undefined && !(Array.isArray(body.response_types) && body.response_types.includes('code')))
      return refuse(400, 'invalid_client_metadata', 'response_types must include code');

    const name = C.cleanName(body.client_name);
    const reg = st.registerClient({ clientName: name, redirectUris: uris });
    if (!reg.ok) return refuse(reg.status, reg.error, reg.description);
    const out = { client_id: reg.client_id, client_id_issued_at: Math.floor(reg.created / 1000) };
    if (name !== null) out.client_name = name;
    out.redirect_uris = uris;
    out.grant_types = ['authorization_code', 'refresh_token'];
    out.response_types = ['code'];
    out.token_endpoint_auth_method = 'none';
    send(201, out);
  }

  function sendPage(res, status, html, formOrigin = null, extra = {}) {
    res.writeHead(status, { ...PAGE_HEADERS, 'Content-Security-Policy': pagePolicy(formOrigin), ...extra });
    res.end(html);
  }

  // 302 to the client's redirect URI with the given parameters added.
  function redirect(res, uri, params) {
    const u = new URL(uri);
    for (const [name, value] of Object.entries(params)) if (value !== null && value !== undefined) u.searchParams.set(name, value);
    res.writeHead(302, { 'Location': u.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
    res.end();
  }

  function consentHtml(requestId, request, error) {
    const u = new URL(request.redirectUri);
    return P.consentPage({
      appHost: request.client.host, appName: request.client.client_name, verified: request.client.kind === 'cimd',
      redirectHost: u.host, loopback: LOOPBACK.has(u.hostname), resource: info.resource, requestId, error,
    });
  }

  async function serveAuthorize(req, res, logAnswer) {
    const fail = (status, title, message, reason, hint, extra) => {
      logAnswer(req, status, `oauth authorize: ${reason}`);
      sendPage(res, status, P.errorPage({ title, message, hint }), null, extra);
    };
    if (req.method === 'GET') return authorizeGet(req, res, logAnswer, fail);
    if (req.method === 'POST') return authorizePost(req, res, logAnswer, fail);
    return fail(405, 'Method not allowed', 'use GET or POST', 'method not allowed', undefined, { 'Allow': 'GET, POST' });
  }

  async function authorizeGet(req, res, logAnswer, fail) {
    const params = new URL(req.url, 'http://localhost').searchParams;
    const dup = duplicateName(params);
    if (dup !== null) return fail(400, 'Invalid request', `parameter ${dup} appears more than once`, 'duplicate parameter');
    // A parameter sent without a value counts as absent.
    const param = name => (params.get(name) || null);

    const clientId = param('client_id');
    if (clientId === null) return fail(400, 'Invalid request', 'client_id is required', 'no client_id');
    const resolved = await clients.resolveClient(clientId);
    if (!resolved.ok) {
      const hint = resolved.description.startsWith('client metadata document:') ? CIMD_HINT : undefined;
      return fail(resolved.error === 'temporarily_unavailable' ? 503 : 400, 'Unknown app', resolved.description, resolved.error, hint);
    }
    const client = resolved.client;
    const redirectUri = param('redirect_uri');
    if (redirectUri === null) return fail(400, 'Invalid request', 'redirect_uri is required', 'no redirect_uri');
    if (!C.redirectAllowed(client.redirect_uris, redirectUri))
      return fail(400, 'Invalid request', 'this redirect_uri is not registered for the app', 'redirect_uri not registered');

    const state = param('state');
    const back = (error, description) => redirect(res, redirectUri, { error, error_description: description, state, iss: info.issuer });
    if (param('response_type') !== 'code') return back('unsupported_response_type', 'response_type must be code');
    const codeChallenge = param('code_challenge');
    if (codeChallenge === null || !CHALLENGE.test(codeChallenge)) return back('invalid_request', 'code_challenge (S256) is required');
    if (param('code_challenge_method') !== 'S256') return back('invalid_request', 'code_challenge_method must be S256');
    const scope = param('scope');
    if (scope !== null && scope.split(' ').some(s => s !== '' && s !== 'vault' && s !== 'offline_access'))
      return back('invalid_scope', 'the only scope is vault');
    const resource = param('resource');
    if (resource !== null && resource !== info.resource) return back('invalid_target', 'the resource does not match');

    const t = now();
    for (const [id, p] of pendingRequests) if (p.expires <= t) pendingRequests.delete(id);
    while (pendingRequests.size >= AUTH_REQUESTS_MAX) pendingRequests.delete(pendingRequests.keys().next().value);
    const requestId = crypto.randomBytes(32).toString('base64url');
    const request = { client, redirectUri, codeChallenge, state, expires: t + AUTH_REQUEST_TTL_MS, wrong: 0 };
    pendingRequests.set(requestId, request);
    sendPage(res, 200, consentHtml(requestId, request, null), new URL(redirectUri).origin);
  }

  async function authorizePost(req, res, logAnswer, fail) {
    if (req.headers.origin !== info.origin) return fail(403, 'Forbidden', 'the form was not sent from this page', 'origin');
    const media = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (media !== 'application/x-www-form-urlencoded')
      return fail(400, 'Invalid request', 'the form must be application/x-www-form-urlencoded', 'not a form');

    const r = await B.readBody(req, { limit: 16 * 1024 });
    if (r.aborted) return;
    if (!r.ok) {
      const html = P.errorPage({ title: 'Invalid request', message: 'the form is too large' });
      B.sendTooLarge(req, res, 413, { ...PAGE_HEADERS, 'Content-Security-Policy': pagePolicy(null) }, html, r.destroy);
      logAnswer(req, 413, 'oauth authorize: form too large');
      return;
    }
    const params = new URLSearchParams(r.body.toString('utf8'));
    const dup = duplicateName(params);
    if (dup !== null) return fail(400, 'Invalid request', `parameter ${dup} appears more than once`, 'duplicate parameter');

    const requestId = params.get('request_id') || '';
    const request = pendingRequests.get(requestId);
    if (!request || request.expires <= now()) {
      if (request) pendingRequests.delete(requestId);
      return fail(400, 'This sign-in has expired', 'Start it again from the app.', 'expired request');
    }
    const formOrigin = new URL(request.redirectUri).origin;
    const action = params.get('action');

    if (action === 'deny') {
      pendingRequests.delete(requestId);
      return redirect(res, request.redirectUri, { error: 'access_denied', error_description: 'the owner denied access', state: request.state, iss: info.issuer });
    }
    if (action !== 'approve') return fail(400, 'Invalid request', 'unknown action', 'unknown action');

    const t = now();
    while (wrongTimes.length > 0 && wrongTimes[0] <= t - WRONG_TOKEN_WINDOW_MS) wrongTimes.shift();
    if (wrongTimes.length >= WRONG_TOKEN_MAX) {
      logAnswer(req, 429, 'oauth authorize: too many wrong tokens');
      return sendPage(res, 429, consentHtml(requestId, request, 'Too many wrong tokens. Wait a few minutes and try again.'), formOrigin);
    }
    if (!sameSecret(normalizeToken(params.get('token') || ''), token)) {
      wrongTimes.push(t);
      request.wrong++;
      if (request.wrong >= WRONG_TOKEN_PER_REQUEST) {
        pendingRequests.delete(requestId);
        return fail(400, 'Too many wrong tokens', 'Start the sign-in again from the app.', 'wrong token');
      }
      logAnswer(req, 401, 'oauth authorize: wrong token');
      return sendPage(res, 401, consentHtml(requestId, request, "That is not this server's token."), formOrigin);
    }

    pendingRequests.delete(requestId);
    const code = st.issueCode({
      clientId: request.client.client_id, clientName: request.client.client_name, redirectUri: request.redirectUri,
      codeChallenge: request.codeChallenge, scope: 'vault', resource: info.resource,
    });
    redirect(res, request.redirectUri, { code, state: request.state, iss: info.issuer });
  }

  // Answers an OAuth route; a rejection goes to the caller's error handler.
  async function handle(req, res, which, logAnswer) {
    if (which === 'authorize') return serveAuthorize(req, res, logAnswer);
    if (which === 'token') return serveToken(req, res, logAnswer);
    if (which === 'register') return serveRegister(req, res, logAnswer);
    return serveDocument(req, res, which, logAnswer);
  }

  return {
    info,
    privatePath,
    store: st,
    clients,
    issueCode: args => st.issueCode({ ...args, resource: args.resource === undefined ? info.resource : args.resource }),
    checkAccess: t => st.checkAccess(t, info.resource),
    route,
    challenge,
    handle,
  };
}

module.exports = {
  AUTH_REQUEST_TTL_MS, AUTH_REQUESTS_MAX, WRONG_TOKEN_PER_REQUEST, WRONG_TOKEN_WINDOW_MS, WRONG_TOKEN_MAX,
  describe, createOAuth,
};
