import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { Foreman } from '../../foreman.js';
import { isReadOnlyCommand } from '../../policy.js';
import { truncate } from '../../util/text.js';
import { AppServer } from '../codex/rpc.js';
import type { AuthCheck, Engine, TurnSpec, TurnStats } from '../engine.js';
import { isWithin, verifySandbox } from './sandbox.js';
import { serveTools } from './tools.js';

const supportedPlatform = process.platform === 'darwin' || process.platform === 'linux';
const unsupportedPlatform = 'Grok Build ACP requires macOS or Linux so AgentCraft can use Grok’s filesystem sandbox.';

const permissionRequest = z.object({
  sessionId: z.string(),
  toolCall: z.object({
    kind: z.string(),
    title: z.string().optional(),
    rawInput: z.record(z.string(), z.unknown()).optional(),
    locations: z.array(z.object({ path: z.string() })).optional(),
  }),
  options: z.array(z.object({ kind: z.string(), optionId: z.string() })),
});
const sessionUpdate = z.object({
  sessionId: z.string(),
  update: z.object({
    sessionUpdate: z.string(),
    title: z.string().optional(),
    content: z.object({ type: z.string(), text: z.string().optional() }).optional(),
  }),
});

export class GrokEngine implements Engine {
  readonly id = 'grok';
  readonly label = 'Grok Build';
  private readonly bin: string;

  constructor(private readonly fm: Foreman, bin = process.env.AGENTCRAFT_GROK_PATH ?? 'grok', private readonly prefixArgs: string[] = []) {
    this.bin = bin;
  }

  model(): string {
    return 'default';
  }

  async checkAuth(): Promise<AuthCheck> {
    if (!supportedPlatform) return { ok: false, message: unsupportedPlatform };
    try {
      await promisify(execFile)(this.bin, [...this.prefixArgs, '--version'], { timeout: 10_000 });
      return { ok: true, account: 'CLI available (login checked on first turn)' };
    } catch {
      return { ok: false, message: 'Grok Build CLI unavailable. Install it and run grok login, or set AGENTCRAFT_GROK_PATH.' };
    }
  }

  authFailedMessage(detail: string): string {
    return `Grok Build: ${detail}. Run grok login and retry the task.`;
  }

