'use strict';
// OAuth 2.1 authorization server for the HTTP endpoint: the discovery
// documents (RFC 9728 protected resource metadata, RFC 8414 authorization
// server metadata), the 401 challenge, the token endpoint (authorization
// code with PKCE S256, refresh with rotation) and dynamic client registration
// (RFC 7591). Public clients only.

const store = require('./oauth-store');
const C = require('./oauth-clients');
const B = require('./body');

const PRM = '/.well-known/oauth-protected-resource';
const ASM = '/.well-known/oauth-authorization-server';
const OIDC = '/.well-known/openid-configuration';
const TOKEN_PATH = '/oauth/token';
const REGISTER_PATH = '/oauth/register';
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const PUBLIC_ONLY = 'only public clients (token_endpoint_auth_method none) are supported';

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

function authorizationServerMetadata(info) {
  return JSON.stringify({
    issuer: info.issuer,
    authorization_endpoint: info.issuer + '/oauth/authorize',
    token_endpoint: info.issuer + TOKEN_PATH,
    registration_endpoint: info.issuer + REGISTER_PATH,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: ['vault'],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  });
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

function createOAuth({ publicUrl, privatePath = true, stateDir, token, now = Date.now, log, clientOptions = {} }) {
  const info = describe(publicUrl);
  const st = store.createStore({ stateDir, token, now, log });
  const clients = C.createClients({ store: st, now, fetchOptions: clientOptions });
  const documents = { prm: protectedResourceMetadata(info), as: authorizationServerMetadata(info) };

  function route(pathname) {
    if (info.prmPaths.has(pathname)) return 'prm';
    if (info.asPaths.has(pathname)) return 'as';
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

  // Answers an OAuth route; a rejection goes to the caller's error handler.
  async function handle(req, res, which, logAnswer) {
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

module.exports = { describe, createOAuth };
