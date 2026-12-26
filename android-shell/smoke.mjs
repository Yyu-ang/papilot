// Run only on a fresh test emulator with the debug APK installed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { setTimeout as wait } from 'node:timers/promises';

const serial = process.env.ANDROID_SERIAL;
assert.match(serial || '', /^emulator-\d+$/);
const adb = (...args) => execFileSync('adb', ['-s', serial, ...args], { encoding: 'utf8', timeout: 15000 }).trim();
const app = 'ai.papilot.app';
let issued = false, restoredCookie = false;
const server = createServer((req, res) => {
  if (req.url === '/pair' && req.method === 'POST' && !issued) {
    issued = true;
    res.setHeader('Set-Cookie', 'smoke_session=1; Path=/; HttpOnly; SameSite=Lax; Max-Age=300');
  }
  if (req.url === '/session') {
    restoredCookie = (req.headers.cookie || '').split('; ').includes('smoke_session=1');
  }
  res.setHeader('Content-Type', 'text/html');
  res.end('<title>Test workspace</title><p>Online</p>');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const tunnel = adb('reverse', 'tcp:0', 'tcp:' + server.address().port);
assert.match(tunnel, /^\d+$/);
const origin = 'http://127.0.0.1:' + tunnel;
let socket, port;
async function until(check) {
  for (let i = 0; i < 80; i++) {
    if (await check()) return;
    await wait(250);
  }
  throw Error('Timed out waiting for ' + check);
}
async function evaluate(expression) {
  const message = new Promise(resolve => {
    socket.onmessage = ({ data }) => {
      const response = JSON.parse(data);
      if (response.id === 1) resolve(response.result);
    };
  });
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
  const { result, exceptionDetails } = await message;
  assert.ok(!exceptionDetails, result.description);
  return result.value;
}
function disconnect() {
  socket?.close();
  if (port) adb('forward', '--remove', 'tcp:' + port);
  port = undefined;
}
async function launch() {
  adb('shell', 'am', 'start', '-W', '-n', app + '/.MainActivity');
  const pid = adb('shell', 'pidof', app);
  assert.match(pid, /^\d+$/);
  port = adb('forward', 'tcp:0', 'localabstract:webview_devtools_remote_' + pid);
  let target;
  await until(async () => {
    const res = await fetch('http://127.0.0.1:' + port + '/json/list').catch(() => null);
    target = res?.ok && (await res.json()).find(t => t.type === 'page');
    return target;
  });
  socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
}
const workspace = () => evaluate(`location.origin === '${origin}' && document.title === 'Test workspace'`);
try {
  await launch();
  await until(() => evaluate("location.origin === 'https://localhost' && !!document.querySelector('#add-toggle')"));
  assert.equal(await evaluate("document.querySelectorAll('.card').length"), 0, 'Requires a fresh emulator');
  console.log(await evaluate('navigator.userAgent'));
  await evaluate(`document.querySelector('#add-toggle').click();
    document.querySelector('#f-url').value = '${origin}';
    document.querySelector('#test-btn').click()`);
  await until(() => evaluate("!document.querySelector('#save-btn').disabled"));
  await evaluate("document.querySelector('#save-btn').click()");
  await until(() => evaluate("!!document.querySelector('.card')"));
  await evaluate("document.querySelector('.card').click()");
  await until(() => evaluate("!document.querySelector('#ov-open').hidden"));
  await evaluate("document.querySelector('#ov-open').click()");
  await until(workspace);
  await evaluate("fetch('/pair',{method:'POST'}).then(()=>fetch('/session'));true");
  await until(() => restoredCookie);
  console.log('Saved HTTP server and opened workspace');
  await evaluate(`location.href='http://localhost:${tunnel}/blocked'`);
  await wait(1000);
  assert.ok(await workspace(), 'unsaved origin must not replace the workspace');
  disconnect();
  adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
  await wait(2000);
  adb('shell', 'am', 'force-stop', app);
  restoredCookie = false;
  await launch();
  try {
    await until(workspace);
  } catch (error) {
    console.error('Cold start state', await evaluate(`({
      launcher: location.origin === 'https://localhost', expectedOrigin: location.origin === '${origin}',
      cards: document.querySelectorAll('.card').length, connecting: !!document.querySelector('#overlay.show'),
      saved: location.origin === 'https://localhost' && !!localStorage.getItem('papilot.servers.v1')
    })`));
    throw error;
  }
  await evaluate("fetch('/session');true");
  await until(() => restoredCookie);
  console.log('Cold start restored saved server and persistent cookie');
  await evaluate('history.back()');
  await until(() => evaluate("location.origin === 'https://localhost' && !!document.querySelector('.card')"));
  await evaluate("document.querySelector('.card .icon-btn').click(); document.querySelector('#delete-btn').click()");
  await until(() => evaluate("!!document.querySelector('#servers .empty')"));
  disconnect();
  adb('shell', 'am', 'force-stop', app);
  await launch();
  await until(() => evaluate("!!document.querySelector('#servers .empty')"));
  assert.ok(!adb('shell', 'run-as', app, 'cat', 'shared_prefs/papilot_shell.xml').includes(origin));
  console.log('Deleted server revoked after immediate force-stop');
  // Replay stale WebView data without a native grant. Neither storage format may restore access.
  await evaluate(`localStorage.setItem('papilot.serverUrl', '${origin}');
    localStorage.setItem('papilot.servers.v1', JSON.stringify([{id:'stale', url:'${origin}', lastUsed:Date.now()}]));
    location.reload()`);
  await until(() => evaluate("!localStorage.getItem('papilot.serverUrl') && localStorage.getItem('papilot.servers.v1') === '[]' && !!document.querySelector('#servers .empty')"));
  assert.ok(!adb('shell', 'run-as', app, 'cat', 'shared_prefs/papilot_shell.xml').includes(origin));
  console.log('Stale server list and migration key rejected');
  // No HTTP fixture serves TLS. Stub only the health response to exercise the delayed HTTPS launch.
  await evaluate(`window.fetch = async () => ({ ok: true, json: async () => ({ name: 'Papilot', version: 'fixture' }) });
    document.querySelector('#add-toggle').click();
    document.querySelector('#f-url').value = 'https://127.0.0.1:${tunnel}';
    document.querySelector('#test-btn').click()`);
  await until(() => evaluate("!document.querySelector('#save-btn').disabled"));
  await evaluate(`document.querySelector('#save-btn').click();
    setTimeout(() => {
      window.confirmed = document.querySelector('#ov-msg').textContent.includes('fixture');
      document.querySelector('#ov-cancel').click();
    }, 0)`);
  await wait(700);
  assert.ok(await evaluate("window.confirmed && location.origin === 'https://localhost' && !document.querySelector('#overlay').classList.contains('show')"));
  console.log('Cancelled a delayed HTTPS open after a simulated health success');
} finally {
  disconnect();
  adb('reverse', '--remove', 'tcp:' + tunnel);
  server.close();
}
