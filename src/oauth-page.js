'use strict';
// The OAuth consent page and the error pages of /oauth/authorize: complete
// HTML documents, inline styles only, no script. Every value is escaped.

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STYLE = `
  :root { color-scheme: light dark; }
  body { font-family: -apple-system, "Segoe UI", Roboto, sans-serif; margin: 0; padding: 24px;
         background: #fafafa; color: #212121; }
  @media (prefers-color-scheme: dark) { body { background: #1e1e1e; color: #e0e0e0; } }
  main { max-width: 520px; margin: 40px auto; }
  h1 { font-size: 20px; margin: 0 0 16px; }
  p { line-height: 1.5; margin: 0 0 12px; }
  .sub, .hint { color: #888; font-size: 13px; }
  .warn { border-left: 3px solid #e65100; padding: 8px 12px; margin: 16px 0; font-size: 14px; }
  .err { color: #c62828; font-size: 14px; }
  form { margin-top: 20px; }
  label { display: block; font-size: 14px; }
  input[type=password] { display: block; width: 100%; box-sizing: border-box; margin-top: 6px; padding: 7px; font: inherit; }
  .buttons { margin-top: 16px; display: flex; gap: 10px; }
  button { font: inherit; padding: 6px 16px; cursor: pointer; }
`;

function documentOf(title, body) {
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head><body>
<main>
${body}
</main>
</body></html>
`;
}

function consentPage({ appHost, appName, verified, redirectHost, loopback, resource, requestId, error }) {
  const lines = [];
  if (verified) {
    lines.push(`<p><strong>${escapeHtml(appHost)}</strong> wants to use your Everkeep vault</p>`);
    if (appName) lines.push(`<p class="sub">It calls itself ${escapeHtml(appName)}.</p>`);
  } else {
    lines.push(`<p><strong>${escapeHtml(appName || 'An app')}</strong> wants to use your Everkeep vault</p>`);
    lines.push('<p class="sub">This app registered itself: its name is not verified.</p>');
  }
  lines.push(`<p>Vault: ${escapeHtml(resource)}</p>`);
  lines.push(`<p>After you approve, your browser goes to <strong>${escapeHtml(redirectHost)}</strong>.</p>`);
  if (loopback)
    lines.push(`<p class="warn">This app receives the answer on this computer (${escapeHtml(redirectHost)}). Approve only if you started this sign-in yourself, from a program on this computer.</p>`);
  if (error) lines.push(`<p class="err">${escapeHtml(error)}</p>`);
  lines.push(`<form method="post">
<input type="hidden" name="request_id" value="${escapeHtml(requestId)}">
<label>Everkeep token <input type="password" name="token" autocomplete="off" autofocus></label>
<p class="hint">Find the token where Everkeep runs. Home Assistant: the app's Configuration tab. Docker: the container log of the first start, or docker compose exec everkeep everkeep token. Elsewhere: everkeep token. The Bearer line or the connector path work too.</p>
<div class="buttons"><button name="action" value="approve">Approve</button> <button name="action" value="deny">Deny</button></div>
</form>`);
  return documentOf('Sign in to Everkeep', `<h1>Sign in to Everkeep</h1>\n${lines.join('\n')}`);
}

function errorPage({ title, message, hint }) {
  let body = `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`;
  if (hint) body += `<p class="hint">${escapeHtml(hint)}</p>`;
  return documentOf(title, body);
}

module.exports = { escapeHtml, consentPage, errorPage };
