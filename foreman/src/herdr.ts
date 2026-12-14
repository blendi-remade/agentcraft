import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify, stripVTControlCharacters } from 'node:util';
import type { CastMember } from './cast.js';
import type { Logger } from './context.js';
import type { Reply } from './foreman.js';
import type { Agent, ClientMessage, ForemanStatus, LogEntry, Outbound, Task } from './protocol.js';

const exec = promisify(execFile);
const POLL_MS = 1_500;
const RETRY_MS = 5_000;
const MONITOR_LINES = 32;
const MESSAGE_LIMIT = 2_000;
const SEND_TIMEOUT_MS = 70_000;

const SKINS = new Map([
  ['codex', 'kit'],
  ['opencode', 'wren'],
  ['claude', 'rowan'],
  ['claude-code', 'rowan'],
]);

const STATES = new Map<string, Pick<Agent, 'state' | 'station' | 'activity'>>([
  ['working', { state: 'running', station: 'terminal', activity: 'working in Herdr' }],
  ['blocked', { state: 'waiting_user', station: 'user', activity: 'needs attention in Herdr' }],
  ['done', { state: 'done', station: 'lounge', activity: 'finished in Herdr' }],
  ['idle', { state: 'idle', station: 'lounge', activity: 'idle in Herdr' }],
  ['error', { state: 'error', station: 'lounge', activity: 'error in Herdr' }],
]);

interface HerdrTerminal {
  address?: string;
  name?: string;
  agent?: string;
  state?: string;
  status?: string;
  cwd?: string;
  where?: string;
}

interface HerdrSession {
  address: string;
  app: string;
  status: string;
  project: string;
  agent: Agent;
}

interface HerdrProgram {
  state?: string;
  status?: { app?: string; state?: string };
  foreground?: { name?: string; argv?: string[] } | null;
  argv?: string[];
}

function label(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, max) : '';
}

/** hc ls exposes the status word and app name as separate fields. Plain shells have no status. */
function projectSessions(stdout: string, cast: readonly CastMember[]): HerdrSession[] {
  const payload = JSON.parse(stdout) as { terminals?: HerdrTerminal[] } | null;
  if (!Array.isArray(payload?.terminals)) throw new Error('Herdr returned an invalid terminal list');
  const sessions = new Map<string, HerdrSession>();
  for (const terminal of payload.terminals) {
    if (terminal?.state !== 'live' || typeof terminal.address !== 'string' || !terminal.address) continue;
    if (typeof terminal.status !== 'string' || !terminal.status) continue;
    const digest = createHash('sha256').update(terminal.address).digest();
    const id = `herdr-${digest.toString('hex').slice(0, 24)}`;
    const app = label(terminal.agent, 32) || 'Agent';
    const appId = app.toLowerCase();
    const skin = SKINS.get(appId);
    const appearance = cast.find((member) => member.id === skin) ?? cast[digest[0]! % cast.length]!;
    const engine = appId === 'codex' ? 'codex' : appId === 'claude' || appId === 'claude-code' ? 'claude' : undefined;
    const project = typeof terminal.cwd === 'string' ? terminal.cwd.split(/[/\\]/).filter(Boolean).at(-1) : undefined;
    const agent: Agent = {
      id,
      name: label(terminal.name, 32) || `${app} ${label(terminal.address, 24)}`,
      title: `${app} · ${label(terminal.address, 40)}`,
      role: 'worker',
      color: appearance.color,
      accent: appearance.accent,
      skin: appearance.id,
      ...(STATES.get(terminal.status) ?? { state: 'idle', station: 'lounge', activity: 'unknown Herdr status' }),
      paused: false,
      active: true,
      engine,
      taskId: id,
    };
    sessions.set(id, { address: terminal.address, app: appId, status: terminal.status, project: label(project ?? terminal.where, 48), agent });
  }
  return [...sessions.values()].sort((a, b) => a.address.localeCompare(b.address, 'en', { numeric: true }));
}

