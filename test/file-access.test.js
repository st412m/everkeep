'use strict';
// Owner-only access for the HTTP token and the state_dir folder (src/file-access.js):
// the icacls call on Windows (the user and SYSTEM named by SID), the order of writing,
// the state check-config shows. The calls are checked with a fake runner everywhere; the
// real access list only on Windows, the real mode only on POSIX.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { tmpDir } = require('./helpers.js');
const { fileAccess, fileAccessLine, icaclsCommand, icaclsCommandLine, parseDacl, protectStateDir, restrictDirToOwner, restrictToOwner, SYSTEM_SID, writeSecretFile } = require('../src/file-access.js');

const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const ENV = { SystemRoot: 'C:\\Windows' };
const WHOAMI = `"homedesk\\someone","${SID}"\r\n`;

// A fake runner: whoami answers the SID; icacls /save writes `sddl` as icacls does
// (UTF-16LE with a BOM), the next of a list on each call (the last one repeats); any
// other icacls call answers `status`.
function fakeRun({ sddl = `D:PAI(A;;FA;;;SY)(A;;FA;;;${SID})`, status = 0, whoami = WHOAMI } = {}) {
  const calls = [];
  const lists = [sddl].flat();
  const run = (file, args) => {
    calls.push({ file, args });
    if (file.endsWith('whoami.exe')) return { status: 0, stdout: whoami, stderr: '' };
    if (args[1] === '/save') {
      const list = lists.length > 1 ? lists.shift() : lists[0];
      fs.writeFileSync(args[2], Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`${path.basename(args[0])}\r\n${list}\r\n`, 'utf16le')]));
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status, stdout: status ? '' : 'processed file', stderr: status ? 'C:\\x: \u041e\u0442\u043a\u0430\u0437\u0430\u043d\u043e \u0432 \u0434\u043e\u0441\u0442\u0443\u043f\u0435.' : '' };
  };
  return { run, calls };
}

test('icacls call: inheritance off, full control for the user and SYSTEM, both by SID (localized names do not matter)', () => {
  assert.equal(SYSTEM_SID, 'S-1-5-18');
  assert.deepEqual(icaclsCommand('C:\\Users\\me\\AppData\\Local\\cheap-eyes\\openrouter-key', SID, ENV), {
    file: 'C:\\Windows\\System32\\icacls.exe',
    args: ['C:\\Users\\me\\AppData\\Local\\cheap-eyes\\openrouter-key', '/inheritance:r', '/grant:r', `*${SID}:F`, '*S-1-5-18:F'],
  });
  assert.equal(icaclsCommandLine('C:\\a b\\key', SID), `icacls "C:\\a b\\key" /inheritance:r /grant:r "*${SID}:F" "*S-1-5-18:F"`);
  assert.equal(icaclsCommandLine('C:\\k', SID, ['BA', 'S-1-5-21-9-9-9-1003']), `icacls "C:\\k" /inheritance:r /remove:g "*BA" "*S-1-5-21-9-9-9-1003" /grant:r "*${SID}:F" "*S-1-5-18:F"`);
  const { run, calls } = fakeRun();
  assert.deepEqual(restrictToOwner('C:\\s\\key', { platform: 'win32', env: ENV, run }), { ok: true });
  // Then the list is read back.
  assert.deepEqual(calls.slice(0, 2), [
    { file: 'C:\\Windows\\System32\\whoami.exe', args: ['/user', '/fo', 'csv', '/nh'] },
    { file: 'C:\\Windows\\System32\\icacls.exe', args: ['C:\\s\\key', '/inheritance:r', '/grant:r', `*${SID}:F`, '*S-1-5-18:F'] },
  ]);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2].args.slice(0, 2), ['C:\\s\\key', '/save']);
});

// GitHub's Windows runner, 0.4.0 CI: the user is the built-in Administrator (RID 500),
// which SDDL prints as LA, and the new file came with its own entries for
// Administrators and SYSTEM, which /inheritance:r does not take away.
const ADMIN_SID = 'S-1-5-21-305700462-3032579219-2959144209-500';
const ADMIN_WHOAMI = `"runner\\runneradmin","${ADMIN_SID}"\r\n`;
const RUNNER_SDDL = 'D:PAI(A;;FA;;;BA)(A;;FA;;;SY)(A;;FA;;;LA)';

