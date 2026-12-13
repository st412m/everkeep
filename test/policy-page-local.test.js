'use strict';
// ALLOW_LOCAL in the environment no longer opens the ha-ingress policy page
// to localhost requests.
const test = require('node:test');
const assert = require('node:assert/strict');
const { tmpDir } = require('./helpers.js');

process.env.ALLOW_LOCAL = 'true';
const { createPolicyPage } = require('../src/policy-page.js');

test('ha-ingress page: a localhost request is refused even with ALLOW_LOCAL=true', async () => {
  const server = createPolicyPage({ vault: tmpDir() });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(res.status, 403);
    assert.equal(await res.text(), 'Forbidden\n');
  } finally {
    await new Promise(r => server.close(r));
    delete process.env.ALLOW_LOCAL;
  }
});
