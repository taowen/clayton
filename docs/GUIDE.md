# Using Clayton

This guide covers sharing a terminal, opening it from a browser, and controlling who has access. For the product
overview, see the [README](../README.md). To contribute, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Open several terminals

```sh
npx @portalcrew/clayton@latest start --relay https://<your-clayton-origin>
```

Open the one-time computer link for an empty terminal list. Choose **New terminal** and select an installed shell.
On Windows Clayton distinguishes Command Prompt, Windows PowerShell 5.1, PowerShell 7, Git Bash and registered WSL
distributions when available. On Linux and macOS it lists supported shells found on the host. Each selection starts
a separate terminal. Switching or refreshing the page leaves them running. Use the close button beside a terminal's
name to end it.

If Android Platform Tools are on the host's `PATH` or installed under `ANDROID_HOME` or `ANDROID_SDK_ROOT`,
Clayton lists connected, authorized Android devices as separate **ADB** choices, identified by model and serial
number. Connect and authorize the device before starting Clayton. If you add a device later, restart the host
and open the computer again; a restart closes running terminals. The Files pane still shows files on the
computer running Clayton.

The computer link grants permission to create, open and close terminals on this host. Use **Share computer** in the terminal list to grant those same permissions to another person or agent. Anyone with terminal access can still act as the OS account
running its shell. Keep computer and terminal links private.

## Share the computer and start a program

On your Linux, macOS or Windows machine, run the program you want to reach from elsewhere through `npx @portalcrew/clayton@latest share`:

```sh
npx @portalcrew/clayton@latest share --relay https://<your-clayton-origin> -- claude
```

Without a command, Clayton shares your login shell on Linux and macOS. On Windows it shares PowerShell 7 (`pwsh`) when it is
installed, and Windows PowerShell otherwise. Any other program works too, for example `npx @portalcrew/clayton@latest share -- cmd` for the
Command Prompt. Set `CLAYTON_RELAY` to skip `--relay`.

Clayton starts the program in a background host, prints a QR code and a link, then waits for Enter so you have time
to scan it. Open the link on your phone or another computer. After Enter, the terminal opens in the window you ran
`npx @portalcrew/clayton@latest share` in, and you can type in either place.

The program runs in the background host, not in your window. Press Ctrl-] to leave the window and keep the program
running; `npx @portalcrew/clayton@latest attach` opens it again. Closing the window has the same effect. `npx @portalcrew/clayton@latest stop` ends the program.

Run without an interactive terminal, for example by an AI agent, `npx @portalcrew/clayton@latest share` prints the link and returns at once,
leaving the terminal running in the background. Running `npx @portalcrew/clayton@latest share` while a terminal is shared prints a new link to
that computer and keeps its initial program running.

### Let your AI agent set it up

Tell your coding agent, such as Claude Code: "Read https://<your-clayton-origin>/doc/setup.md and set up Clayton."
The guide has it run `npx @portalcrew/clayton@latest setup`, which shares your shell in the agent's working directory through the
background host and prints the link and a QR code. Open it on your phone; from there you can, for example, run
`claude --continue` to pick up the conversation. Later, ask the agent to revoke all Clayton access from this computer,
and it runs `npx @portalcrew/clayton@latest revoke-all-access`.

## Files

Choose **Files** in the terminal toolbar. It starts in the directory where the shared terminal was launched; it does
not track `cd` commands or interpret the program running in the terminal. Enter a folder path, open a folder, or use
**Up** to navigate. Large directories load in pages with **Load more**; refresh if another program changes them.

Choose **Upload** to send images, PDFs or other files into the displayed folder. Uploads become ordinary files on the
computer and remain there when the terminal ends. Existing filenames are never overwritten: rename your local file
before uploading it again. **Copy path** copies the full computer-side path so you can reference it with your CLI's
normal file features. Nothing is automatically typed or submitted to the terminal.

Use the download button beside a file to save it to your browser. Each file can be up to 32 MiB. Transfers show
progress and can be cancelled; interrupted uploads are not presented as completed files. The relay forwards
encrypted chunks and does not store file contents. Access is as the operating-system account running Clayton, not
restricted to the starting directory. Desktop browsers use a side panel; phones use a full-screen panel.

In the computer workspace, the pane menu has one **Files** entry for the host and one for each available WSL
distribution or authorized Android device. Select an entry to browse, upload, and download on that system.
Agents can select the same systems through the file API. See **Transfer files to Windows, WSL, or Android** in the
agent guide at `/doc/agent.md` on your relay. Android file transfers and interactive terminals use the host's ADB server.

An older host keeps working for terminal access and shows an update message in **Files**. The owner can run
`npx @portalcrew/clayton@latest restart` to update it; restarting ends the current terminal. Newer browsers do not
send file requests to hosts that have not advertised support.

## Watch a screen

On Windows, put FFmpeg with `ddagrab` and an H.264 encoder on the host account's PATH before starting Clayton.
On macOS, use FFmpeg with AVFoundation and VideoToolbox or x264. Run the host in your desktop login session and grant
screen recording access in **System Settings → Privacy & Security → Screen & System Audio Recording** when prompted.
On Linux X11, use FFmpeg with `x11grab` and x264 plus `xrandr`. On Wayland, use FFmpeg with x264, a
desktop ScreenCast portal with PipeWire, GJS with GIO, and GStreamer with its PipeWire,
base and good plugins. Start Clayton in the graphical session so it can reach the display and the portal.

In the computer workspace, select a **Screen** item from a pane menu. On Windows, Clayton lists the displays it can capture
on the default graphics adapter. On macOS and X11, each active display gets an entry. On Wayland,
choose **Screen (choose on host)** and select the display in the host's system prompt. The read-only preview runs at one frame per second
and stops when you switch the pane. The browser needs H.264 playback through Media Source Extensions.