test('restrictToOwner: entries the file had of its own are removed after the icacls call; the user may be printed as LA (RID 500)', () => {
  const { run, calls } = fakeRun({ sddl: [RUNNER_SDDL, 'D:PAI(A;;FA;;;SY)(A;;FA;;;LA)'], whoami: ADMIN_WHOAMI });
  assert.deepEqual(restrictToOwner('C:\\s\\key', { platform: 'win32', env: ENV, run }), { ok: true });
  const icacls = calls.filter((c) => c.file.endsWith('icacls.exe')).map((c) => (c.args[1] === '/save' ? 'save' : c.args));
  assert.deepEqual(icacls, [['C:\\s\\key', '/inheritance:r', '/grant:r', `*${ADMIN_SID}:F`, '*S-1-5-18:F'], 'save', ['C:\\s\\key', '/remove:g', '*BA'], 'save']);
  // Still there after the removal, or the read-back failing: not ok, and why.
  const stuck = restrictToOwner('C:\\s\\key', { platform: 'win32', env: ENV, run: fakeRun({ sddl: RUNNER_SDDL, whoami: ADMIN_WHOAMI }).run });
  assert.deepEqual(stuck, { ok: false, error: 'NOT protected: also open to Administrators (BA)' });
  const removeFails = fakeRun({ sddl: RUNNER_SDDL, whoami: ADMIN_WHOAMI });
  const rf = restrictToOwner('C:\\s\\key', { platform: 'win32', env: ENV, run: (f, a) => (a[1] === '/remove:g' ? { status: 5, stdout: '', stderr: 'denied' } : removeFails.run(f, a)) });
  assert.deepEqual(rf, { ok: false, error: 'icacls /remove:g failed (exit code 5: denied)' });
  const noRead = restrictToOwner('C:\\s\\key', { platform: 'win32', env: ENV, run: (f, a) => (a[1] === '/save' ? { status: 2, stdout: '', stderr: 'gone' } : fakeRun().run(f, a)) });
  assert.deepEqual(noRead, { ok: false, error: 'its access list could not be read back (icacls failed (exit code 2: gone))' });
});

test('fileAccess on the runner: LA is the user (RID 500); an own entry of Administrators is reported, and the fix removes it', () => {
  const opts = (sddl) => ({ platform: 'win32', env: ENV, run: fakeRun({ sddl, whoami: ADMIN_WHOAMI }).run });
  assert.deepEqual(fileAccess('C:\\s\\key', opts('D:PAI(A;;FA;;;SY)(A;;FA;;;LA)')), { ok: true, text: 'this user and SYSTEM only (inheritance off)', fix: null });
  assert.equal(
    fileAccessLine('C:\\s\\key', opts(RUNNER_SDDL)),
    `NOT protected: also open to Administrators (BA); to fix: icacls "C:\\s\\key" /inheritance:r /remove:g "*BA" /grant:r "*${ADMIN_SID}:F" "*S-1-5-18:F"`,
  );
  // For any other user LA is the built-in Administrator: another account.
  const other = fileAccess('C:\\s\\key', { platform: 'win32', env: ENV, run: fakeRun({ sddl: `D:PAI(A;;FA;;;SY)(A;;FA;;;${SID})(A;;FR;;;LA)` }).run });
  assert.equal(other.text, 'NOT protected: also open to LA');
});

test('icacls or whoami failing: not ok, with an ASCII reason; nothing is run off Windows', () => {
  const failed = restrictToOwner('C:\\s\\key', { platform: 'win32', env: ENV, run: fakeRun({ status: 5 }).run });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /^icacls failed \(exit code 5: C:\\x: \?+ \? \?+\.\)$/);
  assert.match(failed.error, /^[\x20-\x7e]+$/);
  const noSid = restrictToOwner('C:\\s\\key', { platform: 'win32', env: ENV, run: fakeRun({ whoami: 'ERROR' }).run });
  assert.deepEqual(noSid, { ok: false, error: "the current user's SID is unknown (whoami /user gave none)" });
  const d = tmpDir();
  const f = path.join(d, 'k');
  fs.writeFileSync(f, 'x', { mode: 0o644 });
  const posix = restrictToOwner(f, { platform: 'linux', run: () => assert.fail('no tool off Windows') });
  assert.equal(posix.ok, true);
});

test('writeSecretFile: the empty file is restricted before the secret goes in; a failed restriction keeps the file', () => {
  const d = tmpDir();
  const file = path.join(d, 'state', 'token');
  const seen = [];
  const r = writeSecretFile(file, 'FAKE-secret\n', {
    restrict: (tmp) => {
      seen.push({ name: path.basename(tmp), size: fs.statSync(tmp).size });
      return { ok: false, error: 'icacls failed (exit code 5)' };
    },
  });
  assert.equal(seen.length, 1);
  assert.match(seen[0].name, /^\.token\.tmp-/);
  assert.equal(seen[0].size, 0, 'restricted while still empty');
  assert.deepEqual(r, { file, access: { ok: false, error: 'icacls failed (exit code 5)' } });
  assert.equal(fs.readFileSync(file, 'utf8'), 'FAKE-secret\n');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['token'], 'no temporary file left');
});

