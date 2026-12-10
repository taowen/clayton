# Contributing to Clayton

This guide is for developing Clayton itself. To share a terminal, start with the [README](../README.md) and the
[usage guide](GUIDE.md). Use the [glossary](GLOSSARY.md) for Clayton's terminology, [AGENTS.md](../AGENTS.md) for
engineering rules and [TESTING.md](TESTING.md) for verification.

## Issues and pull requests

Pull requests can currently be opened only by repository collaborators with write access. Everyone else is welcome to
open an issue describing the problem or the outcome they need; the maintainers decide whether and how to implement it.

- Write issues, pull requests, commit messages and code comments in English.
- Format pull request titles as Conventional Commits: `<type>(<optional-scope>): <imperative summary>`, for example
  `feat(cli): share the terminal title` or `chore: update dependencies`.
- In issues, describe the problem, the expected behavior and the smallest reproduction. For feature requests, describe
  the user need and the desired outcome.
- In pull requests, explain the change, link related issues, and include the verification you actually ran and any
  limitations. Fill in the compatibility section for any change to an API, WebSocket frame, encrypted message, stored
  record or CLI state file.
- Compatibility is mandatory unless the human user or maintainer explicitly requires the particular breaking change.
  Follow [CODE_REVIEW.md](CODE_REVIEW.md).
- Report vulnerabilities privately as described in [SECURITY.md](../SECURITY.md), never in an issue.

## Local development

Install Git and the Node version in [.nvmrc](../.nvmrc). Initialize the pinned Orca sources and use Corepack to select
the pnpm version in [package.json](../package.json). These commands also run in PowerShell on Windows.

```sh
git submodule update --init --recursive --depth 1
corepack enable
pnpm install --frozen-lockfile
```

On Windows, start the browser application, Worker and CLI host for manual testing from PowerShell 7:

```powershell
.\Start-Clayton.ps1
```

Open the printed computer link and choose **New terminal**. See [the manual browser checklist](TESTING.md#manual-browser-testing-on-windows)
for what to check with the sample workspace. Press Ctrl+C in PowerShell to stop the local stack. Use `-Production` to
request a pairing link from the existing production relay with the built CLI. The launcher uses the CLI's default
pairing term. Choose the recipient's term in **Share computer**. The relay caps it at the sharing device's own
expiration. To test longer recipient terms, pair the browser using an explicit longer term with `clayton start`.

To run the browser application and Worker on their own, start Vite. The Worker and its Durable Object run in a local
`workerd` without Cloudflare credentials:

```sh
pnpm dev
```

In another terminal, share a shell with that local relay and open the printed link:

```sh
node packages/cli/src/cli/entrypoint.ts share --relay http://localhost:5173
```

Run `pnpm build` to build the browser application and Worker. Run `pnpm build:cli` to bundle the distributable CLI at
`packages/cli/dist/cli.js`. See [TESTING.md](TESTING.md) for the test commands.

### Orca history compatibility

Clayton bundles pinned Orca code for read-only history. The browser obtains files and SQLite rows through the shared
computer's encrypted file connection. Reuse Orca's decoders and views where their dependencies can be provided
through browser adapters. Codex history reads regular rollout JSONL files under the host's Codex sessions directory.

ZCode and Hermes use the CLI's generic SQLite snapshot capability. The CLI opens a regular database read-only and
backs up a consistent view of the main database and its committed WAL changes. The browser receives the snapshot
through its authorized, encrypted management connection and loads it in SQLite WebAssembly. Orca handles session
discovery, transcript projection, and pagination in the browser. The snapshot limit is 32 MiB, and the browser opens
Hermes stores in the standard installation directories and their named profiles. Older CLIs continue to support
history sources that use the existing file and SQLite interfaces.

The browser uses Orca's transcript window, scroll behavior, and disclosure state to display saved turns. It keeps the
last turn mounted so live file updates can resize it while a reader browses older turns. Orca selects each turn's
tool runs and the response that holds its controls. Clayton supplies saved turns and older-page requests.

Orca's transcript row controls spacing and places the file-change summary at the end of each saved turn. Its shared
message component renders prompts, assistant replies, reasoning, and grouped tool activity. Read-only slots carry no
live approval receipts, subagent controls, or pull request cards.

Clayton supplies the clipboard, browser-safe Markdown, and transcript viewport. Its notice adapter keeps archived
context summaries expandable. Stored image references use the encrypted file connection, and references without a
readable path retain an attachment label. Reopening a sender's session, rewinding, and forking require Orca's live
agent session.

Grouped tool activity uses Orca's tool-run component, including its header, inline diffs, task lists, and reasoning.
The browser adapter loads tool-read images through Clayton's encrypted file connection. Reopening a live Orca
browser tab requires the desktop runtime.

Importing Orca's full desktop message list through the browser bundler pulls in the desktop store and editor stack
(including TipTap), plus live-session sources for prompts and side chats. Clayton loads reusable transcript modules
through its browser adapter and has no Orca desktop session to supply to that entry point.

### Deploying

The repository's `wrangler.jsonc` describes only local development. A deployment keeps its own Wrangler configuration
(Worker name, account, `APP_ORIGIN`, rate-limit namespace) outside the repository and builds with it:

```sh
CLAYTON_WORKER_CONFIG=/path/to/wrangler.production.jsonc pnpm build
npx wrangler deploy
```

### Third-party licenses

Everything Clayton distributes carries the license texts of the third-party code inside it: the CLI package's
`THIRD-PARTY-NOTICES.txt`, the agent helper's `/doc/agent/THIRD-PARTY-NOTICES.txt`, and Clayton Web's
`/THIRD-PARTY-NOTICES.md`. Builds collect them and fail when a bundled package ships no license text. If a package's
npm tarball omits a license its repository carries, save that upstream license in `scripts/licenses/` and map the exact
package version to it in `scripts/third-party-notices.ts`; an update to that package then needs the same check again.

The CLI's only runtime dependency is the native PTY, `@lydell/node-pty`, pinned to an exact version: it ships prebuilt
binaries for each platform and runs no install script. Everything else is bundled.

### Agent documents

`pnpm agent:codegen` bundles `packages/agent` into one ES module and embeds it, with
`packages/worker/content/agent-guide.md`, in the guide the Worker serves at `/doc/agent.md`. Install, build, and the
Worker and agent test scripts run it; run it yourself after changing the helper or the guide. The OpenAPI and AsyncAPI
documents at `/doc/api/` are generated from the protocol schemas in `packages/client` at request time.

### Database migrations

The relay's Durable Object schema lives in `packages/worker/src/terminal-relay/schema/terminal-relay-do`. After changing
it, generate a migration with the pinned Drizzle CLI and commit the generated files:

```sh
pnpm db:generate:terminal-relay-do --name <what-changed>
```

## Before proposing a change

Run `pnpm lint`, `pnpm typecheck` and the test suites related to your change (see [TESTING.md](TESTING.md)). New
behavior starts with a failing acceptance scenario through a supported product boundary. Follow the
[Code of Conduct](../CODE_OF_CONDUCT.md); use [Support](../SUPPORT.md) to choose the right channel for questions.
