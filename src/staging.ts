import { chromium, type Browser, type Page } from 'playwright-core';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  writeFile,
} from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import {
  ChromeError,
  guard,
  launchFailure,
  type ChromeCode,
  type GuardOptions,
} from './chrome-guard.js';

const selector = z.string().trim().min(1).max(400);
const text = z.string().min(1).max(2048);
const steps = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('click'),
      selector,
      value: z.literal('').optional(),
    })
    .strict(),
  z
    .object({ op: z.literal('fill'), selector, value: z.string().max(2048) })
    .strict(),
  z.object({ op: z.literal('expect'), selector, value: text }).strict(),
  z.object({ op: z.literal('reload') }).strict(),
]);
export const stagingPlan = z
  .object({
    version: z.literal(1),
    id: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
    steps: z.array(steps).min(1).max(60),
  })
  .strict()
  .refine((v) => v.steps.at(-1)?.op === 'expect', {
    message: 'End with a visible assertion',
  });
export type Plan = z.infer<typeof stagingPlan>;
const session = z
  .object({
    name: z.string().regex(/^[A-Za-z0-9_\-]{1,128}$/),
    value: z.string().min(1).max(8192),
  })
  .strict();
export type Session = z.infer<typeof session>;
export function parseSession(raw: string) {
  return session.parse(JSON.parse(raw));
}
export function normalizeOrigin(input: string) {
  const u = new URL(input);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    u.pathname !== '/' ||
    (u.protocol !== 'https:' && !(u.protocol === 'http:' && local))
  )
    throw Error('Supply an exact HTTPS staging origin');
  return u.origin;
}
export async function planFrom(root: string, file: string) {
  const base = await realpath(root),
    resolved = await realpath(path.resolve(base, file));
  if (!resolved.startsWith(base + path.sep))
    throw Error('Plan outside the repository');
  const raw = await readFile(resolved);
  if (raw.length > 1024 * 1024) throw Error('Plan too large');
  return stagingPlan.parse(JSON.parse(raw.toString()));
}
const size = z.number().int().min(240).max(3000);
const screen = z.object({ width: size, height: size }).strict();
export function parseViewport(text: string) {
  const match = /^(\d{3,4})x(\d{3,4})$/.exec(text);
  if (!match) throw Error('Expected viewport as WIDTHxHEIGHT');
  return screen.parse({ width: Number(match[1]), height: Number(match[2]) });
}
export const stepTimeout = z.number().int().min(1000).max(60000);
export interface Settings {
  stepTimeoutMs?: number;
  viewport?: z.infer<typeof screen>;
  root: string;
  origin: string;
  sha?: string;
  local?: boolean;
  plan: Plan;
  headed?: boolean;
  screenshots?: boolean;
  cookie?: Session;
  signal?: AbortSignal;
}
class VerdictError extends Error {
  constructor(
    public verdict: 'failed' | 'error',
    message: string,
  ) {
    super(message);
  }
}
const fail = (msg: string) => {
  throw new VerdictError('failed', msg);
};
async function version(origin: string, sha: string, signal: AbortSignal) {
  const r = await fetch(origin + '/lsf-version.txt', {
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  if (!r.ok || (await r.text()).trim() !== sha)
    throw new VerdictError('error', 'Staging revision mismatch');
}
export async function staging(
  input: Settings,
  host: GuardOptions & { launch?: typeof chromium.launch } = {},
) {
  const policy = guard(host);
  const { sha, root } = input,
    origin = normalizeOrigin(input.origin),
    plan = stagingPlan.parse(input.plan),
    requested = screen.parse(input.viewport ?? { width: 1280, height: 720 }),
    actionTimeout = stepTimeout.parse(input.stepTimeoutMs ?? 7500);
  if (
    input.local &&
    (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname) ||
      input.cookie ||
      sha)
  )
    throw Error(
      'Local development runs require loopback without credentials or a claimed revision',
    );
  if (!input.local && (!sha || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)))
    throw Error('Expected full Git SHA');
  const stop = AbortSignal.timeout(180000);
  const signal = input.signal ? AbortSignal.any([input.signal, stop]) : stop;
  const rows: {
    index: number;
    op: string;
    status: 'passed' | 'failed' | 'error';
  }[] = [];
  const artifacts: { kind: string; path: string; sha256: string }[] = [];
  let viewport:
    | {
        width: number;
        height: number;
        clientWidth: number;
        scrollWidth: number;
        horizontalOverflow: boolean;
      }
    | undefined;
  let browser: Browser | undefined,
    page: Page | undefined,
    status: 'passed' | 'failed' | 'error' = 'error',
    reason: string | undefined,
    blocked = false;
  let code: ChromeCode | undefined,
    fault: ChromeError | undefined,
    closing = false,
    release: (() => void) | undefined;
  let closed: Promise<void> | undefined;
  const close = () => {
    closing = true;
    if (browser && !closed) closed = browser.close().catch(() => {});
  };
  const crash = (c: ChromeCode) => {
    if (!closing && !signal.aborted && !fault) fault = new ChromeError(c);
  };
  const healthy = () => {
    signal.throwIfAborted();
    if (fault) throw fault;
  };
  signal.addEventListener('abort', close, { once: true });
  // The target marker is checked before sending any browser authentication.
  try {
    policy.enabled();
    signal.throwIfAborted();
    if (sha) await version(origin, sha, signal);
    signal.throwIfAborted();
    const executablePath = process.env.JUDGE_CHROME_PATH;
    if (executablePath && !path.isAbsolute(executablePath))
      throw new VerdictError('error', 'JUDGE_CHROME_PATH must be absolute');
    release = await policy.waitForTurn(signal);
    healthy();
    const launch = host.launch ?? chromium.launch.bind(chromium);
    browser = await launch({
      ...(executablePath ? { executablePath } : { channel: 'chrome' }),
      headless: !input.headed,
      chromiumSandbox: true,
      timeout: 30000,
      args: [
        '--disable-background-networking',
        '--disable-sync',
        '--disable-breakpad',
        '--disable-component-update',
      ],
    }).catch((e: unknown) => {
      throw launchFailure(e);
    });
    browser.on('disconnected', () => crash('CHROME_DISCONNECTED'));
    if (!browser.isConnected()) crash('CHROME_DISCONNECTED');
    healthy();
    const ctx = await browser.newContext({
      serviceWorkers: 'block',
      acceptDownloads: false,
      viewport: requested,
    });
    ctx.setDefaultTimeout(actionTimeout);
    // Block foreign requests, including redirect hops. Serve the inspected response exactly once.
    await ctx.route('**/*', async (r) => {
      try {
        const url = new URL(r.request().url());
        if (url.origin !== origin || url.username || url.password) {
          blocked = true;
          await r.abort();
          return;
        }
        const res = await r.fetch({ maxRedirects: 0, timeout: 10000 });
        const dest = res.headers().location;
        if (
          res.status() >= 300 &&
          res.status() < 400 &&
          dest &&
          new URL(dest, url).origin !== origin
        ) {
          blocked = true;
          await r.abort();
          return;
        }
        await r.fulfill({ response: res });
      } catch {
        await r.abort().catch(() => {});
      }
    });
    await ctx.routeWebSocket('**/*', (ws) => {
      blocked = true;
      ws.close();
    });
    if (input.cookie) {
      if (!origin.startsWith('https://'))
        throw Error('Session authentication requires HTTPS');
      const cookie = session.parse(input.cookie);
      await ctx.addCookies([
        {
          ...cookie,
          url: origin + '/',
          secure: true,
          httpOnly: true,
          sameSite: 'Strict',
        },
      ]);
    }
    page = await ctx.newPage();
    page.on('crash', () => crash('CHROME_PAGE_CRASHED'));
    healthy();
    release();
    release = undefined;
    ctx.on('page', (p) => {
      if (p !== page) {
        blocked = true;
        void p.close().catch(() => {});
      }
    });
    const navigation = await page.goto(origin + '/', {
      waitUntil: 'domcontentloaded',
      timeout: 20000,
    });
    healthy();
    if (!navigation?.ok() || blocked || new URL(page.url()).origin !== origin)
      throw Error('Could not open staging');
    for (const [index, s] of plan.steps.entries()) {
      signal.throwIfAborted();
      try {
        if (s.op === 'reload') {
          await page.reload({ waitUntil: 'domcontentloaded' });
        } else {
          const l = page.locator(s.selector);
          if (s.op === 'click') await l.click();
          if (s.op === 'fill') await l.fill(s.value);
          if (s.op === 'expect') {
            await l.waitFor({ state: 'visible' });
            const until = Date.now() + 5000;
            while (!(await l.innerText()).includes(s.value)) {
              if (Date.now() > until) fail('Expected text not visible');
              signal.throwIfAborted();
              await new Promise((resolve) => setTimeout(resolve, 100));
            }
          }
        }
        healthy();
        if (blocked || new URL(page.url()).origin !== origin)
          throw new VerdictError(
            'error',
            'Origin or popup policy rejected the journey',
          );
        rows.push({ index: index + 1, op: s.op, status: 'passed' });
      } catch (e) {
        if (!browser.isConnected()) crash('CHROME_DISCONNECTED');
        if (fault || signal.aborted) {
          rows.push({ index: index + 1, op: s.op, status: 'error' });
          healthy();
        }
        const outcome =
          signal.aborted || blocked
            ? 'error'
            : e instanceof VerdictError
              ? e.verdict
              : 'failed';
        rows.push({ index: index + 1, op: s.op, status: outcome });
        throw new VerdictError(
          outcome,
          blocked
            ? 'Origin policy denied'
            : 'Step ' + (index + 1) + ' did not complete',
        );
      }
    }
    viewport = await page.evaluate(() => {
      const root = document.documentElement;
      return {
        width: window.innerWidth,
        height: window.innerHeight,
        clientWidth: root.clientWidth,
        scrollWidth: root.scrollWidth,
        horizontalOverflow: root.scrollWidth > root.clientWidth,
      };
    });
    if (
      viewport.width !== requested.width ||
      viewport.height !== requested.height
    )
      throw new VerdictError('error', 'Page viewport differs from request');
    if (sha) await version(origin, sha, signal);
    healthy();
    if (blocked) throw new VerdictError('error', 'Origin policy denied');
    status = 'passed';
  } catch (e) {
    if (browser && !browser.isConnected()) crash('CHROME_DISCONNECTED');
    const issue = fault ?? e;
    if (!signal.aborted && issue instanceof ChromeError) fault = issue;
    status =
      !signal.aborted && issue instanceof VerdictError
        ? issue.verdict
        : 'error';
    reason = signal.aborted
      ? 'Interrupted or timed out'
      : issue instanceof VerdictError
        ? issue.message
        : 'Local Chrome or test site unavailable';
  } finally {
    try {
      // Screenshots are explicit opt-in and disabled during credentialed sessions.
      if (
        input.screenshots &&
        !input.cookie &&
        page &&
        !signal.aborted &&
        !fault
      ) {
        const parent = path.join(root, '.judge', 'artifacts');
        await mkdir(parent, { recursive: true, mode: 0o700 });
        if (
          !(await realpath(parent)).startsWith(
            (await realpath(root)) + path.sep,
          )
        )
          throw Error('Artifact destination outside workspace');
        const dir = await mkdtemp(path.join(parent, 'run-')),
          file = path.join(dir, 'final.png');
        const image = await page.screenshot({
          timeout: 4000,
          mask: [page.locator('input,textarea,[contenteditable]')],
        });
        await writeFile(file, image, { mode: 0o600 });
        artifacts.push({
          kind: 'screenshot',
          path: path.relative(root, file),
          sha256: createHash('sha256').update(image).digest('hex'),
        });
      }
    } catch {
      status = 'error';
      reason = 'Evidence collection failed';
    }
    // Never call a host failure a product assertion or mask the crash by trying
    // to capture evidence from its dead page. Do not penalize intentional closes.
    if (!signal.aborted && fault) {
      status = 'error';
      reason = fault.message;
      code = fault.code;
      if (
        [
          'CHROME_STARTUP_ABORTED',
          'CHROME_DISCONNECTED',
          'CHROME_PERMISSION_DENIED',
          'CHROME_NOT_FOUND',
          'CHROME_LAUNCH_FAILED',
        ].includes(code)
      ) {
        try {
          policy.record();
        } catch {
          code = 'CHROME_STATE_UNAVAILABLE';
          reason = new ChromeError(code).message;
        }
      }
    } else if (signal.aborted) {
      status = 'error';
      reason = 'Interrupted or timed out';
    }
    close();
    await closed;
    try {
      release?.();
    } catch {
      if (!code && !signal.aborted) {
        status = 'error';
        code = 'CHROME_STATE_UNAVAILABLE';
        reason = new ChromeError(code).message;
      }
    }
    signal.removeEventListener('abort', close);
  }
  return {
    version: 1,
    id: plan.id,
    status,
    origin,
    sha: sha ?? null,
    revisionVerified: Boolean(sha) && status === 'passed',
    viewport,
    reason,
    ...(code ? { code } : {}),
    evidence: artifacts,
    steps: rows,
  };
}