test('parseDacl: protected flag, entries, inherited flags', () => {
  assert.deepEqual(parseDacl(`D:PAI(A;;FA;;;SY)(A;;FA;;;${SID})`), {
    protected: true,
    aces: [
      { type: 'A', flags: '', sid: 'SY' },
      { type: 'A', flags: '', sid: SID },
    ],
  });
  assert.equal(parseDacl('D:AI(A;ID;0x1301bf;;;S-1-5-21-9-9-9-1003)(A;ID;FA;;;SY)').protected, false);
  assert.equal(parseDacl('O:BA'), null);
});

test('fileAccess on Windows: protected, inherited, or open to another account; the fix names the icacls call', () => {
  const ok = fileAccess('C:\\s\\key', { platform: 'win32', env: ENV, run: fakeRun().run });
  assert.deepEqual(ok, { ok: true, text: 'this user and SYSTEM only (inheritance off)', fix: null });
  const inherited = fileAccess('C:\\s\\key', { platform: 'win32', env: ENV, run: fakeRun({ sddl: `D:AI(A;ID;0x1200a9;;;S-1-5-21-9-9-9-1003)(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;FA;;;${SID})` }).run });
  assert.equal(inherited.ok, false);
  assert.equal(inherited.text, "NOT protected: it inherits its folder's access list; also open to S-1-5-21-9-9-9-1003, Administrators (BA)");
  assert.equal(inherited.fix, `icacls "C:\\s\\key" /inheritance:r /grant:r "*${SID}:F" "*S-1-5-18:F"`);
  const other = fileAccessLine('C:\\s\\key', { platform: 'win32', env: ENV, run: fakeRun({ sddl: `D:PAI(A;;FA;;;SY)(A;;FA;;;${SID})(A;;FR;;;WD)` }).run });
  assert.equal(other, `NOT protected: also open to Everyone (WD); to fix: icacls "C:\\s\\key" /inheritance:r /remove:g "*WD" /grant:r "*${SID}:F" "*S-1-5-18:F"`);
});

