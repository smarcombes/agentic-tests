// Only the startup transaction is exclusive. No OS, browser or desktop settings change.
import {
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';

const messages = {
  CHROME_DISABLED: 'Local Chrome is disabled by the operator',
  CHROME_STARTING: 'Another local Chrome process is starting',
  CHROME_COOLDOWN: 'Local Chrome launches are paused after a host failure',
  CHROME_STATE_UNAVAILABLE: 'Unable to check local Chrome startup state',
  CHROME_PERMISSION_DENIED:
    'Operating system denied the isolated local Chrome process',
  CHROME_NOT_FOUND: 'Local Google Chrome executable was not found',
  CHROME_STARTUP_ABORTED: 'Local Chrome process exited during startup',
  CHROME_LAUNCH_FAILED: 'Could not start the isolated local Chrome process',
  CHROME_DISCONNECTED: 'Local Chrome disconnected during the journey',
  CHROME_PAGE_CRASHED: 'Local Chrome page crashed during the journey',
} as const;
export type ChromeCode = keyof typeof messages;
export class ChromeError extends Error {
  constructor(public readonly code: ChromeCode) {
    super(messages[code]);
  }
}
export function launchFailure(error: unknown): ChromeError {
  const text = String(error);
  // A SIGABRT is an observation about the browser, not a diagnosis of the OS.
  if (
    /process did exit[^\r\n]*(?:SIG[A-Z]+|exitCode=\d+)|\bsignal[=: ]+SIG(?:ABRT|SEGV|KILL|BUS|ILL)\b/i.test(
      text,
    )
  )
    return new ChromeError('CHROME_STARTUP_ABORTED');
  if (
    /executable (?:doesn't|does not) exist|distribution ['"]?chrome['"]? is not found|spawn [^\r\n]+ ENOENT/i.test(
      text,
    )
  )
    return new ChromeError('CHROME_NOT_FOUND');
  // Playwright may report EPERM while cleaning up *after* Chrome failed. Only
  // match a concrete spawn/sandbox denial, never a generic EPERM in the log.
  if (
    /\bspawn\b[^\r\n]*(?:EACCES|EPERM)|bootstrap_check_in[^\r\n]*(?:denied|not permitted)|no usable sandbox|failed to move to new namespace[^\r\n]*(?:denied|not permitted)/i.test(
      text,
    )
  )
    return new ChromeError('CHROME_PERMISSION_DENIED');
  return new ChromeError('CHROME_LAUNCH_FAILED');
}
export const cooldownMs = 15 * 60_000;
const absent = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';
interface Owner {
  pid: number;
  token: string;
}
function isOwnerLive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}
export interface GuardOptions {
  directory?: string;
  now?: () => number;
}
export function guard(options: GuardOptions = {}) {
  const dir =
    options.directory ??
    process.env.AGENTIC_TESTS_CHROME_STATE_DIR ??
    join(homedir(), '.agentic-tests', 'chrome');
  const now = options.now ?? Date.now;
  const state = join(dir, 'cooldown.json');
  function enabled() {
    if (process.env.AGENTIC_TESTS_DISABLE_CHROME === '1')
      throw new ChromeError('CHROME_DISABLED');
    if (!isAbsolute(dir)) throw new ChromeError('CHROME_STATE_UNAVAILABLE');
  }
  function cooldown() {
    let raw: string;
    try {
      raw = readFileSync(state, 'utf8');
    } catch (e) {
      if (absent(e)) return;
      throw e;
    }
    const v: unknown = JSON.parse(raw);
    if (
      !v ||
      typeof v !== 'object' ||
      !('until' in v) ||
      !Number.isSafeInteger(v.until)
    )
      throw Error('invalid state');
    if (Number(v.until) > now()) throw new ChromeError('CHROME_COOLDOWN');
  }
  function record() {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = join(dir, '.cooldown-' + randomUUID());
      writeFileSync(tmp, JSON.stringify({ until: now() + cooldownMs }), {
        flag: 'wx',
        mode: 0o600,
      });
      try {
        renameSync(tmp, state);
      } finally {
        try {
          unlinkSync(tmp);
        } catch {}
      }
    } catch {
      throw new ChromeError('CHROME_STATE_UNAVAILABLE');
    }
  }
  // Publish a complete owner record in a single link, so a killed process
  // cannot leave an empty lock. Only a definitely dead owner's slot is skipped.
  // An old process can never unlink a successor's lock. Orphan records are tiny
  // and created only if the CLI itself is killed during the launch transaction.
  function acquire() {
    enabled();
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      cooldown();
      const token = randomUUID(),
        temp = join(dir, '.owner-' + token);
      writeFileSync(temp, JSON.stringify({ pid: process.pid, token }), {
        flag: 'wx',
        mode: 0o600,
      });
      try {
        for (let slot = 0; slot < 64; slot++) {
          const file = join(dir, 'starting-' + slot + '.json');
          try {
            linkSync(temp, file);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
            let owner: Owner;
            try {
              owner = JSON.parse(readFileSync(file, 'utf8'));
            } catch (f) {
              if (absent(f)) {
                slot--;
                continue;
              }
              throw f;
            }
            if (
              !Number.isSafeInteger(owner.pid) ||
              owner.pid < 1 ||
              typeof owner.token !== 'string'
            )
              throw Error('invalid owner');
            if (isOwnerLive(owner.pid))
              throw new ChromeError('CHROME_STARTING');
            continue;
          }
          let done = false;
          const release = () => {
            if (!done) {
              done = true;
              try {
                unlinkSync(file);
              } catch (e) {
                if (!absent(e))
                  throw new ChromeError('CHROME_STATE_UNAVAILABLE');
              }
            }
          };
          try {
            cooldown();
          } catch (e) {
            release();
            throw e;
          }
          return release;
        }
        throw Error('too many stale locks');
      } finally {
        unlinkSync(temp);
      }
    } catch (e) {
      if (e instanceof ChromeError) throw e;
      throw new ChromeError('CHROME_STATE_UNAVAILABLE');
    }
  }
  async function waitForTurn(signal: AbortSignal) {
    const until = Date.now() + 35000;
    for (;;) {
      signal.throwIfAborted();
      try {
        return acquire();
      } catch (e) {
        if (
          !(e instanceof ChromeError) ||
          e.code !== 'CHROME_STARTING' ||
          Date.now() >= until
        )
          throw e;
      }
      await wait(125, undefined, { signal });
    }
  }
  return { enabled, acquire, record, waitForTurn };
}