function sessionCard({ agent, project }: HerdrSession, previous: Task | undefined, now: number): Task {
  const status: Task['status'] = agent.state === 'running' ? 'doing' : agent.state === 'done' ? 'done'
    : agent.state === 'waiting_user' || agent.state === 'error' ? 'review' : 'todo';
  const description = project || undefined;
  if (previous && previous.title === agent.name && previous.description === description && previous.status === status) return previous;
  return {
    id: agent.id, title: agent.name, description, status, assignee: agent.id, deps: [], priority: 0,
    ci: 'unknown', createdBy: agent.id, createdAt: previous?.createdAt ?? now, updatedAt: now,
  };
}

function monitorText(stdout: string): string[] {
  const result = JSON.parse(stdout) as { text?: unknown } | null;
  if (typeof result?.text !== 'string') throw new Error('Herdr returned an invalid terminal screen');
  return stripVTControlCharacters(result.text).split(/\r?\n/)
    .map((line) => line.replace(/\t/g, '  ').replace(/\p{Cc}/gu, '').trimEnd().slice(0, 240))
    .filter(Boolean).slice(-MONITOR_LINES);
}

function isAgentProgram(program: HerdrProgram, app: string): boolean {
  const names = [program.foreground?.name, ...(program.foreground?.argv ?? program.argv ?? []).slice(0, 4)];
  const aliases = app === 'claude-code' || app === 'claude' ? ['claude', 'claude-code']
    : app === 'opencode' ? ['opencode', 'opencode2'] : [app];
  return names.some((name) => {
    if (typeof name !== 'string') return false;
    const binary = name.split(/[/\\]/).at(-1)?.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|m?js)$/, '');
    return binary !== undefined && aliases.includes(binary);
  });
}

interface HerdrOptions {
  command: string;
  cast: readonly CastMember[];
  version: string;
  userName: string;
  log: Logger;
  read?: (signal: AbortSignal) => Promise<string>;
  readScreen?: (address: string, signal: AbortSignal) => Promise<string>;
  readProgram?: (address: string, signal: AbortSignal) => Promise<string>;
  sendPrompt?: (address: string, text: string, signal: AbortSignal) => Promise<void>;
}

/** Serves live AgentCraft snapshots without creating a team or opening any Git repository. */
export class HerdrObserver {
  private readonly options: HerdrOptions;
  private readonly listeners = new Set<(message: Outbound) => void>();
  private readonly abort = new AbortController();
  private sessions: HerdrSession[] = [];
  private readonly sending = new Set<string>();
  private tasks = new Map<string, Task>();
  private logs = new Map<string, LogEntry[]>();
  private status: ForemanStatus;
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;

  constructor(options: HerdrOptions) {
    this.options = options;
    this.status = {
      version: options.version,
      backend: 'herdr',
      auth: 'checking',
      userName: options.userName,
      message: 'Connecting to Herdr',
    };
  }

