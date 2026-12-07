import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { CodexEngine } from '../src/agents/codex/engine.js';
import { GrokEngine } from '../src/agents/grok/engine.js';
import { TeamBackend } from '../src/agents/team.js';
import { createTeam } from '../src/agents/teams.js';
import { PROJECT_ROOT } from '../src/config.js';
import { demoRepo, makeForeman, rmrf, tempDir, until } from './helpers.js';

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

it.skipIf(process.platform === 'win32')('runs one Grok ACP worker through permission denial, team tools, resume, CI and merge', async () => {
  const home = tempDir();
  const repo = await demoRepo();
  const harness = makeForeman(home, ['--backend', 'codex', '--workers', 'kit', '--engines', 'kit=grok', '--repo', repo, '--no-sign-merges']);
  const { fm, cfg } = harness;
  const scenario = path.join(home, 'lead.json');
  fs.writeFileSync(scenario, JSON.stringify({
    turns: [
      { role: 'lead', match: '^New goal', steps: [{ tool: 'create_task', args: { title: 'Add a comment', description: 'Add a CLI source comment.', assignee: 'kit' } }] },
      { role: 'lead', match: '^Review request', steps: [{ tool: 'request_merge', args: { task_id: 't1', summary: 'Looks good.' } }] },
    ],
  }));
  const previous = process.env.FAKE_CODEX_SCENARIO;
  process.env.FAKE_CODEX_SCENARIO = scenario;
  try {
    expect(cfg.engines.byAgent.kit).toBe('grok');
    const codex = new CodexEngine(fm, cfg.codex, { bin: process.execPath, args: [fixture('fake-codex.mjs')] });
    const grok = new GrokEngine(fm, process.execPath, [fixture('fake-grok.mjs')]);
    await fm.start(new TeamBackend(fm, cfg.claude, { name: 'codex', engines: { lead: codex, worker: codex, byAgent: { kit: grok } } }));
    expect(fm.agent('kit')?.engine).toBe('grok');
    const goal = await fm.submitGoal('Add a comment to the CLI');
    const open = (kind: string) => fm.decisions.open().find((decision) => decision.kind === kind);
    await until(() => !!open('permission') || fm.tasks.get('t1')?.status === 'blocked', 10_000)
      .catch(() => { throw new Error(JSON.stringify({ status: fm.status, marlow: fm.store.logTail('marlow'), kit: fm.store.logTail('kit') })); });
    expect(open('permission'), JSON.stringify(fm.store.logTail('kit'))).toBeDefined();
    expect(open('permission')?.question).toContain('npm install left-pad');
    await fm.answerDecision(open('permission')!.id, 'Deny');
    await until(() => !!open('merge'), 20_000);
    expect(fm.tasks.get('t1')?.ci).toBe('pass');
    const first = open('merge')!;
    const file = path.join(repo, 'src', 'cli.ts');
    expect(fs.readFileSync(file, 'utf8')).not.toContain('// Grok worker edit');
    await fm.answerDecision(first.id, 'Request changes', 'Add another comment.');
    await until(() => !!open('merge') && open('merge')!.id !== first.id, 20_000);
    await fm.answerDecision(open('merge')!.id, 'Merge');
    await until(() => fm.goal(goal.id)?.status === 'done', 10_000);
    expect(fs.readFileSync(file, 'utf8')).toContain('// Grok revision');
  } finally {
    await fm.close();
    if (previous === undefined) delete process.env.FAKE_CODEX_SCENARIO;
    else process.env.FAKE_CODEX_SCENARIO = previous;
    rmrf(home);
    rmrf(path.dirname(repo));
  }
}, 60_000);

