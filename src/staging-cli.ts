import { parseArgs } from 'node:util';
import { realpath } from 'node:fs/promises';
import { staging, planFrom, parseSession, parseViewport } from './staging.js';

export async function stagingCommand(args: string[]) {
  const { values: v } = parseArgs({
    args,
    options: {
      help: { type: 'boolean' },
      json: { type: 'boolean' },
      repo: { type: 'string' },
      file: { type: 'string' },
      origin: { type: 'string' },
      sha: { type: 'string' },
      headed: { type: 'boolean' },
      viewport: { type: 'string' },
      'step-timeout-ms': { type: 'string' },
      local: { type: 'boolean' },
      screenshots: { type: 'boolean' },
      'session-stdin': { type: 'boolean' },
    },
  });
  if (v.help) {
    console.log(
      'agentic-tests staging --file plan.json --origin https://your-staging (--sha <full-git-sha> | --local) [--repo path] [--headed] [--viewport WIDTHxHEIGHT] [--step-timeout-ms 1000..60000] [--session-stdin] [--screenshots] [--json]',
    );
    return 0;
  }
  const controller = new AbortController(),
    cancel = () => controller.abort();
  process.once('SIGINT', cancel);
  process.once('SIGTERM', cancel);
  try {
    if (!v.file || !v.origin || (!v.sha && !v.local) || (v.local && (v.sha || v['session-stdin'])))
      throw Error('Missing required staging arguments');
    const root = await realpath(v.repo ?? process.cwd());
    let cookie;
    if (v['session-stdin']) {
      if (process.stdin.isTTY)
        throw Error('Pipe an ephemeral session; never type credentials');
      let raw = '';
      for await (const chunk of process.stdin) {
        raw += chunk;
        if (raw.length > 10000) throw Error('Session too large');
      }
      cookie = parseSession(raw);
    }
    const report = await staging({
      root,
      origin: v.origin,
      sha: v.sha,
      plan: await planFrom(root, v.file),
      headed: v.headed,
      stepTimeoutMs: v['step-timeout-ms'] === undefined ? undefined : Number(v['step-timeout-ms']),
      viewport: v.viewport === undefined ? undefined : parseViewport(v.viewport),
      local: v.local,
      screenshots: v.screenshots,
      cookie,
      signal: controller.signal,
    });
    console.log(
      v.json
        ? JSON.stringify(report)
        : report.status.toUpperCase() +
            ' ' +
            report.id +
            ' (' +
            report.steps.length +
            ' steps)' +
            (report.reason ? ' — ' + report.reason : ''),
    );
    return report.status === 'passed' ? 0 : report.status === 'failed' ? 1 : 2;
  } catch {
    const error = {
      version: 1,
      status: 'error',
      reason: 'Invalid staging arguments, plan or session',
      evidence: [],
      steps: [],
    };
    console.log(v.json ? JSON.stringify(error) : error.reason);
    return 2;
  } finally {
    process.removeListener('SIGINT', cancel);
    process.removeListener('SIGTERM', cancel);
  }
}
