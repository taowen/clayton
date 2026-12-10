# Use a shared Clayton computer

A computer invitation lets you list its terminal profiles, open running terminals, and start new ones. Programs run
on the person's computer with their operating-system permissions. Work only on the task they authorized.

The sharing link, its fragment, and the access you get from it are secrets. Never print, log, commit, or forward
them. The fragment holds the terminal's encryption secret; it stays on your machine and is never sent to Clayton.

## Get the helper

Use Node.js 22.19 or later. Make a private working directory (for example with mode `0700`), download
[`clayton-agent.mjs`](./agent/clayton-agent.mjs) into it (the address is relative to this document), and check the
download before using it: it is {{AGENT_HELPER_BYTES}} bytes with SHA-256 `{{AGENT_HELPER_SHA256}}`. Run this check
in that directory:

```js
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
const digest = createHash("sha256").update(readFileSync("clayton-agent.mjs")).digest("hex");
if (digest !== "{{AGENT_HELPER_SHA256}}") throw new Error("Incomplete or altered download; fetch it again.");
```

The helper is the same encrypted protocol implementation Clayton's browser application uses, bundled into one file.
It needs no package installation and talks only to the Clayton origin in the link. Its third-party licenses are in
[`THIRD-PARTY-NOTICES.txt`](./agent/THIRD-PARTY-NOTICES.txt). Keep your own scripts in the same
directory so `import ... from "./clayton-agent.mjs"` finds it.

## Open the computer and use its terminals

For a `/computer/…` link, open it once in a Node process. Keep the computer connection open while working. Pick a
profile from `computer.list().profiles` to start a terminal, or a terminal ID from `computer.list().terminals` to
connect to a running program. Separate terminal connections can work in parallel.

```js
import { openComputer } from "./clayton-agent.mjs";

await using computer = await openComputer({ link, label: "My agent" });
const { profiles, terminals } = computer.list();
const first = terminals[0];
if (first) {
    await using terminal = await computer.openTerminal(first.id);
    const { screen } = await terminal.interact();
    console.log(screen.lines.join("\n"));
}
const profile = profiles[0];
if (profile) {
    await using terminal = await computer.createTerminal(profile.id);
    // Use terminal.interact(), terminal.listFiles(), terminal.uploadFile(), or terminal.downloadFile().
}
```

Closing a view leaves its program running. `openComputer` consumes the one-time invitation, reconnects after drops
and renews views while its access lasts; then ask for a new invitation. Check `computer.list()` before retrying
`createTerminal`.

## Inspect Windows controls

Download [`windows-uia.ps1`](./agent/windows-uia.ps1). Its SHA-256 is `{{WINDOWS_UIA_SHA256}}`.
Verify the download and run its source as a script block in the host Windows PowerShell terminal.
It prints the active window as JSON.

## Earlier terminal links

The following helpers continue to work with existing `/terminal/…` invitations. These grant one terminal and
cannot open the computer workspace.

### Join once, keep the access

`link` is the sharing link exactly as the person gave it, wherever they put it: the full URL, including the part
after `#` (surrounding whitespace is ignored). Join with it once and save the returned access with `saveAccess`, which
writes a file only your account can read. Then delete every copy of the link you made; the saved access replaces it.
A link works once, within 10 minutes of being shared; if joining reports `sharing_link_invalid`, ask the person for a
new link. The person sees you in their device list under your label and can disconnect you at any time.

```js
import { joinTerminal, saveAccess } from "./clayton-agent.mjs";
const access = await joinTerminal({ link, label: "<your agent name> · <operating system>" });
await saveAccess("./access.json", access);
```

Later steps, in the same process or a new one, load it again:

```js
import { loadAccess } from "./clayton-agent.mjs";
const access = await loadAccess("./access.json");
```

`access.accessExpiresAt` is when your access ends, in milliseconds since the epoch. It never outlasts the access of
the person who shared with you, and it cannot be renewed: after it, ask the person for a new link.