it.skipIf(process.platform === 'win32')('runs an all-Grok team through lead review, dependencies, pause and restart', async () => {
  const home = tempDir();
  const repo = await demoRepo(path.join(PROJECT_ROOT, 'sandbox'));
  const args = ['--backend', 'grok', '--workers', 'kit', '--repo', repo, '--no-sign-merges'];
  let { fm, cfg } = makeForeman(home, args);
  const executable = path.join(home, 'fake-grok-cli');
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const previous = process.env.AGENTCRAFT_GROK_PATH;
  const cli = path.join(repo, 'src', 'cli.ts');
  try {
    fs.writeFileSync(executable, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture('fake-grok.mjs'))} "$@"\n`, { mode: 0o700 });
    process.env.AGENTCRAFT_GROK_PATH = executable;
    const original = fs.readFileSync(cli, 'utf8');
    await fm.start(createTeam(fm, cfg));
    expect(fm.status.backend).toBe('grok');
    expect(fm.status.auth).toBe('ok');
    expect(fm.agent('marlow')?.engine).toBe('grok');
    expect(fm.agent('kit')?.engine).toBe('grok');
    const goal = await fm.submitGoal('Run the dependent CLI comment tasks');
    const permissionFor = (taskId: string) => fm.decisions.open().find((decision) => decision.kind === 'permission' && decision.taskId === taskId);
    const mergeFor = (taskId: string) => fm.decisions.open().find((decision) => decision.kind === 'merge' && decision.taskId === taskId);
    const waitFor = (predicate: () => boolean) => until(predicate, 15_000).catch(() => {
      throw new Error(JSON.stringify({
        tasks: fm.tasks.list(), decisions: fm.decisions.open(), lead: fm.store.logTail('marlow'), worker: fm.store.logTail('kit'),
      }));
    });

    await waitFor(() => !!permissionFor('t1'));
    expect(permissionFor('t1')?.question).toContain('npm install left-pad');
    expect(fm.decisions.open().some((decision) => decision.agentId === 'marlow')).toBe(false);
    expect(fs.existsSync(path.join(repo, 'src', 'lead-write-test.txt'))).toBe(false);
    expect(fm.memory.list().some((entry) => entry.title === 'Plan: CLI comments')).toBe(true);
    await fm.answerDecision(permissionFor('t1')!.id, 'Deny');

    await waitFor(() => !!mergeFor('t1'));
    expect(mergeFor('t1')?.context).toContain('Grok reviewed the diff and passing CI.');
    expect(fm.tasks.get('t1')?.ci).toBe('pass');
    expect(fm.tasks.get('t2')).toMatchObject({ status: 'todo', deps: ['t1'] });
    expect(fs.readFileSync(cli, 'utf8')).toBe(original);
    await fm.answerDecision(mergeFor('t1')!.id, 'Merge');

    await waitFor(() => !!permissionFor('t2'));
    expect(fs.readFileSync(cli, 'utf8')).toContain('// Grok revision');
    const permissionId = permissionFor('t2')!.id;
    const workerSession = fm.store.data.sessions['kit:t2']?.sessionId;
    expect(workerSession).toBeTruthy();
    await fm.agentAction('kit', 'pause');
    expect(fm.decisions.get(permissionId)?.status).toBe('cancelled');
    await fm.agentAction('kit', 'resume');
    await waitFor(() => !!permissionFor('t2'));
    const resumedPermissionId = permissionFor('t2')!.id;
    expect(resumedPermissionId).not.toBe(permissionId);
    expect(fm.store.data.sessions['kit:t2']?.sessionId).toBe(workerSession);

    await fm.close();
    ({ fm, cfg } = makeForeman(home, args));
    await fm.start(createTeam(fm, cfg));

    await waitFor(() => !!mergeFor('t2'));
    expect(fm.decisions.get(resumedPermissionId)?.status).toBe('cancelled');
    expect(fm.store.data.sessions['kit:t2']?.sessionId).toBe(workerSession);
    expect(fm.tasks.get('t2')?.ci).toBe('pass');
    await fm.answerDecision(mergeFor('t2')!.id, 'Merge');
    await waitFor(() => fm.goal(goal.id)?.status === 'done');
    expect(fs.readFileSync(cli, 'utf8').match(/\/\/ Grok worker edit/g)).toHaveLength(2);
  } finally {
    await fm.close();
    if (previous === undefined) delete process.env.AGENTCRAFT_GROK_PATH;
    else process.env.AGENTCRAFT_GROK_PATH = previous;
    rmrf(home);
    rmrf(path.dirname(repo));
  }
}, 90_000);

it.skipIf(process.platform === 'win32')('fails closed when Grok cannot safely start a lead or restore a worker session', async () => {
  const home = tempDir();
  const repo = await demoRepo();
  const linked = fs.mkdtempSync(path.join(PROJECT_ROOT, 'sandbox', 'grok-linked-'));
  const { fm } = makeForeman(home, ['--backend', 'grok']);
  const engine = new GrokEngine(fm, process.execPath, [fixture('fake-grok.mjs')]);
  const abort = new AbortController();
  const onProcess = vi.fn();
  const onSession = vi.fn();
  const spec = {
    cwd: repo,
    prompt: '',
    instructions: '',
    env: { ...process.env, GROK_HOME: path.join(home, 'fake-grok-home'), FAKE_GROK_NO_RESUME: '1' },
    abort,
    turn: { signal: abort.signal, reason: () => undefined },
    permission: async () => ({ allow: true as const }),
    tools: [],
    onProcess,
    onSession,
  };
  try {
    await expect(engine.runTurn({ ...spec, agentId: 'marlow', role: 'lead' })).rejects.toThrow(/read.only|writable|temp/i);
    execFileSync('git', ['-C', repo, 'worktree', 'add', '--detach', linked, 'HEAD'], { stdio: 'pipe' });
    await expect(engine.runTurn({ ...spec, cwd: linked, agentId: 'marlow', role: 'lead' })).rejects.toThrow(/checkout and its Git data/i);
    fs.mkdirSync(spec.env.GROK_HOME);
    const requirements = path.join(spec.env.GROK_HOME, 'requirements.toml');
    fs.writeFileSync(requirements, '[sandbox]\nprofile = "off"\n');
    await expect(engine.runTurn({ ...spec, agentId: 'kit', role: 'worker' })).rejects.toThrow(/conflicts with the required strict sandbox/i);
    expect(onProcess).not.toHaveBeenCalled();
    fs.unlinkSync(requirements);
    await expect(engine.runTurn({ ...spec, agentId: 'kit', role: 'worker', resume: 'grok-123' })).rejects.toThrow(/cannot resume|resume.*unsupported|does not support|session\/load/i);
    expect(onProcess).toHaveBeenCalledTimes(1);
    expect(onSession).not.toHaveBeenCalled();
  } finally {
    await fm.close();
    rmrf(linked);
    rmrf(home);
    rmrf(path.dirname(repo));
  }
});
