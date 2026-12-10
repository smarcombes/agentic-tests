import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('package and CLI help use agentic-tests', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.name, 'agentic-tests');
  assert.deepEqual(pkg.bin, { 'agentic-tests': 'dist/cli.js' });
  const cli = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
  for (const args of [['--help'], ['staging', '--help']]) {
    const output = execFileSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.match(output, /agentic-tests/);
    assert.doesNotMatch(output, /\bjudge\b/);
  }
});