  subscribe(listener: (message: Outbound) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async handle(message: ClientMessage, reply: Reply): Promise<void> {
    if (message.type === 'hello') {
      reply(this.snapshot());
      if (message.id) reply({ type: 'ack', re: message.id, ok: true });
      return;
    }
    let error = 'Use Herdr for approvals and other session controls.';
    if (message.type === 'user.message') {
      try {
        await this.submitPrompt(message.to, message.text);
        if (message.id) reply({ type: 'ack', re: message.id, ok: true });
        return;
      } catch (cause) {
        error = cause instanceof Error ? cause.message : 'Could not send the instruction to Herdr';
      }
    }
    reply({ type: 'error', message: error, ...(message.id ? { re: message.id } : {}) });
    if (message.id) reply({ type: 'ack', re: message.id, ok: false, error });
  }

  private async submitPrompt(id: string, input: string): Promise<void> {
    const session = this.sessions.find((candidate) => candidate.agent.id === id);
    if (!session) throw new Error('Choose an individual Herdr session from its character card');
    if (this.status.auth !== 'ok' || this.abort.signal.aborted) throw new Error('Herdr is unavailable');
    if (session.status !== 'idle') throw new Error('Wait until the Herdr session is idle');
    if (this.sending.has(id)) throw new Error('An instruction is already being sent to this session');
    const text = input.trim();
    if (!text || text.length > MESSAGE_LIMIT || /\p{Cc}/u.test(text)) {
      throw new Error(`Enter a single instruction of up to ${MESSAGE_LIMIT} characters`);
    }

    this.sending.add(id);
    try {
      const program = await this.readProgram(session.address);
      if (program.state !== 'live' || program.status?.app?.toLowerCase() !== session.app || !isAgentProgram(program, session.app)) {
        throw new Error('Could not confirm the agent running in this Herdr terminal. Open its current session and try again');
      }
      if (program.status.state !== 'idle') throw new Error('Wait until the Herdr session is idle');
      await this.deliverPrompt(session.address, text);
    } finally {
      this.sending.delete(id);
    }
  }

  private async readProgram(address: string): Promise<HerdrProgram> {
    const { command, readProgram } = this.options;
    const signal = this.abort.signal;
    try {
      const stdout = readProgram ? await readProgram(address, signal)
        : (await exec(command, ['get', '--json', '--', address], { signal, windowsHide: true, timeout: 4_000 })).stdout;
      const program = JSON.parse(stdout) as HerdrProgram | null;
      if (!program || typeof program !== 'object') throw new Error('Unexpected Herdr program response');
      return program;
    } catch {
      throw new Error('Could not check the current session in Herdr');
    }
  }

  private async deliverPrompt(address: string, text: string): Promise<void> {
    const { command, sendPrompt } = this.options;
    const signal = this.abort.signal;
    if (sendPrompt) return sendPrompt(address, text, signal);
    try {
      const { stdout } = await exec(command, ['send', '--json', '--if', 'idle', '--', address, text],
        { signal, windowsHide: true, timeout: SEND_TIMEOUT_MS });
      const result = JSON.parse(stdout) as { turn?: unknown; sent?: unknown } | null;
      if (typeof result?.turn !== 'number' || result.sent === false) throw new Error('Unexpected Herdr send response');
    } catch (cause) {
      const failure = cause as NodeJS.ErrnoException & { stderr?: string };
      let kind: unknown;
      try {
        kind = JSON.parse(failure.stderr ?? '').error?.kind;
      } catch {
        // A timeout or a lost connection can leave delivery unconfirmed.
      }
      if (kind === 'blocked' || kind === 'status_mismatch') throw new Error('Wait until the Herdr session is idle');
      if (kind === 'not_found' || kind === 'finished') throw new Error('The Herdr session has closed');
      throw new Error('Herdr could not confirm delivery. Check its terminal before sending again');
    }
  }

  start(): Promise<void> {
    if (this.pending) return this.pending;
    this.pending = this.refresh();
    return this.pending;
  }

  async close(): Promise<void> {
    clearTimeout(this.timer);
    this.abort.abort();
    await this.pending;
  }

  private snapshot(): Outbound {
    return {
      type: 'snapshot', foreman: this.status, agents: this.sessions.map(({ agent }) => agent),
      tasks: [...this.tasks.values()], decisions: [], repos: [], memory: [], goals: [], feed: [],
      logs: [...this.logs].map(([agentId, entries]) => ({ agentId, entries })),
    };
  }

  private emit(message: Outbound): void {
    for (const listener of this.listeners) listener(message);
  }

  private publish(sessions: HerdrSession[], auth: ForemanStatus['auth'], message: string): void {
    const previous = this.sessions.map(({ agent }) => agent);
    const previousTasks = this.tasks;
    const agents = sessions.map((session) => session.agent);
    const statusChanged = auth !== this.status.auth || message !== this.status.message;
    const occupied = new Set<string>();
    for (const agent of agents) {
      const desk = previous.find((a) => a.id === agent.id)?.desk;
      if (desk) {
        agent.desk = desk;
        occupied.add(desk);
      }
    }
    for (const agent of agents) {
      if (!agent.desk) {
        const slot = this.options.cast.find((member) => !occupied.has(member.id));
        if (slot) {
          agent.desk = slot.id;
          occupied.add(slot.id);
        }
      }
      if (agent.desk && agent.state === 'running') agent.station = 'desk';
    }
    const now = Date.now();
    this.tasks = new Map(sessions.map((session) => [session.agent.id, sessionCard(session, previousTasks.get(session.agent.id), now)]));
    const screens = new Set(agents.filter((a) => a.desk).map((a) => a.id));
    for (const id of this.logs.keys()) if (!screens.has(id)) this.logs.delete(id);

    this.sessions = sessions;
    this.status = { ...this.status, auth, message };
    if (agents.length !== previous.length || agents.some((agent, i) => agent.id !== previous[i]?.id)) {
      this.emit(this.snapshot());
      return;
    }
    if (statusChanged) this.emit({ type: 'foreman.status', status: this.status });
    for (const [i, agent] of agents.entries()) {
      if (JSON.stringify(agent) !== JSON.stringify(previous[i])) this.emit({ type: 'agent.upsert', agent });
    }
    for (const [id, task] of this.tasks) {
      if (task !== previousTasks.get(id)) this.emit({ type: 'task.upsert', task });
    }
  }

  private async updateMonitor({ address, agent }: HerdrSession): Promise<void> {
    const signal = this.abort.signal;
    const { command, readScreen } = this.options;
    let lines: string[];
    try {
      const stdout = readScreen
        ? await readScreen(address, signal)
        : (await exec(command, ['read', '--json', '--lines', String(MONITOR_LINES), '--', address],
          { signal, windowsHide: true, timeout: 2_000 })).stdout;
      lines = monitorText(stdout);
    } catch {
      lines = ['Terminal output unavailable in Herdr'];
    }
    if (signal.aborted) return;
    const previous = this.logs.get(agent.id) ?? [];
    if (lines.length === previous.length && lines.every((line, i) => line === previous[i]?.text)) return;
    const now = Date.now();
    const entries = lines.map((text): LogEntry => ({ ts: now, kind: 'text', text }));
    this.logs.set(agent.id, entries);
    this.emit({ type: 'agent.log', agentId: agent.id, entries, replace: true });
  }

  private async read(): Promise<string> {
    const { command, read } = this.options;
    const signal = this.abort.signal;
    if (read) return read(signal);
    try {
      return (await exec(command, ['ls', '--json'], { signal, windowsHide: true, timeout: 4_000 })).stdout;
    } catch (cause) {
      const error = cause as NodeJS.ErrnoException & { stderr?: string };
      if (error.code === 'ENOENT') throw new Error('Install Herdr Desktop or put its hc command on PATH');
      let detail = '';
      try {
        detail = label(JSON.parse(error.stderr ?? '').error?.message, 180);
      } catch {
        // The CLI may fail before producing JSON.
      }
      throw new Error(detail || 'Could not read Herdr. Open it under the same user as AgentCraft.');
    }
  }

  private async refresh(): Promise<void> {
    const signal = this.abort.signal;
    let delay = POLL_MS;
    try {
      const stdout = await this.read();
      if (signal.aborted) return;
      const sessions = projectSessions(stdout, this.options.cast);
      this.publish(sessions, 'ok', sessions.length ? 'Agents from Herdr' : 'No agents reporting status in Herdr');
      await Promise.all(sessions.filter((session) => session.agent.desk).map((session) => this.updateMonitor(session)));
    } catch (cause) {
      if (signal.aborted) return;
      const message = cause instanceof Error ? cause.message : 'Could not read Herdr';
      if (this.status.message !== message) this.options.log.warn(message);
      this.publish([], 'failed', message);
      delay = RETRY_MS;
    }
    if (!signal.aborted) {
      this.timer = setTimeout(() => { this.pending = this.refresh(); }, delay);
    }
  }
}
