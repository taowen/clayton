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

## Manual browser testing on Windows

From the repository root in PowerShell 7, run:

```powershell
.\Start-Clayton.ps1
```

Open the one-time link printed by the script in your browser. The local computer opens with its own daemon and a
workspace containing `sample.txt`. The workspace lives under `.wrangler/clayton-manual-workspace` and keeps edits
between runs. If `sample.txt` is missing, the launcher creates it again.

If the link has expired or has already been used, keep the launcher running and use a second PowerShell window in the
repository root:

```powershell
.\Start-Clayton.ps1 -NewLink
```

Open the new one-time link from that terminal to connect to the same local workspace.

| Feature | What to do | What to expect |
| --- | --- | --- |
| Terminal input | Choose **New terminal** → **Command Prompt**, then run `type sample.txt`. | The terminal prints `Clayton manual test sample.` for the original sample. |
| Compose | Open **Compose**, enter `echo manual-compose-%OS%`, and send it. | The same terminal shows `manual-compose-Windows_NT`. |
| Files | Select **Windows Files** in the other pane and download `sample.txt`. Upload a separate text file and run `dir` in the terminal. | The downloaded content matches the sample. The uploaded file appears in both the Files pane and the shell. |
| Device files | Select a WSL distribution or Android device's **Files** entry. Open a writable folder and upload a sample file. | The file appears on the selected device and can be downloaded from the same pane. |
| Reconnect | Refresh the browser and select the same terminal again if needed. | The terminal shows its previous output. |
| Sharing and devices | Use **Share computer** and open the new link in a private window. In the original window, open the computer menu, choose **Devices with access**, and disconnect the new device. | The private window connects to the same computer, then loses access when disconnected. |

Press Ctrl+C in the launcher window to stop the local Worker and test daemon.

The Agent and Web integration suites can exercise file transfers through a real WSL distribution or authorized
Android device. Set `CLAYTON_TEST_WSL_DISTRIBUTION` or `CLAYTON_TEST_ANDROID_SERIAL` to the exact target before running
`pnpm test:agent` or `pnpm test:web`.
The scenarios create and remove their own temporary files under `/tmp` or `/sdcard/Download`, respectively.
On Windows, also set `CLAYTON_TEST_ADB_EXECUTABLE` to the SDK's `adb.exe` to verify that the terminal uses the live ADB
server after its temporary discovery client is removed.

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
