import { execFile } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { parse } from 'smol-toml';

const execFileAsync = promisify(execFile);

export function isWithin(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function realPathIfPresent(directory: string): Promise<string> {
  try {
    return await realpath(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return directory;
  }
}

async function checkSandboxPin(file: string, required: string): Promise<void> {
  let source: string;
  try {
    source = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error(`Could not read Grok Build policy at ${file} to verify the ${required} sandbox.`, { cause: error });
  }
  let sandbox: unknown;
  try {
    sandbox = parse(source).sandbox;
  } catch (error) {
    throw new Error(`Could not parse Grok Build policy at ${file} to verify the ${required} sandbox.`, { cause: error });
  }
  const pinned = sandbox && typeof sandbox === 'object' && 'profile' in sandbox ? sandbox.profile : undefined;
  if (pinned !== undefined && pinned !== required) {
    throw new Error(`Grok Build policy at ${file} conflicts with the required ${required} sandbox. Choose a different engine for this role or ask your administrator to check the policy.`);
  }
}

/** Grok's built-in read-only profile still allows writes to temporary storage and its own home. */
export async function verifySandbox(cwd: string, env: NodeJS.ProcessEnv, required: 'read-only' | 'strict'): Promise<void> {
  const grokHome = path.resolve(cwd, env.GROK_HOME || path.join(env.HOME || os.homedir(), '.grok'));
  await Promise.all([
    checkSandboxPin('/etc/grok/requirements.toml', required),
    checkSandboxPin(path.join(grokHome, 'requirements.toml'), required),
  ]);

  if (required !== 'read-only') return;
  const { stdout } = await execFileAsync('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir'], { cwd, env, timeout: 10_000 });
  const gitDirs = stdout.trimEnd().split('\n');
  if (gitDirs.length !== 2 || gitDirs.some((directory) => !path.isAbsolute(directory))) {
    throw new Error('Could not identify the Git directories to protect for the Grok lead.');
  }

  const roots = [grokHome, os.tmpdir(), '/tmp', '/var/tmp', env.TMPDIR, env.TMP, env.TEMP];
  const writable = await Promise.all(roots.filter((root): root is string => !!root).map((root) => realPathIfPresent(path.resolve(cwd, root))));
  const protectedDirs = [cwd, ...await Promise.all(gitDirs.map((directory) => realpath(directory)))];
  if (protectedDirs.some((directory) => writable.some((root) => isWithin(directory, root) || isWithin(root, directory)))) {
    throw new Error('Grok Build cannot protect this checkout and its Git data with the read-only sandbox. Use a repository outside temporary directories and Grok Build’s home, or choose another lead engine.');
  }
}