Anyone with access to the computer can view these displays. The relay forwards encrypted video and Clayton
does not save a recording.

## Working across screens

- **The terminal follows the screen you used last.** When you type on your phone, the terminal resizes to fit the phone;
  when you type on your computer again, it returns to your computer's size. Full-screen programs such as Claude Code
  redraw for the new size.
- **Keys a phone lacks are on the key bar.** Esc, Tab, Shift+Tab, Ctrl-C, the arrow keys and Enter are one tap away.
- **Write in the compose box.** The Compose button opens a text box below the terminal, open from the start on phones.
  Typing, input methods such as Chinese, autocorrect and voice input work there as in any text field, with no wait for
  the remote machine on each key. Enter sends the text and presses Enter, Shift+Enter starts a new line, the other
  button sends without pressing Enter, and Up in an empty box brings back what you sent before. A program that accepts
  pasted text, such as a shell or Claude Code, receives several lines as one paste; any other program would run each
  line on its own, so Clayton asks first.
- **See what the program is doing.** Programs that report their status, such as Claude Code, show it beside the
  connection: Ready, Working, Done, or Needs permission. When the program waits for you, a strip above the input says
  what it asks.
- **Several screens can watch at once.** Every device sees the same terminal. A device that joins later starts from the
  current screen and recent scrollback.
- **Connections recover.** If the network drops, the browser reconnects by itself. If `npx @portalcrew/clayton@latest share` stops, the page
  says the terminal is not shared and connects again when you share from the same machine.

## Access

- **A link works once, on one device, within 10 minutes.** Run `npx @portalcrew/clayton@latest share` again for another link, or choose
  **Share** in the browser.
- **Share with another person from the browser.** **Share** shows a link and a QR code for one more device. Choose how
  long it keeps access; it never outlasts your own. Choosing another term replaces the link, and the previous one
  stops working.
- **Share with an AI agent.** In **Share**, choose **An AI agent** and copy the instructions into the agent's chat.
  They point it to the agent guide at `/doc/agent.md` and carry the same one-time link. The agent joins as a device,
  shows up in **Devices** under the label it picks, and can be disconnected at any time. It never changes the
  terminal's size.
- **See and disconnect devices.** **Devices** lists every device with access, who added it, roughly where it joined
  from, and until when. **Disconnect** removes a device at once, along with any link it shared that no one opened.
  **Leave** ends access on the device you are using.
- **You are told before access ends.** An hour before this device's access ends, the page says when.
- **A device keeps access for a term.** One day by default; choose with `--term 1h`, `1d`, `7d` or `30d`.
- **Anyone with access can type into the terminal.** Treat a link like a password.
- **A copied computer credential is caught.** The background host replaces this computer's credential every time it
  starts sharing and every day after. If anyone uses a credential it replaced, Clayton cannot tell who the owner is,
  so it ends every device and link at once. The next `npx @portalcrew/clayton@latest share` registers the computer again and says so;
  share new links with the people who should have access.
- **Revoke everything at once.** `npx @portalcrew/clayton@latest revoke-all-access` ends every device and unused link on every relay this
  machine has shared through, disconnects every viewer and stops the current sharing. The terminal itself keeps running
  locally.
- **An exited program stays on screen.** When the shared program exits, the page keeps its final screen and exit code.
  Choose **Reconnect** after you share a terminal again.

## Data

- Terminal contents are end-to-end encrypted between your machine and your browsers. The relay forwards ciphertext and
  keeps no copy.
- Clayton's state is in `$CLAYTON_STATE_DIRECTORY` when set to an absolute path. Otherwise it is in
  `$XDG_STATE_HOME/clayton/v1` or `~/.local/state/clayton/v1` on Linux, `~/Library/Application Support/Clayton/v1` on macOS, and
  `%LOCALAPPDATA%\Clayton\v1` on Windows.
  It holds this machine's identity for each relay it has shared through, readable only by you.
- Browsers keep each device's credential and the encryption secret in local storage for that Clayton origin.

## Command reference

Run `npx @portalcrew/clayton@latest <command> --help` for the authoritative options.

| Command | What it does |
| --- | --- |
| `share [-- command...]` | Start the command in a shared terminal, or reuse the one already shared, and print a one-time link and QR code |
| `setup [-- command...]` | For AI agents: like `share`, with `--cwd <dir>`, printing the link, a QR code image path and the terminal as one JSON line |
| `attach` | Open the shared terminal in this window; Ctrl-] leaves it running |
| `status [--json]` | Show whether the background host runs, what it shares, and how many devices have it open |
| `start [--relay <origin>]` | Start the host and print a computer link when a relay is configured |
| `stop` | Stop the background host and its running terminals |
| `restart` | Restart the background host with this version of Clayton, ending the shared program |
| `logs` | Print the background host's log |
| `revoke-all-access` | End every device and sharing link of this computer and replace its credentials |
| `--version` | Print Clayton's version |

## Known limitations

- One shared terminal per computer at a time, through one relay. To share a different program, `npx @portalcrew/clayton@latest stop` the
  current one first.
- The shared terminal lives as long as the background host. It does not survive a restart of the computer, and
  `npx @portalcrew/clayton@latest restart`, which updates the host, ends it.
- Linux, macOS, and Windows 10 1809 or later (Windows uses ConPTY), with Node.js 22.19 or later, or 24.20 or later.
- On Windows, the page does not show what a program such as Claude Code is doing. The Windows console drops the
  terminal's answer to the program's question about whether status reports are understood, so the program never
  sends them.