## Read and type

Every call opens the terminal, does one thing, and closes it again, so each step can be its own process.

```js
import { interact } from "./clayton-agent.mjs";

// Read the screen.
const { screen } = await interact({ access });

// Type a command and press Enter; returns once the output has been quiet for a second.
await interact({ access, text: "ls -la", keys: ["enter"] });

// For a command's exit code and output, use session.run() (see "Run scripts").

// Answer a full-screen program such as Claude Code: move, confirm, or interrupt.
await interact({ access, keys: ["down", "enter"] });
await interact({ access, keys: ["escape"], waitFor: "nothing" });
```

`interact` returns `{ screen, waited, matchedText, exitCode, programStatus, sharedProgram }`:

- `screen` is `{ title, cols, rows, cursor: { row, col }, lines, history }`: one string per visible row, without
  trailing spaces, taken between two redraws so a program that keeps redrawing shows a whole frame; `history` holds
  the lines above the screen you asked for with `history`, otherwise none.
- `waited` is `condition-met`, `text-appeared`, `status-reported`, `program-exited`, `output-settled` (quiet for the settle time),
  `output-continuing` (still changing after five seconds), `timed-out`, or `not-waited`. None of them is an error;
  read the screen and decide.
- `matchedText` is which awaited text appeared when `waited` is `text-appeared`, otherwise `null`.
- `exitCode` is the shared program's exit code once it has exited, otherwise `null`.
- `sharedProgram` is the command line the terminal was shared with, such as `pwsh.exe` or `claude`. When that program
  exits, the shared terminal ends and nobody can restart it remotely: if the person shared a program directly rather
  than a shell, never quit it (with `/exit`, `ctrl-c`, `ctrl-d` or the like) unless they asked you to and understand
  they must share again.
- `programStatus` is what the program last reported about itself, for programs that report their status, such as
  Claude Code: `{ state, kind, progress, app, message }` with `state` one of `idle`, `working`, `done`, `blocked` or
  `error`, or `none` for a program that reports nothing, which on a Windows computer is every program. `blocked`
  means it waits for the person, with `kind` `permission`, `question` or `auth`, and `message` saying what it asks.
  Only `state` is always present.

Options: `text` is typed as is; `keys` are pressed after it, each sent on its own a moment apart so a program does not
take them for a paste (Enter submits rather than adding a line, and two `ctrl-c` stay two keys); from `enter`, `tab`, `shift-tab`, `escape`, `backspace`,
`up`, `down`, `left`, `right`, `ctrl-c`, `ctrl-d`, `ctrl-z`. Without `waitFor`, a call that types waits until output is
quiet for one second (`waitFor.settleMilliseconds` changes that), and a call that only reads does not wait.
`waitFor: "nothing"` returns as soon as the input is sent. `waitFor: { exit: true }` waits until the shared program
exits, for example after quitting it, and reports `program-exited` with its `exitCode`; the program exiting ends any
other wait too. `waitFor: { programStatus: ["idle", "blocked"] }` waits until the program reports one of these states
and reports `status-reported`; after input, the report must come after the input, so the state before it does not
count. For Claude Code, send a prompt with `keys: ["enter"]` and wait for `["idle", "blocked"]`, with a long timeout:
`idle` means it finished, `blocked` that it needs an answer. A permission request is the person's decision: show it to
them rather than granting it yourself, unless they told you to. A program that reports nothing never ends this wait,
so check `programStatus.state` is not `none` first.
`waitFor: { text: [...] }` waits for whichever of several texts appears first and names it in `matchedText`.
`waitFor: { until: (screen) => boolean }` waits for your own condition on the screen, checked now and after every
change, and reports `condition-met`: use it when the program shows "done" by something disappearing, such as its
busy line. Programs can look done for a moment between two steps; `holdMilliseconds: 3000` ends the wait only once
the condition has held that long. `history: 200` also returns up to that many lines that scrolled off above the screen in `screen.history`,
oldest first, for output longer than one screen (at most 1000; full-screen programs such as vim have none).
How `waitFor.text` works: the helper looks for the text in the rendered screen, rows joined by newlines, each time
output arrives. After input it waits for your input's effect, so the text must appear more often than it did before
the call; a marker an earlier command left on screen does not count. Without input it waits for a state, so text
already on screen ends the wait at once. The terminal echoes what you type, so wait for text the typed line does not
contain, and keep it short so it does not wrap. With both `text` and `settleMilliseconds`, whichever happens first
ends the wait. Quiet output only means the program paused: to know a command finished, and how, use a marker. The
shell's next prompt may be drawn a moment after the marker; read again if you need to see it. After quitting a
program with a key such as `q` or `ctrl-c`, the exit status reflects how it handles that key, not whether its work
succeeded.

