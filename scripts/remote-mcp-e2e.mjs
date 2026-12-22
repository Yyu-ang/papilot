import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
// Manual end-to-end check for the remote MCP endpoint against a running server.
//   MCP_E2E_URL=http://127.0.0.1:7274/mcp MCP_E2E_TOKEN=<token> node scripts/remote-mcp-e2e.mjs
// or: node scripts/remote-mcp-e2e.mjs <directory-holding-token.json>
const url = process.env.MCP_E2E_URL || 'http://127.0.0.1:7274/mcp';
let token = process.env.MCP_E2E_TOKEN || '';
if (!token && process.argv[2]) ({ token } = JSON.parse(fs.readFileSync(`${process.argv[2]}/token.json`, 'utf8')));
if (!token) throw new Error('Set MCP_E2E_TOKEN or pass a directory holding token.json.');
let seq = 0;
const passed = [], failed = [];
const check = (condition, label, detail = '') => {
  (condition ? passed : failed).push(label);
  console.log(`${condition ? 'PASS' : 'FAIL'} ${label}${detail && !condition ? ` :: ${detail}` : ''}`);
};
async function rpc(method, params, authorization = `Bearer ${token}`) {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (authorization) headers.authorization = authorization;
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) });
  const text = await response.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { status: response.status, body };
}
const result = (reply) => reply.body?.result ?? {};
const toolText = (reply) => String(result(reply).content?.[0]?.text ?? '');
const parsedTool = (reply) => JSON.parse(toolText(reply));

const unauthorized = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 900, method: 'tools/list' }) });
check(unauthorized.status === 401, 'missing token is rejected with 401', String(unauthorized.status));
const badToken = await rpc('tools/list', {}, 'Bearer not-a-real-token');
check(badToken.status === 401, 'wrong token is rejected with 401', String(badToken.status));

const init = await rpc('initialize', {});
check(init.status === 200 && result(init).serverInfo?.name === 'papilot-remote', 'initialize reports the server');
const list = await rpc('tools/list', {});
const names = (result(list).tools ?? []).map(tool => tool.name).sort();
const expected = ['annotation_resolve','annotation_unresolve','annotations_list','compile','exec','exec_kill','exec_read','exec_start','fs_delete','fs_edit','fs_grep','fs_list','fs_mkdir','fs_move','fs_patch','fs_read','fs_write','git','git_diff','git_status','inspect','paper_search','project_list','source_locate','source_place','source_read','source_replace','source_write'];
check(JSON.stringify(names) === JSON.stringify(expected), 'tools/list exposes the paper and workspace tools', names.join(','));

const projects = parsedTool(await rpc('tools/call', { name: 'project_list', arguments: {} }));
const project = projects.find(item => item.path.endsWith('paper')) ?? projects[0];
check(Boolean(project?.id), 'project_list returns the real paper', JSON.stringify(projects));
const id = project.id;

const readOne = parsedTool(await rpc('tools/call', { name: 'source_read', arguments: { projectId: id, file: 'manuscript/main.tex' } }));
check(/^[0-9a-f]{64}$/.test(readOne.revision) && readOne.text.includes('Hello Papilot.'), 'source_read returns a revision and the source', readOne.revision);

const replacement = '\\documentclass{article}\n\\begin{document}\nHello Papilot E2E.\n\\end{document}\n';
const editId = `e2e-${randomUUID().slice(0, 8)}`;
const written = parsedTool(await rpc('tools/call', { name: 'source_write', arguments: { projectId: id, file: 'manuscript/main.tex', text: replacement, revision: readOne.revision, id: editId } }));
check(Array.isArray(written.changed) && /^[0-9a-f]{64}$/.test(written.revision) && written.revision !== readOne.revision, 'source_write applies an edit under its revision lock', JSON.stringify(written));
const retried = parsedTool(await rpc('tools/call', { name: 'source_write', arguments: { projectId: id, file: 'manuscript/main.tex', text: replacement, revision: readOne.revision, id: editId } }));
check(retried.revision === written.revision && JSON.stringify(retried.changed) === JSON.stringify(written.changed), 'the same edit id retries safely', JSON.stringify(retried));
const stale = await rpc('tools/call', { name: 'source_write', arguments: { projectId: id, file: 'manuscript/main.tex', text: replacement, revision: readOne.revision, id: `${editId}-stale` } });
check(result(stale).isError === true && /source changed|draft is kept/i.test(toolText(stale)), 'a stale revision is refused without writing', toolText(stale));

const readTwo = parsedTool(await rpc('tools/call', { name: 'source_read', arguments: { projectId: id, file: 'manuscript/main.tex' } }));
check(readTwo.text.includes('Hello Papilot E2E.'), 'the new text is on disk', readTwo.text.trim().slice(-40));
const status = parsedTool(await rpc('tools/call', { name: 'git_status', arguments: { projectId: id } }));
check(Boolean(status.head) && Array.isArray(status.files), 'git_status reads the paper repository', JSON.stringify(status).slice(0, 200));
const diff = parsedTool(await rpc('tools/call', { name: 'git_diff', arguments: { projectId: id, file: 'manuscript/main.tex' } }));
check(Object.keys(diff).length > 0, 'git_diff reports the uncommitted change', JSON.stringify(diff).slice(0, 200));
const replaced = parsedTool(await rpc('tools/call', { name: 'source_replace', arguments: { projectId: id, file: 'manuscript/main.tex', start: 2, end: 3, newText: 'Hello Papilot E2E replaced.', revision: readTwo.revision, id: `${editId}-replace` } }));
check(Array.isArray(replaced.changed) && /^[0-9a-f]{64}$/.test(replaced.revision), 'source_replace edits one line range under its revision lock', JSON.stringify(replaced));
const readThree = parsedTool(await rpc('tools/call', { name: 'source_read', arguments: { projectId: id, file: 'manuscript/main.tex' } }));
check(readThree.text.includes('Hello Papilot E2E replaced.'), 'the replaced line is on disk', readThree.text.trim().slice(-50));

await rpc('tools/call', { name: 'compile', arguments: { projectId: id, rebuild: true } });
let compiled = {};
for (let attempt = 0; attempt < 45; attempt++) {
  compiled = parsedTool(await rpc('tools/call', { name: 'compile', arguments: { projectId: id } }));
  if (compiled?.build?.key || compiled?.build?.status === 'failed' || compiled?.build?.error) break;
  await new Promise(resolve => setTimeout(resolve, 2000));
}
check(Boolean(compiled?.build?.key), 'compile finishes and returns a build key', JSON.stringify(compiled).slice(0, 400));
console.log(`\n${passed.length} passed, ${failed.length} failed`);
process.exit(failed.length ? 1 : 0);
