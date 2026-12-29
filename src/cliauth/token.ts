/**
 * The sign-in for a year (decision 0030): `claude setup-token` in a pseudo-terminal of the
 * bridge's own, without a native module, and the key it prints caught before anything else
 * sees the output.
 */

import { execFileSync } from 'node:child_process';

/** The command that runs `command` in a pseudo-terminal, or null where the bridge has none. */
export type PtyCommand = { command: string; args: string[] } | null;

/** A key from `claude setup-token`; the length is kept loose in case it changes, but never cut off. */
const KEY = /sk-ant-oat01-[A-Za-z0-9_-]{60,500}(?![A-Za-z0-9_-])/;

/** Wide, so the key is never wrapped over two lines; a terminal that cannot be made so runs nothing. */
export const PTY_COLUMNS = 1000;

/** Terminal escape codes turned into spaces: Claude's screen moves the cursor between words. */
export function plainTerminalText(output: string): string {
  return output
    .replace(/\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)/g, ' ')
    .replace(/\u001b\[[0-9;?<>=]*[ -/]*[@-~]/g, ' ')
    .replace(/\u001b[@-_]/g, ' ');
}

/** The key in what the command printed, or null. */
export function findClaudeKey(output: string): string | null {
  const match = plainTerminalText(output).match(KEY);

  return match ? match[0] : null;
}

/** Whether Claude refused the code (Claude Code 2.1.352: "OAuth error: That code wasn't accepted"). */
export function refusedCode(output: string): boolean {
  return /OAuth\s+error|Press\s+Enter\s+to\s+retry/i.test(plainTerminalText(output));
}

/** How to run `claude setup-token` in a pseudo-terminal on `platform`, given whether `script` exists. */
export function ptyCommandFor(platform: NodeJS.Platform, hasScript: boolean): PtyCommand {
  if (!hasScript) return null;
  const inner = `stty cols ${PTY_COLUMNS} && exec claude setup-token`;
  if (platform === 'linux') return { command: 'script', args: ['-qfec', inner, '/dev/null'] };
  if (platform === 'darwin') return { command: 'script', args: ['-q', '/dev/null', 'sh', '-c', inner] };

  return null;
}

let detected: PtyCommand | undefined;

/** The pseudo-terminal command on this machine, detected once. */
export function ptyCommand(): PtyCommand {
  if (detected === undefined) {
    let hasScript = false;
    try {
      execFileSync('sh', ['-c', 'command -v script'], { stdio: 'ignore', timeout: 5000 });
      hasScript = true;
    } catch {
      hasScript = false;
    }
    detected = ptyCommandFor(process.platform, hasScript);
  }

  return detected;
}