  async runTurn(spec: TurnSpec): Promise<TurnStats> {
    if (!supportedPlatform) throw new Error(unsupportedPlatform);
    const signal = spec.abort.signal;
    signal.throwIfAborted();
    const cwd = await realpath(spec.cwd);
    const lead = spec.role === 'lead';
    const sandbox = lead ? 'read-only' : 'strict';
    await verifySandbox(cwd, spec.env, sandbox);
    signal.throwIfAborted();
    let sessionId: string | undefined;
    let resultText = '';
    let bridge: Awaited<ReturnType<typeof serveTools>> | undefined;
    const args = [...this.prefixArgs, '--permission-mode', 'default'];
    if (lead) args.push('--sandbox', sandbox);
    args.push('agent', '--no-leader', 'stdio');
    const rpc = new AppServer(this.bin, {
      cwd,
      env: {
        ...spec.env,
        GROK_SANDBOX: sandbox,
        GROK_SANDBOX_AUTO_ALLOW_BASH: '0',
        ...(lead ? { GIT_OPTIONAL_LOCKS: '0' } : {}),
      },
      command: { label: 'Grok Build ACP', args, jsonrpc: true },
    });
    const cancel = () => {
      if (sessionId) rpc.notify('session/cancel', { sessionId });
      rpc.close();
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      spec.onProcess(rpc.child);
      bridge = await serveTools(spec.tools, signal);
      signal.throwIfAborted();
      rpc.onRequest((method, params) => {
        if (method !== 'session/request_permission') throw new Error(`Unsupported ACP request: ${method}`);
        return this.answerPermission(params, sessionId, spec, cwd);
      });
      rpc.onNotification((method, params) => {
        if (method !== 'session/update' || signal.aborted || !sessionId) return;
        const event = sessionUpdate.safeParse(params);
        if (!event.success || event.data.sessionId !== sessionId) return;
        const update = event.data.update;
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          resultText += update.content.text ?? '';
        } else if (update.sessionUpdate === 'tool_call' && update.title) {
          this.fm.agentLog(spec.agentId, 'tool', truncate(update.title, 300));
        }
      });
      const init = await rpc.request<{ protocolVersion: number; agentCapabilities?: { loadSession?: boolean; mcpCapabilities?: { http?: boolean } } }>(
        'initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'agentcraft', version: '0.1.0' } },
      );
      if (init.protocolVersion !== 1 || !init.agentCapabilities?.mcpCapabilities?.http) {
        throw new Error('This Grok Build version must support ACP v1 and HTTP MCP. Update the CLI and retry.');
      }
      const config = { cwd, mcpServers: [bridge.server], _meta: { autoMode: false, yoloMode: false } };
      if (spec.resume) {
        if (!init.agentCapabilities.loadSession) throw new Error('This Grok Build version cannot resume ACP sessions. Update the CLI and retry.');
        try {
          await rpc.request('session/load', { ...config, sessionId: spec.resume });
        } catch (error) {
          signal.throwIfAborted();
          throw new Error(`Grok Build could not resume session ${spec.resume}: ${(error as Error).message}. Check the CLI session and retry.`, { cause: error });
        }
        sessionId = spec.resume;
      } else {
        const result = await rpc.request<{ sessionId: string }>('session/new', config);
        sessionId = z.string().min(1).parse(result.sessionId);
      }
      spec.onSession(sessionId);
      const guidance = lead
        ? 'Review the repository read-only. Plan tasks and request changes or a merge through the agentcraft MCP tools.'
        : 'Use the agentcraft MCP tools to communicate and update your task. Leave staging, commits and merges to Foreman. If a Git inspection command or a project runtime is unavailable in the sandbox, report that in your task summary and request review when your edits are ready. Foreman can inspect the changes and run CI.';
      const result = await rpc.request<{ stopReason: string }>('session/prompt', {
        sessionId,
        prompt: [{
          type: 'text',
          text: `${spec.instructions}\n\n${guidance}\n\n${spec.prompt}`,
        }],
      }, 2 ** 31 - 1); // Foreman's turn timer owns cancellation.
      if (resultText.trim()) this.fm.agentLog(spec.agentId, 'text', truncate(resultText.trim(), 800));
      const isError = result.stopReason !== 'end_turn';
      return {
        sessionId, resultText, subtype: result.stopReason, isError,
        errors: isError ? [`Grok Build stopped: ${result.stopReason}`] : [],
      };
    } finally {
      signal.removeEventListener('abort', cancel);
      rpc.close();
      bridge?.close();
    }
  }

  private async answerPermission(params: unknown, sessionId: string | undefined, spec: TurnSpec, cwd: string) {
    const parsed = permissionRequest.safeParse(params);
    const cancelled = { outcome: { outcome: 'cancelled' } };
    if (!parsed.success || parsed.data.sessionId !== sessionId || spec.abort.signal.aborted) return cancelled;
    const { toolCall, options } = parsed.data;
    const reject = options.find((option) => option.kind === 'reject_once');
    const allow = options.find((option) => option.kind === 'allow_once');
    const selected = (option: typeof reject) => option ? { outcome: { outcome: 'selected', optionId: option.optionId } } : cancelled;
    if (!allow) return selected(reject);

    const input = toolCall.rawInput ?? {};
    let allowed = false;
    if (toolCall.kind === 'other' && input.variant === 'MCPTool') {
      allowed = spec.tools.some((tool) => input.tool_name === `agentcraft__${tool.name}`);
    } else if (toolCall.kind === 'execute' && typeof input.command === 'string'
      && (input.cwd === undefined || (typeof input.cwd === 'string' && path.resolve(cwd, input.cwd) === cwd))) {
      const command = input.command;
      if (spec.role === 'worker' || isReadOnlyCommand(command, {
        role: 'lead', cwd, readDirs: [this.fm.memory.dir], leadReadCommands: this.fm.config.claude.leadReadCommands,
      })) {
        allowed = (await spec.permission('Bash', { command }, spec.abort.signal, toolCall.title)).allow;
      }
    } else if (toolCall.kind === 'read' || (toolCall.kind === 'edit' && spec.role === 'worker')) {
      const toolName = toolCall.kind === 'read' ? 'Read' : 'Edit';
      const file = input.file_path ?? input.path;
      const locations = toolCall.locations?.map(({ path: filePath }) => filePath) ?? [];
      if (typeof file === 'string') locations.push(file);
      allowed = locations.length > 0;
      for (const location of new Set(locations)) {
        const absolute = path.resolve(cwd, location);
        const relative = path.relative(cwd, absolute);
        // Foreman retains the original worktree spelling, while ACP reports canonical paths.
        const filePath = isWithin(absolute, cwd) ? path.resolve(spec.cwd, relative) : absolute;
        if (!(await spec.permission(toolName, { file_path: filePath }, spec.abort.signal, toolCall.title)).allow) {
          allowed = false;
          break;
        }
      }
    }
    return spec.abort.signal.aborted ? cancelled : selected(allowed ? allow : reject);
  }
}
