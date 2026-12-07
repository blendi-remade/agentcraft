// Build a real agent team with the engine selected for each role and agent.
import type { Config, EngineName } from '../config.js';
import type { Foreman } from '../foreman.js';
import { ClaudeEngine } from './claude/engine.js';
import { CodexEngine } from './codex/engine.js';
import { GrokEngine } from './grok/engine.js';
import type { Engine } from './engine.js';
import { TeamBackend } from './team.js';

export function createTeam(fm: Foreman, cfg: Config): TeamBackend {
  let claude: ClaudeEngine | undefined;
  let codex: CodexEngine | undefined;
  let grok: GrokEngine | undefined;
  const engine = (n: EngineName): Engine => {
    switch (n) {
      case 'claude': return claude ??= new ClaudeEngine(fm, cfg.claude);
      case 'codex': return codex ??= new CodexEngine(fm, cfg.codex);
      case 'grok': return grok ??= new GrokEngine(fm);
    }
  };
  const byAgent = Object.fromEntries(Object.entries(cfg.engines.byAgent).map(([agent, n]) => [agent, engine(n)]));
  return new TeamBackend(fm, cfg.claude, {
    name: cfg.backend,
    engines: { lead: engine(cfg.engines.lead), worker: engine(cfg.engines.worker), byAgent },
  });
}
