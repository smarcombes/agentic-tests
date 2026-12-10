# Judge

Judge adds natural-language checks to any Git project, including Next.js apps.
Write assertions such as “Every private API route checks the session before reading
user data” or “The documented endpoints match the implementation.” Judge launches
a Claude agent for each assertion and reports PASS, FAIL or ERROR with details.

The default `run` command reviews source files without a browser or shell. The dedicated
`staging` command verifies deployed browser journeys. Keep Vitest, Jest or other executable tests alongside it.

## Requirements

- Node.js 22 or newer, Git, and pnpm (or npm).
- A target Git repository with at least one commit.
- For live reviews: an Anthropic API key, or a compatible authenticated local Claude
  installation. No credentials are required to add or list tests.

## Installation

The npm package name is `judge`. Until the first release is published, install
from source (see [Working on Judge](#working-on-judge)). After publication:

```sh
npm install --save-dev judge
npx judge init
npx judge list
```

`judge init` creates a sample
`project.llm-test.json` and adds `.judge/` to `.gitignore`. It refuses to overwrite an
existing sample file. You can edit the JSON directly or use `add`.

You can also use `node /absolute/path/to/judge/dist/cli.js` without installing Judge
in the target project. Pass `--repo /absolute/path/to/project` when outside its root.

## Add your first test

For a project with a `src` directory:

```sh
pnpm exec judge add --id auth --model sonnet --path src \
  --check "Every private API route checks the session before accessing user data." \
  --check "API error responses never expose credentials or secrets."
```

Each `--check` becomes a separate agent review. `add` appends to
`project.llm-test.json`, preserving existing tests and rejecting duplicate IDs.
Use `--file tests/auth.llm-test.json` for another file; its parent must already exist.
All scope paths are literal files/directories relative to the repository root.
They must exist; globs are not supported.

To compare documentation and implementation:

```sh
pnpm exec judge add --id docs-sync --type sync --path docs --path src \
  --check "Documented endpoints, request parameters and response formats match the implementation in both directions."
```

`sync` requires at least two paths. Replace these example directories with your own.

## List and run

```sh
pnpm exec judge list
pnpm exec judge run
pnpm exec judge run --full
pnpm exec judge run --json
pnpm exec judge list --repo /absolute/path/to/another-project
```

`run` is the default command. `--full` forces fresh reviews. `--json` produces a
machine-readable report for `run`, a list for `list`, or a confirmation for `add`.
All commands accept `--repo`. Use `--help` for syntax. Run executes all discovered
tests sequentially; there is no individual-test filter in this version.

## JSON test files

Judge discovers tracked and non-ignored untracked `*.llm-test.json` files recursively:

```json
{
  "version": 1,
  "defaults": { "model": "sonnet", "maxTurns": 30 },
  "tests": [
    {
      "id": "auth",
      "type": "checklist",
      "paths": ["src"],
      "checklist": ["Every private route verifies the session on the server."]
    },
    {
      "id": "docs-sync",
      "type": "sync",
      "model": "opus",
      "paths": ["docs", "src"],
      "checklist": ["The documented API matches the implementation in both directions."]
    }
  ]
}
```

IDs must be unique within each file. Omit `paths` on a checklist to review the whole
repository. Model strings are passed to Claude; availability depends on your account.

Optional root-level `judge.config.json`:

```json
{
  "model": "sonnet",
  "auth": "auto",
  "maxTurns": 30,
  "timeoutMs": 180000,
  "maxBudgetUsd": 1
}
```

Defaults apply in this order: built-in → global config → file defaults → test.
`--auth` overrides the configured auth mode. Budget and timeout apply per checklist
item, not to the entire suite. There is no default USD budget limit.

## Authentication

`auto` first probes the local `claude auth status --json`. If it detects a claude.ai
session, it prefers local authentication; otherwise it requires `ANTHROPIC_API_KEY`.
Once a local review starts, an error does not silently retry with a billable API key.

```sh
# Existing local Claude installation:
claude auth login
pnpm exec judge run --auth local

# Alternatively, set ANTHROPIC_API_KEY in your shell or CI secret settings:
pnpm exec judge run --auth api
```

Judge does not load `.env` files itself or implement a login flow. Live authentication
has not been validated in this workspace; verify it on your authenticated machine.

Anthropic's documentation states that third-party products need prior approval to
offer claude.ai login/rate limits through the Agent SDK. The local option is intended
for this personal setup; it is not a claim that distribution is approved. Use API
authentication for distribution unless approved by Anthropic. See the
[Agent SDK documentation](https://code.claude.com/docs/en/agent-sdk/overview).

## Integrate with ordinary tests

Merge these scripts into your project's `package.json`:

```json
{
  "scripts": {
    "test": "vitest run && judge",
    "test:judge": "judge"
  }
}
```

Use your existing runner instead of Vitest if needed. `&&` runs Judge only after the
ordinary tests pass. Judge never rewrites your test scripts.

## Results and incremental reviews

An illustrative failure:

```text
FAIL auth[1] (full) — A private route reads user data without a session check.
  src/app/api/profile/route.ts:12: Missing session validation
  Expected: Reject unauthenticated requests before querying the database
  Actual: The handler queries the profile immediately
```

| Result | Meaning | Exit code |
| --- | --- | --- |
| PASS | Agent found sufficient evidence | 0 if every item passes |
| FAIL | Assertion contradicted, with expected/actual details | 1 |
| ERROR | Review could not establish a verdict or execution failed | 2, takes priority |

Judge saves the last completed report in `.judge/report.json` and per-item history
in `.judge/state.json`. Keep `.judge/` ignored, including when using `add` without
`init`. Unchanged content reuses both passes and failures. Errors are retried.
When a previous review was on a clean ancestor commit, Judge supplies the diff and
prior findings to the agent. Changed dirty baselines trigger a full review.
Changes outside your selected paths also invalidate the cache to cover dependencies.
Ignored files are outside the cache guarantees. Use `--full` whenever you need a
fresh assessment, including after a provider model-alias update.

## Troubleshooting

- **No tests found:** check the filename suffix and Git ignore rules.
- **Not a repository root / no HEAD:** select the root with `--repo`; create the first commit.
- **Invalid scope:** use existing repository-relative files or directories.
- **Missing credentials:** select an auth mode explicitly; check your local login or exported API key.
- **Invalid state:** delete `.judge/state.json` to rebuild the disposable cache. `--full` does not repair malformed JSON.
- **Run lock left behind:** after confirming no Judge process is active, remove `.judge/run.lock`.
- **Interrupted add:** after checking no add is active, remove the target's `.lock` and inspect/remove its `.tmp` file before retrying.
- **Runtime proof required:** use an executable test runner; this version only reads code.

LLM reviews are probabilistic. Read tools are not an OS sandbox. Selected repository
content is sent to Claude for evaluation. There are no shell, write, browser or MCP
tools configured by Judge.

## Working on Judge

```sh
git clone https://github.com/smarcombes/judge.git
cd judge
npm ci
npm test
```

Use npm for development; commit `package-lock.json` when dependencies change.
`npm test` performs a clean TypeScript build before running the tests, including
CLI integration tests. Tests use temporary Git repositories and injected agents;
they make no provider calls and require no credentials. CI tests Node.js 22, 24,
and 26 with cached npm downloads and lockfile-based installs.

- `npm run build`: clean and compile to `dist/`.
- `npm run check`: type-check source without emitting files.
- `npm pack --dry-run`: rebuild and inspect the npm package contents.

To use a local build in another project:

```sh
npm install --save-dev /absolute/path/to/judge
npx judge init
```

Build first with `npm run build` (or `npm test`). Generated output, dependencies,
credentials, and Judge's local state are excluded from Git. The npm package
includes only compiled output, package metadata, README, and license.

Contributions are welcome via issues and pull requests. Include a regression test
for behavior changes and run `npm test` before submitting.

## Publishing

Maintainers: confirm ownership of the `judge` name on npm before the first release.
Run `npm ci`, `npm test`, and `npm pack --dry-run` before `npm publish`.
The `prepack` hook always builds fresh output. Publishing is manual; CI never
publishes or needs npm or Anthropic credentials.

## License

[MIT](LICENSE) © 2026 Severin MARCOMBES. Third-party dependencies retain their own
licenses; the Claude Agent SDK and service are subject to Anthropic's terms.

## Stage a browser journey

Judge's original `run` command still evaluates source assertions. Use `staging` for executable browser acceptance checks. The target is a **dedicated disposable staging host** chosen by the supervisor. Never pass a customer or production domain, personal cookies, or a live user's credentials. The origin and expected Git SHA come separately from the checked-out suite.

```sh
npx playwright-core install chromium
node dist/cli.js staging --repo /path/to/product --file test/staging/plan.json \
  --origin https://your-staging.example --sha "$PRODUCT_SHA" --json
```

Serve the exact public SHA from `/lsf-version.txt`. A fresh, sandboxed Chromium context checks the marker before supplying credentials and after completing the journey. Add `--headed` to watch; Linux without a display can use `xvfb-run -a`. Set `JUDGE_CHROMIUM_PATH` when using a compatible installed executable. Chromium's OS sandbox stays enabled. No personal profile or remote-debugging connection is used.

```json
{"version":1,"id":"counter","steps":[
  {"op":"expect","selector":"h1","value":"Counter"},
  {"op":"click","selector":"#increase"},
  {"op":"expect","selector":"output","value":"1"},
  {"op":"reload"},
  {"op":"expect","selector":"output","value":"1"}
]}
```

The journey starts at `/`. Supported steps are `fill`, `click`, `reload`, and `expect` (visible element containing text). End with an assertion. Use stable locators. The suite cannot execute shell or browser JavaScript or choose the origin. Off-origin requests/redirects, popups and WebSockets are blocked. The runner is for same-origin test sites; self-host necessary assets. Network isolation at the VM level remains necessary when testing untrusted application code. Limit 60 steps and 180 seconds per journey.

Use `--session-stdin` to read a freshly minted **staging-only** session cookie as JSON with exactly `name` and `value` from a pipe. Judge restricts it to the supplied HTTPS host, HttpOnly, SameSite Strict and a fresh context. The supervising application must issue and revoke the ephemeral account/token. Judge never signs in as a real user, prints the cookie, or requests a production account. Pass neither credentials nor session storage in the plan or argv. Credentialed runs never produce screen captures. Screenshots from synthetic, unauthenticated runs require `--screenshots` and are stored under the local private `.judge/artifacts` directory. Do not retain screenshots of private data.

Exit 0 means every assertion passed, 1 means a functional assertion failed and 2 means invalid input, wrong version, policy/runner failure, or interruption. JSON results carry the origin, expected SHA, ordered step statuses and evidence paths plus hashes. Old cache entries cannot satisfy staging checks.

### Optional disposable desktop

Build the isolated Linux image with `docker build -f qa/desktop/Dockerfile -t judge-isolated .`. Start an ephemeral container without host networking, host display sockets, personal directories, Docker socket or host devices. Mount only the synthetic suite files read-only, preferably on a network restricted to the staging origin. Run it with the platform's supported **non-root, sandboxed Chromium** policy. The entrypoint creates a private Xvfb display and launches Judge as an unprivileged user. The desktop capability adds typed `{"op":"desktop-click","x":120,"y":150}` and `{"op":"desktop-key","key":"Tab"}` actions for controlled native interactions. Allowed keys are Tab, Return, Escape, Up, Down and space. Native steps must end in a verifiable browser assertion. Production desktop automation, shell injection and disclosure of host clipboard are outside this capability. Closing the container discards the desktop.

### Verification

Run `npm test` for compatibility and guardrail tests. Run `npm run test:browser` with a supported local Chromium for a real fixture that exercises clicks, persistent state, target mismatch, off-origin denial and an intentional failure. Set `JUDGE_TEST_HEADED=1` under a display to run the happy path in both modes.

The native fixture in `scripts/desktop-smoke.mjs` opens an X11 confirmation dialog that cannot be accepted by a DOM click. In the isolated QA image, the desktop driver presses Return and the browser confirms the result. It requires the same isolated Xvfb setup as the desktop entrypoint.

For the credential path, `scripts/session-smoke.mjs` checks an HTTPS fixture using a short-lived synthetic cookie. It asserts rejection before login, a visible protected view after injection, and rejection after revocation. Run inside a disposable test VM with `JUDGE_FIXTURE_TLS_KEY` and `JUDGE_FIXTURE_TLS_CERT` pointing to a certificate for 127.0.0.1. Trust its fixture CA in that VM's Node and browser stores only. No account or CA changes are needed on your personal computer.