test('real access list (Windows): a file with an entry of its own for another account is left to the user and SYSTEM by restrictToOwner', { skip: process.platform !== 'win32' && 'access lists are Windows only' }, () => {
  const d = tmpDir();
  const f = path.join(d, 'token');
  fs.writeFileSync(f, '');
  // An explicit entry, as the file of an elevated administrator gets one for Administrators.
  const g = spawnSync(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe'), [f, '/grant', '*S-1-5-32-545:R'], { encoding: 'utf8', windowsHide: true });
  assert.equal(g.status, 0, g.stderr);
  const before = fileAccess(f);
  assert.equal(before.ok, false);
  // BU among the accounts removed; the runner's new files also have one for BA.
  assert.match(before.fix, /^icacls ".*token" \/inheritance:r \/remove:g(?: "\*[^"]+")* "\*BU"(?: "\*[^"]+")* \/grant:r "\*S-1-5-21-[\d-]+:F" "\*S-1-5-18:F"$/);
  assert.deepEqual(restrictToOwner(f), { ok: true });
  assert.deepEqual(fileAccess(f), { ok: true, text: 'this user and SYSTEM only (inheritance off)', fix: null });
});

test('folders: the grants are inherited by what is created inside ((OI)(CI)), for the user and SYSTEM by SID', () => {
  assert.deepEqual(icaclsCommand('C:\\s\\state', SID, ENV, { dir: true }).args, ['C:\\s\\state', '/inheritance:r', '/grant:r', `*${SID}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F']);
  assert.equal(icaclsCommandLine('C:\\s\\state', SID, ['BA'], { dir: true }), `icacls "C:\\s\\state" /inheritance:r /remove:g "*BA" /grant:r "*${SID}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F"`);
  const { run, calls } = fakeRun({ sddl: `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;${SID})` });
  assert.deepEqual(restrictDirToOwner('C:\\s\\state', { platform: 'win32', env: ENV, run }), { ok: true });
  assert.deepEqual(calls[1].args, ['C:\\s\\state', '/inheritance:r', '/grant:r', `*${SID}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F']);
  const open = fileAccess('C:\\s\\state', { platform: 'win32', env: ENV, dir: true, run: fakeRun({ sddl: `D:AI(A;OICIID;0x1200a9;;;S-1-5-21-9-9-9-1003)(A;OICIID;FA;;;SY)(A;OICIID;FA;;;${SID})` }).run });
  assert.equal(open.ok, false);
  assert.equal(open.fix, `icacls "C:\\s\\state" /inheritance:r /grant:r "*${SID}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F"`);
});

test('protectStateDir: the default folder and the token are fixed when open; a folder the user named is left alone; nothing off Windows', () => {
  const d = tmpDir();
  const token = path.join(d, 'token');
  fs.writeFileSync(token, 'FAKE-token\n');
  const OPEN = `D:AI(A;ID;0x1200a9;;;S-1-5-21-9-9-9-1003)(A;ID;FA;;;SY)(A;ID;FA;;;${SID})`;
  const OK_DIR = `D:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;${SID})`;
  const OK_FILE = `D:PAI(A;;FA;;;SY)(A;;FA;;;${SID})`;
  // Default folder: checked, restricted, read back; then the token: checked, restricted, read back.
  const a = fakeRun({ sddl: [OPEN, OK_DIR, OPEN, OK_FILE] });
  assert.deepEqual(protectStateDir({ dir: 'C:\\s\\state', isDefault: true, tokenFile: token, platform: 'win32', env: ENV, run: a.run }), []);
  const grants = a.calls.filter(c => c.file.endsWith('icacls.exe') && c.args[1] === '/inheritance:r').map(c => c.args);
  assert.deepEqual(grants, [
    ['C:\\s\\state', '/inheritance:r', '/grant:r', `*${SID}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'],
    [token, '/inheritance:r', '/grant:r', `*${SID}:F`, '*S-1-5-18:F'],
  ]);
  // A folder the user named: only the token.
  const b = fakeRun({ sddl: [OPEN, OK_FILE] });
  assert.deepEqual(protectStateDir({ dir: 'C:\\s\\mine', isDefault: false, tokenFile: token, platform: 'win32', env: ENV, run: b.run }), []);
  assert.ok(!b.calls.some(c => c.args[0] === 'C:\\s\\mine'));
  // Already fine: checked, nothing changed.
  const c = fakeRun({ sddl: OK_DIR });
  assert.deepEqual(protectStateDir({ dir: 'C:\\s\\state', isDefault: true, platform: 'win32', env: ENV, run: c.run }), []);
  assert.ok(!c.calls.some(x => x.args[1] === '/inheritance:r'));
  // A failure is a warning, not an error.
  const w = protectStateDir({ dir: 'C:\\s\\state', isDefault: true, platform: 'win32', env: ENV, run: fakeRun({ sddl: OPEN, status: 5 }).run });
  assert.equal(w.length, 1);
  assert.match(w[0], /^C:\\s\\state: its access could not be limited to this user: icacls failed \(exit code 5/);
  // Off Windows: nothing runs.
  assert.deepEqual(protectStateDir({ dir: d, isDefault: true, tokenFile: token, platform: 'linux', run: () => assert.fail('no tool off Windows') }), []);
});

test('real access list (Windows): a restricted folder passes only the user and SYSTEM to a new file', { skip: process.platform !== 'win32' && 'access lists are Windows only' }, () => {
  const d = tmpDir();
  const state = path.join(d, 'state');
  fs.mkdirSync(state);
  assert.deepEqual(restrictDirToOwner(state), { ok: true });
  assert.deepEqual(fileAccess(state, { dir: true }), { ok: true, text: 'this user and SYSTEM only (inheritance off)', fix: null });
  const f = path.join(state, 'cache-entry');
  fs.writeFileSync(f, 'x');
  // The new file inherits, and what it inherits is only the user and SYSTEM.
  assert.doesNotMatch(fileAccess(f).text, /also open to/);
});

test('real mode (POSIX): a folder with mode 700 is this user only; 755 is reported with chmod 700', { skip: process.platform === 'win32' && 'file modes do not apply on Windows' }, () => {
  const d = tmpDir();
  const state = path.join(d, 'state');
  fs.mkdirSync(state, { mode: 0o700 });
  fs.chmodSync(state, 0o700);
  assert.deepEqual(fileAccess(state, { dir: true }), { ok: true, text: 'this user only (mode 700)', fix: null });
  fs.chmodSync(state, 0o755);
  assert.deepEqual(fileAccess(state, { dir: true }), { ok: false, text: 'NOT protected: mode 755 lets other users read it', fix: `chmod 700 '${state}'` });
});
