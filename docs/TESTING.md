# Testing

## Commands

```sh
pnpm lint
pnpm typecheck
pnpm test:worker
pnpm test:cli
pnpm test:agent
pnpm test:web
pnpm test:e2e
```

Run only the suites related to a change during development. `pnpm ci:check` reproduces the combined static validation
and integration suites when diagnosing CI. `pnpm test:e2e` builds the production application first and needs
Playwright's Chromium (`pnpm --filter @clayton/e2e exec playwright install chromium`).

Run these commands from PowerShell on Windows. The CLI shell scenarios require PowerShell 7 (`pwsh.exe` on `PATH`).

## Test boundaries

Every suite runs the production code paths through a real product boundary. `@clayton/test-support` starts the real
Worker and Durable Object in a local `workerd` with fresh storage, and runs `clayton share` as a real child process,
which starts the real background host with a real pseudo-terminal. Each scenario gets its own state directory, so its
own host, and stops that host when it ends.

- **Worker** (`packages/worker/tests`): enter through the production HTTP and WebSocket endpoints. Cover authorization,
  sharing links, devices, connection tickets, revocation and origin checks.
Integration suites run on Linux, macOS and Windows in CI with the Node version in `.nvmrc`, and the CLI and agent
suites also run on Node 22.19 on Linux, the oldest supported. Terminal scenarios run once per shell in `testShells`
from `@clayton/test-support`: `sh` and `bash` on Linux and macOS; Windows PowerShell 5.1, PowerShell 7 and the Command Prompt on
Windows. Scenarios whose subject is not the shell use the first one, `testShell`.

- **CLI** (`packages/cli/tests`): run `clayton share`, `attach`, `status`, `stop` and `revoke-all-access` as a person
  would, with `attach` in a real pseudo-terminal, and connect as a viewer with the same client library Clayton Web
  uses. Cover terminal sharing, snapshots for late joiners, the background host's lifecycle, and access ending.
- **Agent** (`packages/agent/tests`): save the helper exactly as an AI agent would, from the guide the relay serves,
  and use it against a real `clayton share`: join, type, wait for output, read the screen, and leave.
- **Web** (`packages/web/tests`): render the complete application in happy-dom at a URL, against a real relay, and
  assert what a person sees. Cover every page state that does not need real terminal rendering.
- **End-to-end** (`packages/e2e`): Playwright drives Chromium, at desktop and phone sizes, against the production build.
  Cover happy-path journeys only, such as opening a sharing link and typing into the terminal.

Follow [AGENTS.md](../AGENTS.md) for scenario rules: Given-When-Then names, no mocks, no real sleeps or polling, and
assertions on observable results. Each scenario owns the terminals, devices and links it creates.

Visual layout checks remain manual. Record manual verification results and screenshots in the pull request, not in the
repository.

## Release acceptance

Before publishing a CLI release, test the exact packed archive on the declared Linux, macOS and Windows versions and Node versions: install it, run
`clayton share` against a real deployment, join from a desktop browser and a phone, type into the terminal, reconnect
after a network interruption, and revoke all access.