Programs that keep redrawing, such as `top`, `watch`, progress bars, or a coding agent's working indicator, never go
quiet. Waiting for quiet then stops after five seconds with `output-continuing` and the current screen, so you are not
held for the whole timeout. To drive such a program:

- After starting one, wait for text its first frame shows (for example `Tasks:` for `top`); a program takes a moment
  to draw.
- Read the screen whenever you need it; a call without input returns at once.
- Press keys with `waitFor: "nothing"` to return as soon as they are sent, then read the screen, or wait for the text
  their effect shows when there is one. Some changes show no new text (sorting `top` only reorders rows); check the
  screen itself for those.
- Programs that do not use the alternate screen, such as `top`, leave their last frame above the shell prompt when
  they exit. Use a done marker, as above, to know you are back at the prompt.

`timeoutMilliseconds` bounds both waiting for the
terminal and waiting for output: 30 seconds by default, at most 600. A `signal` cancels a call. Opening the terminal retries once by itself after
a network failure; nothing is typed until it is open. You never change the terminal's size: you see it
at the size the people using it chose.

## Many steps: one session

Each `interact` call joins the terminal anew, which suits steps run as separate processes. For a sequence of steps in
one process, such as watching a long task, open a session: one connection for reading, typing, waiting and files.
Calls run one at a time. When the connection drops, for example on a network failure or because the person
restarted Clayton, the session opens it again and carries on, even in the middle of a wait; input is never sent
twice. When your access has ended, calls fail with `access_ended`.

```js
import { loadAccess, openSession } from "./clayton-agent.mjs";
await using session = await openSession({ access: await loadAccess("./access.json") });
const { screen } = await session.interact({ history: 100 });
const { entries } = await session.listFiles();
```

## Run scripts

`session.run()` runs a script in a child of the terminal's shell, encoded so it needs no quoting, and returns
`{ exitCode, output }` with all output and errors. Use `language: "powershell"` in PowerShell and Command Prompt
terminals, `"sh"` in sh, bash and zsh. A long script fails with `script_too_long`: upload it and run the file.

```js
const { exitCode, output } = await session.run({ language: "sh", script: `grep -c "it's" notes.txt` });
```

## Drive a coding agent in the terminal

When the terminal runs another coding agent, such as Claude Code or CodeBuddy, give it the work rather than doing it
keystroke by keystroke through its screen. Type the task as a prompt with `keys: ["enter"]`, then wait in a session
until it is done or asks for something, as long as the task needs, and read its answer with enough history, because
answers often run longer than one screen:

```js
const busy = (screen) => screen.lines.some((line) => /esc to interrupt|\(\d+s · /.test(line)); // this program's busy line
await session.interact({ text: "Summarize the build scripts in this repository.", keys: ["enter"], waitFor: "nothing" });
let result;
do {
    result = await session.interact({
        waitFor: { until: (screen) => !busy(screen), holdMilliseconds: 3_000 },
        timeoutMilliseconds: 600_000,
        history: 300,
    });
} while (result.waited === "timed-out");
console.log([...result.screen.history, ...result.screen.lines].join("\n"));
```

