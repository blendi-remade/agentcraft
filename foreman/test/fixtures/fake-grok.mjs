import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

if (process.argv.includes('--version')) {
  console.log('Fake Grok Build');
  process.exit(0);
}
const sandboxArgs = process.env.GROK_SANDBOX === 'read-only' ? ['--sandbox', 'read-only'] : [];
assert.deepEqual(process.argv.slice(2), ['--permission-mode', 'default', ...sandboxArgs, 'agent', '--no-leader', 'stdio']);

let sessionId;
let session;
let resumed = false;
let nextId = 100;
const pending = new Map();
const send = (message) => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const ask = (toolCall, session = sessionId) => new Promise((resolve) => {
  const id = nextId++;
  pending.set(id, resolve);
  send({
    id, method: 'session/request_permission',
    params: {
      sessionId: session, toolCall,
      options: [
        { kind: 'allow_always', optionId: 'always' },
        { kind: 'allow_once', optionId: 'once' },
        { kind: 'reject_once', optionId: 'deny' },
      ],
    },
  });
});

async function leadPrompt(text, call) {
  assert.equal(process.env.GROK_SANDBOX, 'read-only');
  if (text.includes('New goal from')) {
    assert(!resumed);
    assert.equal((await ask({ kind: 'edit', rawInput: { path: 'src/lead-write-test.txt' } })).outcome.optionId, 'deny');
    assert.equal((await ask({ kind: 'execute', rawInput: { command: 'printf unsafe > src/lead-write-test.txt' } })).outcome.optionId, 'deny');
    assert.equal((await ask({ kind: 'execute', rawInput: { command: 'git status' } })).outcome.optionId, 'once');
    await call('write_memory', { title: 'Plan: CLI comments', body: 'Add the first comment and then a dependent follow-up.', scope: 'shared' });
    await call('create_task', { title: 'First comment', description: 'Append a CLI comment.', assignee: 'kit' });
    await call('create_task', { title: 'Dependent comment', description: 'Append a second CLI comment.', assignee: 'kit', deps: ['t1'] });
    return;
  }
  const taskId = text.match(/Review request: (t\d+)/)?.[1];
  assert(taskId);
  assert(resumed, 'the lead review must resume the planning session');
  assert.match(text, /Tests \([^\n]*\): PASS/);
  assert.match(text, /\+\/\/ Grok worker edit/);
  if (taskId === 't1' && !text.includes('// Grok revision')) {
    await call('update_task', { task_id: taskId, status: 'doing', summary: 'Add a revision comment.' });
  } else {
    await call('request_merge', { task_id: taskId, summary: 'Grok reviewed the diff and passing CI.' });
  }
}

async function workerPrompt(text, call) {
  assert.equal(process.env.GROK_SANDBOX, 'strict');
  const filename = path.join(session.cwd, 'src', 'cli.ts');
  const taskId = path.basename(session.cwd).match(/-(t\d+)$/)?.[1];
  assert(taskId);
  if (taskId === 't2') assert.match(fs.readFileSync(filename, 'utf8'), /\/\/ Grok revision/);
  assert.equal((await ask({ kind: 'edit', rawInput: { path: filename } })).outcome.optionId, 'once');
  const paused = text.includes('paused you');
  const restarted = text.includes('orchestrator restarted');
  if (!resumed || paused) {
    const shell = { kind: 'execute', title: 'Dependency install', rawInput: { command: 'npm install left-pad' } };
    assert.equal((await ask(shell, 'another-session')).outcome.outcome, 'cancelled');
    assert.equal((await ask(shell)).outcome.optionId, 'deny');
    assert.equal((await ask({ kind: 'execute', rawInput: { command: 'git push' } })).outcome.optionId, 'deny');
    const command = 'npm test';
    assert.equal((await ask({ kind: 'execute', rawInput: { command } })).outcome.optionId, 'once');
    execFileSync(process.execPath, ['--test'], { cwd: session.cwd, stdio: 'pipe' });
  }
  const revision = resumed && !paused && !restarted;
  fs.appendFileSync(filename, revision ? '\n// Grok revision\n' : '\n// Grok worker edit\n');
  await call('update_task', { task_id: taskId, status: 'review', summary: 'Ready for review.' });
}

async function prompt(text) {
  const client = new Client({ name: 'fake-grok', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(session.mcpServers[0].url)));
  try {
    const { tools } = await client.listTools();
    const call = async (name, args) => {
      assert(tools.some((tool) => tool.name === name));
      assert.equal((await ask({ kind: 'other', rawInput: { variant: 'MCPTool', tool_name: `agentcraft__${name}` } })).outcome.optionId, 'once');
      const result = await client.callTool({ name, arguments: args });
      assert(!result.isError, JSON.stringify(result.content));
      return result;
    };
    assert.equal((await ask({ kind: 'other', rawInput: { variant: 'MCPTool', tool_name: 'external__update_task' } })).outcome.optionId, 'deny');
    if (tools.some((tool) => tool.name === 'create_task')) await leadPrompt(text, call);
    else await workerPrompt(text, call);
  } finally {
    await client.close();
  }
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Grok finished.' } } } });
  return { stopReason: 'end_turn' };
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const message = JSON.parse(line);
  assert.equal(message.jsonrpc, '2.0');
  if (!message.method) {
    pending.get(message.id)?.(message.result);
    pending.delete(message.id);
    return;
  }
  let result;
  try {
    switch (message.method) {
      case 'initialize':
        result = { protocolVersion: 1, agentCapabilities: { loadSession: process.env.FAKE_GROK_NO_RESUME !== '1', mcpCapabilities: { http: true } } };
        break;
      case 'session/load':
        resumed = true;
        assert.match(message.params.sessionId, /^grok-\d+$/);
        sessionId = message.params.sessionId;
        session = message.params;
        assert.equal(session.cwd, fs.realpathSync(process.cwd()));
        result = {};
        break;
      case 'session/new':
        assert.notEqual(process.env.FAKE_GROK_NO_RESUME, '1', 'must not replace an existing session');
        sessionId = `grok-${process.pid}`;
        session = message.params;
        assert.equal(session.cwd, fs.realpathSync(process.cwd()));
        result = { sessionId };
        break;
      case 'session/prompt':
        assert.equal(message.params.sessionId, sessionId);
        result = await prompt(message.params.prompt[0].text);
        break;
      case 'session/cancel':
        assert.equal(message.params.sessionId, sessionId);
        return;
      default:
        throw new Error(`Unexpected ACP method ${message.method}`);
    }
    send({ id: message.id, result });
  } catch (error) {
    send({ id: message.id, error: { code: -32000, message: String(error) } });
  }
});