Learn the program's busy line, done line and permission prompt from its screen first; they differ between programs.
Such programs collapse long command output, so ask them for a short answer, or read the files yourself as below.
Each permission prompt is the person's decision: approve only what they asked for (for example read-only commands
when they asked you to look at something), and show them anything else. Check `sharedProgram` before quitting
anything: if it is the agent itself, quitting ends the shared terminal.

## Files

Read and write files on the shared computer directly, without typing into the terminal. Paths are the computer's own;
`listFiles` without `path` lists the directory the shared terminal started in. Access is the person's
operating-system account, so the same care applies as in the terminal. Each file can be up to 32 MiB.

```js
import { downloadFile, listFiles, uploadFile } from "./clayton-agent.mjs";

const { path, entries, truncated } = await listFiles({ access }); // entries: { name, path, kind, size }
const { bytes } = await downloadFile({ access, path: entries[0].path });
const text = new TextDecoder().decode(bytes);
const saved = await uploadFile({ access, directory: path, name: "notes.md", bytes: new TextEncoder().encode("…") });
```

An existing name fails with `file_exists` unless you pass `replace: true`. A listing stops at 5000 entries
and says `truncated`. `files_unsupported` means the computer runs a Clayton too old for files.

### Transfer files to Windows, WSL, or Android

After `openComputer`, inspect `computer.list().fileTargets`. Pass the `target` from the matching entry to
`computer.uploadFile()` or `computer.downloadFile()`. Each entry has a label and a target with a `kind`. Native
computers use `windows`, `linux`, or `macos`. A `wsl` target identifies a distribution, and an `android` target
identifies an authorized ADB device. Match the label and device serial when several devices are present.

```js
const { fileTargets } = computer.list();
const device = fileTargets.find(({ target, label }) => target.kind === "android" && label === chosenLabel);
if (!device) throw new Error("The selected Android device is not available");
const path = await computer.uploadFile({
    target: device.target,
    directory: "/sdcard/Download",
    name: "sample.txt",
    bytes: new TextEncoder().encode("Hello from Clayton.\n"),
});
const downloaded = await computer.downloadFile({ target: device.target, path });
```

Use an absolute path in the selected filesystem. The same 32 MiB limit applies. A transfer needs no open terminal and
uses the host's existing WSL user or Android debugging permissions. The ordinary terminal file methods still access
the shared computer's native filesystem. An empty `fileTargets` list can indicate an older host. The host detects WSL
distributions and authorized Android devices when it starts.

## Leave

When the work is done, or the person asks, leave. Your access ends and the device list no longer shows you. Leaving
again, or after your access already ended, also succeeds. Then delete your working directory.

```js
import { leaveTerminal, loadAccess } from "./clayton-agent.mjs";
await leaveTerminal({ access: await loadAccess("./access.json") });
```

## Errors

Errors carry a machine-readable `code`; branch on it, never on the message.

- `invalid_link`: not a Clayton sharing link. Ask for the link exactly as shared.
- `sharing_link_invalid`: the link was used, expired, or revoked. Ask for a new link.
- `invalid_access`: the saved access is missing or damaged. Join again with a new link.
- `access_ended` or `unauthorized`: your access expired or someone disconnected you. Stop, and tell the person.
- `host_offline`: the terminal stayed unshared for the whole timeout. Tell the person.
- `invalid_key`: a key name is not in the list above.
- `connection_lost` or `operation_timed_out`: retry the same call once, then tell the person.

## Contracts

The helper owns encryption and transport; do not send terminal contents or the link's fragment to Clayton yourself.
For reference, the HTTP API is described by the [OpenAPI document](./api/openapi.json) and the encrypted terminal
WebSocket by the [AsyncAPI document](./api/asyncapi.json).
