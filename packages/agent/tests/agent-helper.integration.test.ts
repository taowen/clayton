import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createClaytonApi } from "@clayton/client";
import {
    computerIdFromLink,
    type LocalRelay,
    redrawingTuiCommand,
    runClayton,
    type StateDirectory,
    startLocalRelay,
    startSharedTerminal,
    statusReportingTuiCommand,
    temporaryStateDirectory,
    testShell,
    testShells,
    writeFakeCodexHarness,
} from "@clayton/test-support";
import { afterAll, beforeAll, expect, test } from "vitest";
import type * as Helper from "../src/index.ts";

let relay: LocalRelay;
let helperDirectory: StateDirectory;
let helper: typeof Helper;

/**
 * Gets the helper exactly as the guide tells an agent to: download it from the address the guide gives, relative to
 * the guide, and check its SHA-256 before using it.
 */
beforeAll(async () => {
    relay = await startLocalRelay();
    const guideUrl = new URL("/doc/agent.md", relay.origin);
    const guide = await (await fetch(guideUrl)).text();
    const download = /\[`clayton-agent\.mjs`\]\((\.\/[^)]+)\)/u.exec(guide)?.[1];
    const checksum = /SHA-256 `([0-9a-f]{64})`/u.exec(guide)?.[1];
    if (download === undefined || checksum === undefined) {
        throw new Error("The guide names no helper download and checksum");
    }
    const script = new Uint8Array(await (await fetch(new URL(download, guideUrl))).arrayBuffer());
    expect(createHash("sha256").update(script).digest("hex")).toBe(checksum);
    helperDirectory = await temporaryStateDirectory();
    const file = join(helperDirectory.path, "clayton-agent.mjs");
    await writeFile(file, script, { mode: 0o600 });
    helper = await import(pathToFileURL(file).href);
});

afterAll(async () => {
    await relay.close();
    await helperDirectory[Symbol.asyncDispose]();
});

test("Given an agent following the published guide, When it reads the invitation instructions, Then it is directed to pair with the computer", async () => {
    const response = await fetch(new URL("/doc/agent.md", relay.origin));
    expect(response.ok).toBe(true);
    const guide = await response.text();
    expect(guide).toContain("await joinComputer({ link");
    expect(guide).toContain("await openComputer({ access");
    expect(guide).toContain("terminal.terminalId");
    expect(guide).not.toContain("joinTerminal");
    expect(guide).not.toContain("Earlier terminal links");
});

test("Given a link to an origin without https, When an agent joins with it, Then the helper refuses before contacting it", async () => {
    await expect(
        helper.joinTerminal({ link: "http://clayton.example/terminal/AAAAAAAAAAAAAAAAAAAAAA#ticket=x&key=y" }),
    ).rejects.toMatchObject({ code: "invalid_link" });
});

test("Given a shared computer, When the agent selects its native filesystem, Then it can upload and download a file without opening a terminal", async () => {
    await using host = await temporaryStateDirectory();
    await using folder = await temporaryStateDirectory();
    try {
        await using computer = await helper.openComputer({ link: (await startComputer(relay.origin, host)).href });
        const kind = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
        const target = computer.list().fileTargets.find((entry) => entry.target.kind === kind)?.target;
        if (target === undefined) {
            throw new Error("Expected a native filesystem target");
        }
        const bytes = new Uint8Array([0, 1, 13, 10, 255]);
        const path = await computer.uploadFile({ target, directory: folder.path, name: "native.bin", bytes });
        expect(await readFile(path)).toEqual(Buffer.from(bytes));
        expect((await computer.downloadFile({ target, path })).bytes).toEqual(bytes);
        await expect(
            computer.downloadFile({ target: { kind: "wsl", profileId: "missing" }, path }),
        ).rejects.toMatchObject({
            code: "file_target_unavailable",
        });
        expect(computer.list().terminals).toEqual([]);
    } finally {
        await runClayton(["stop"], host.path);
    }
});

const selectedDevices = [
    { kind: "wsl", name: process.env["CLAYTON_TEST_WSL_DISTRIBUTION"], directory: "/tmp" },
    { kind: "android", name: process.env["CLAYTON_TEST_ANDROID_SERIAL"], directory: "/sdcard/Download" },
] as const;

for (const device of selectedDevices) {
    const name = device.name;
    if (name === undefined) {
        continue;
    }
    test(`Given a shared computer with an authorized ${device.kind} target, When an agent transfers bytes, Then the device file and downloaded file match`, async () => {
        await using host = await temporaryStateDirectory();
        const nameOnDisk = `clayton-agent-${randomUUID()}.bin`;
        const path = `${device.directory}/${nameOnDisk}`;
        const runDevice = (command: string) =>
            device.kind === "wsl"
                ? promisify(execFile)("wsl.exe", ["--distribution", name, "--exec", command, path], {
                      encoding: "buffer",
                      timeout: 10_000,
                  })
                : promisify(execFile)("adb", ["-s", name, "shell", "-T", command, path], {
                      encoding: "buffer",
                      timeout: 10_000,
                  });
        const readDevice = async () => {
            if (device.kind === "wsl") {
                return (await runDevice("cat")).stdout;
            }
            const localPath = join(host.path, "device-copy.bin");
            await promisify(execFile)("adb", ["-s", name, "pull", path, localPath], { timeout: 10_000 });
            return await readFile(localPath);
        };
        let uploaded = false;
        try {
            await using computer = await helper.openComputer({ link: (await startComputer(relay.origin, host)).href });
            const id = device.kind === "wsl" ? `wsl:${name}` : `adb:${createHash("sha256").update(name).digest("hex")}`;
            const target = computer
                .list()
                .fileTargets.find(
                    (entry) => entry.target.kind === device.kind && entry.target.profileId === id,
                )?.target;
            if (target === undefined) {
                throw new Error("Expected the selected device to be advertised as a file target");
            }
            const bytes = Uint8Array.from({ length: 256 * 1024 + 1 }, (_, index) => index % 256);
            const saved = await computer.uploadFile({ target, directory: device.directory, name: nameOnDisk, bytes });
            uploaded = true;
            expect(saved.endsWith(`/${nameOnDisk}`)).toBe(true);
            expect(await readDevice()).toEqual(Buffer.from(bytes));
            expect((await computer.downloadFile({ target, path: saved })).bytes).toEqual(bytes);
            await expect(
                computer.uploadFile({ target, directory: device.directory, name: nameOnDisk, bytes: new Uint8Array() }),
            ).rejects.toMatchObject({ code: "file_exists" });
            expect(await readDevice()).toEqual(Buffer.from(bytes));
            await computer.uploadFile({
                target,
                directory: device.directory,
                name: nameOnDisk,
                bytes: new Uint8Array(),
                replace: true,
            });
            expect((await computer.downloadFile({ target, path })).bytes).toEqual(new Uint8Array());
            if (device.kind === "wsl") {
                await using terminal = await computer.createTerminal(id);
                try {
                    const ran = await terminal.run({
                        language: "sh",
                        script: "printf 'wsl-run-ok\n'; echo wsl-err >&2; exit 3",
                    });
                    expect(ran.exitCode).toBe(3);
                    expect(ran.output).toContain("wsl-run-ok");
                    expect(ran.output).toContain("wsl-err");
                } finally {
                    await computer.endTerminal(terminal.terminalId);
                }
            }
        } finally {
            try {
                if (uploaded) {
                    await runDevice("rm");
                }
            } finally {
                await runClayton(["stop"], host.path);
            }
        }
    }, 60_000);
}

const adbSerial = process.env["CLAYTON_TEST_ANDROID_SERIAL"];
if (adbSerial !== undefined) {
    test("Given an authorized Android device, When the agent opens its terminal, Then the Android PTY runs input and reports its size and exit code", async () => {
        await using host = await temporaryStateDirectory();
        const executable = process.env["CLAYTON_TEST_ADB_EXECUTABLE"];
        const sdk = join(host.path, "sdk");
        const tools = join(sdk, "platform-tools");
        const adb = join(tools, "adb.exe");
        let environment = process.env;
        if (process.platform === "win32" && executable !== undefined) {
            await mkdir(tools, { recursive: true });
            await copyFile(executable, adb);
            for (const dll of ["AdbWinApi.dll", "AdbWinUsbApi.dll"]) {
                await copyFile(join(dirname(executable), dll), join(tools, dll));
            }
            environment = { ...process.env, ANDROID_HOME: sdk };
        }
        try {
            await using computer = await helper.openComputer({
                link: (await startComputer(relay.origin, host, environment)).href,
            });
            const profileId = `adb:${createHash("sha256").update(adbSerial).digest("hex")}`;
            expect(computer.list().profiles.some(({ id }) => id === profileId)).toBe(true);
            if (environment !== process.env) {
                // Device discovery used a real SDK client. The issued profile must now work through the live ADB server.
                await unlink(adb);
            }
            await using terminal = await computer.createTerminal(profileId);
            const result = await terminal.interact({
                text: `printf 'clayton-size:%s\\n' "$(stty size)"`,
                keys: ["enter"],
                waitFor: { text: "clayton-size:30 100" },
                timeoutMilliseconds: 15_000,
            });
            expect(result.waited).toBe("text-appeared");
            const ended = await terminal.interact({ text: "exit 23", keys: ["enter"], waitFor: { exit: true } });
            expect(ended.exitCode).toBe(23);
        } finally {
            await runClayton(["stop"], host.path);
        }
    }, 60_000);
}

test("Given a shared terminal, When an agent joins, saves access, reads the screen, and leaves, Then access lifecycle rules hold", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const accessFile = join(helperDirectory.path, "access", "terminal.json");
    const access = await helper.joinTerminal({ link: shared.link.href, label: "Test agent · Linux" });
    await expect(helper.joinTerminal({ link: shared.link.href })).rejects.toMatchObject({
        code: "sharing_link_invalid",
    });
    await helper.saveAccess(accessFile, access);
    if (process.platform !== "win32") {
        expect((await stat(accessFile)).mode & 0o077).toBe(0);
    }

    const loaded = await helper.loadAccess(accessFile);
    const typed = await helper.interact({
        access: loaded,
        text: testShell.printSum("agent", 30, 12),
        keys: ["enter"],
        waitFor: { text: "agent-42" },
    });
    expect(typed.waited).toBe("text-appeared");
    expect(typed.screen.lines.every((line) => line === line.trimEnd())).toBe(true);
    expect(typed.screen.lines.some((line) => line.includes("agent-42"))).toBe(true);
    expect(typed.exitCode).toBeNull();

    const devices = await createClaytonApi(relay.origin, fetch).listDevices(
        computerIdFromLink(shared.link),
        loaded.deviceCredential,
        AbortSignal.timeout(10_000),
    );
    expect(devices).toEqual([expect.objectContaining({ label: "Test agent · Linux", current: true })]);

    const read = await helper.interact({ access: loaded });
    expect(read.waited).toBe("not-waited");
    expect(read.screen.lines.join("\n")).toContain("agent-42");
    expect({ cols: read.screen.cols, rows: read.screen.rows }).toEqual({ cols: 100, rows: 30 });

    await helper.leaveTerminal({ access: loaded });
    await expect(helper.interact({ access: loaded })).rejects.toMatchObject({ code: "access_ended" });
    await expect(helper.leaveTerminal({ access: loaded })).resolves.toBeUndefined();
});

test("Given an agent whose terminal is no longer shared, When it reads the screen, Then it reports the terminal offline", async () => {
    const shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });
    await shared.stop();

    await expect(helper.interact({ access, timeoutMilliseconds: 500 })).rejects.toMatchObject({ code: "host_offline" });
});

test("Given a program that never stops redrawing, When an agent sends keys and quits it, Then it sees the effect and exit code", async () => {
    await using shared = await startSharedTerminal(relay.origin, redrawingTuiCommand);
    const access = await helper.joinTerminal({ link: shared.link.href });
    await using session = await helper.openSession({ access });
    await session.interact({ waitFor: { text: "Redrawing TUI" } });

    const pressed = await session.interact({ text: "b", waitFor: "nothing" });
    const after = await session.interact({ waitFor: { text: "Last key: b" } });
    expect(pressed.waited).toBe("not-waited");
    expect(after.waited).toBe("text-appeared");

    const exited = await session.interact({ text: "q", waitFor: { exit: true }, timeoutMilliseconds: 15_000 });
    expect(exited.waited, `screen:\n${exited.screen.lines.join("\n")}`).toBe("program-exited");
    expect(exited.exitCode).toBe(0);
});

// Windows' console drops the terminal's answer to a program's OSC 7501 query, so programs there never report status.
const reportsProgramStatus = process.platform !== "win32";

test.runIf(reportsProgramStatus)(
    "Given a program that reports its status like Claude Code, When an agent starts a task and grants permission, Then it follows blocked and idle states",
    async () => {
        await using shared = await startSharedTerminal(relay.origin, statusReportingTuiCommand);
        const access = await helper.joinTerminal({ link: shared.link.href });
        await using session = await helper.openSession({ access });

        const ready = await session.interact({ waitFor: { programStatus: ["idle"] } });
        const blocked = await session.interact({ text: "g", waitFor: { programStatus: ["idle", "blocked"] } });
        expect(ready.waited).toBe("status-reported");
        expect(blocked.waited).toBe("status-reported");
        expect(blocked.programStatus).toEqual({
            state: "blocked",
            kind: "permission",
            app: "status-tui",
            message: "Allow writing notes.txt?",
        });
        expect(blocked.screen.lines.join("\n")).toContain("Allow writing notes.txt? (y/n)");

        const granted = await session.interact({ text: "y", waitFor: { programStatus: ["idle"] } });
        expect(granted.waited).toBe("status-reported");
        expect(granted.programStatus.state).toBe("idle");
        expect(granted.screen.lines.join("\n")).toContain("Task done.");
    },
);

test("Given an open session, When an agent waits on text, conditions, history, cancellation, and files, Then each step runs in order until close", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    await using folder = await temporaryStateDirectory();
    const access = await helper.joinTerminal({ link: shared.link.href });
    const session = await helper.openSession({ access });

    // Either-of text and sharedProgram reporting
    const either = await session.interact({
        text: testShell.printSum("either", 1, 2),
        keys: ["enter"],
        waitFor: { text: ["either-99", "either-3"] },
    });
    expect(either.waited).toBe("text-appeared");
    expect(either.matchedText).toBe("either-3");
    expect(either.sharedProgram).toBe(testShell.command.join(" "));

    // Repeated marker waits for a new occurrence after input
    const repeated = await session.interact({
        text: `${testShell.printSum("between", 1, 2)}; ${testShell.printSum("either", 1, 2)}`,
        keys: ["enter"],
        waitFor: { text: "either-3" },
    });
    const repeatedScreen = repeated.screen.lines.join("\n");
    expect(repeated.waited).toBe("text-appeared");
    expect(repeatedScreen.lastIndexOf("either-3")).toBeGreaterThan(repeatedScreen.indexOf("between-3"));

    // Custom screen predicate
    const until = await session.interact({
        text: testShell.printSum("until", 2, 3),
        keys: ["enter"],
        waitFor: { until: (screen) => screen.lines.some((line) => line.trim() === "until-5") },
    });
    expect(until.waited).toBe("condition-met");

    // Scrollback history
    const scrolled = await session.interact({
        text: `node -e "for (let i = 1; i <= 80; i += 1) console.log('row-' + i)"`,
        keys: ["enter"],
        waitFor: { text: "row-80" },
        history: 200,
    });
    expect([...scrolled.screen.history, ...scrolled.screen.lines]).toEqual(
        expect.arrayContaining(["row-1", "row-40", "row-80"]),
    );
    expect(scrolled.screen.lines).not.toContain("row-1");

    // Cancelling an ongoing wait lets the queued next call run
    const cancel = new AbortController();
    const waiting = session.interact({
        waitFor: { text: "never-shown" },
        timeoutMilliseconds: 600_000,
        signal: cancel.signal,
    });
    const next = session.interact({
        text: testShell.printSum("next", 1, 2),
        keys: ["enter"],
        waitFor: { text: "next-3" },
    });
    cancel.abort();
    await expect(waiting).rejects.toMatchObject({ code: "operation_cancelled" });
    expect((await next).matchedText).toBe("next-3");

    // File operations over the same session
    const saved = await session.uploadFile({
        directory: folder.path,
        name: "plan.txt",
        bytes: new TextEncoder().encode("ship it"),
    });
    expect((await session.listFiles({ path: folder.path })).entries.map((entry) => entry.name)).toEqual(["plan.txt"]);
    expect(new TextDecoder().decode((await session.downloadFile({ path: saved })).bytes)).toBe("ship it");

    await session.close();
    await expect(session.interact()).rejects.toMatchObject({ code: "session_closed" });
}, 60_000);

test("Given a computer invitation, When an agent creates, reopens, and ends terminals, Then each terminal works independently and ending frees its slot", async () => {
    await using directory = await temporaryStateDirectory();
    try {
        const link = await startComputer(relay.origin, directory);
        await using computer = await helper.openComputer({ link: link.href });
        expect(computer.list().terminals).toEqual([]);
        expect(computer.list().profiles).toContainEqual(expect.objectContaining({ id: shellProfile }));

        await using first = await computer.createTerminal(shellProfile);
        await using second = await computer.createTerminal(shellProfile);
        const results = await Promise.all([runSum(first, "first", 31), runSum(second, "second", 42)]);
        expect(results.map(({ matchedText }) => matchedText)).toEqual(["first-31", "second-42"]);
        expect(computer.list().terminals.map(({ id }) => id)).toEqual([first.terminalId, second.terminalId]);

        await using reopened = await computer.openTerminal(first.terminalId);
        expect((await reopened.interact()).screen.lines.join("\n")).toContain("first-31");

        await computer.endTerminal(first.terminalId);
        expect(computer.list().terminals.map(({ id }) => id)).toEqual([second.terminalId]);
        // Ending a terminal that is already gone succeeds cleanly.
        await computer.endTerminal(first.terminalId);
    } finally {
        await runClayton(["stop"], directory.path);
    }
}, 60_000);

test("Given a computer invitation used in one process, When a new process loads the saved computer access, Then it can reopen the computer until the device is revoked", async () => {
    await using host = await temporaryStateDirectory();
    await using files = await temporaryStateDirectory();
    const accessPath = join(files.path, "computer.json");
    try {
        const link = await startComputer(relay.origin, host);
        const script = `
import { readFileSync } from "node:fs";
import { joinComputer, saveComputerAccess } from ${JSON.stringify(pathToFileURL(join(helperDirectory.path, "clayton-agent.mjs")).href)};
await saveComputerAccess(process.argv[1], await joinComputer({ link: readFileSync(0, "utf8"), label: "Returning agent" }));
`;
        const joined = promisify(execFile)(process.execPath, ["--input-type=module", "--eval", script, accessPath], {
            signal: AbortSignal.timeout(30_000),
        });
        joined.child.stdin?.end(link.href);
        await joined;
        const access = await helper.loadComputerAccess(accessPath);
        await using computer = await helper.openComputer({ access });
        await using terminal = await computer.createTerminal(shellProfile);
        expect((await runSum(terminal, "returning", 42)).matchedText).toBe("returning-42");
        const api = createClaytonApi(relay.origin, fetch);
        const devices = await api.listDevices(access.computerId, access.deviceCredential, AbortSignal.timeout(10_000));
        expect(devices.filter(({ label }) => label === "Returning agent")).toHaveLength(1);
        await api.endDevice(access.computerId, access.deviceCredential, access.deviceId, AbortSignal.timeout(10_000));
        await expect(helper.openComputer({ access })).rejects.toMatchObject({ code: "access_ended" });
    } finally {
        await runClayton(["stop"], host.path);
    }
}, 90_000);

test("Given an agent working on a computer, When the network drops its connections, Then its terminals keep working and it can open more", async () => {
    await using directory = await temporaryStateDirectory();
    // The agent reaches the relay through a proxy the scenario can cut, as a network failure would.
    await using proxy = await startCuttableProxy(new URL(relay.origin));
    try {
        const link = await startComputer(relay.origin, directory);
        link.host = proxy.host;
        await using computer = await helper.openComputer({ link: link.href });
        await using first = await computer.createTerminal(shellProfile);

        proxy.cut();
        await using reopened = await computer.openTerminal(first.terminalId);
        await using created = await computer.createTerminal(shellProfile);

        // The first two views share one terminal, so they take turns at its prompt.
        const kept = await runSum(first, "kept", 31);
        const results = await Promise.all([runSum(reopened, "reopened", 42), runSum(created, "created", 53)]);
        expect([kept, ...results].map(({ matchedText }) => matchedText)).toEqual([
            "kept-31",
            "reopened-42",
            "created-53",
        ]);
        expect(proxy.cuts()).toBeGreaterThan(0);
    } finally {
        await runClayton(["stop"], directory.path);
    }
}, 90_000);

test("Given an agent whose terminal access ends before its computer access, When it waits past that moment, Then the terminal reopens and the wait carries on", async () => {
    // The one-hour term the host grants each terminal it opens lasts five seconds on this relay.
    const shortRelay = await startLocalRelay({ hourAccessTermSeconds: 5 });
    await using directory = await temporaryStateDirectory();
    try {
        const link = await startComputer(shortRelay.origin, directory);
        await using computer = await helper.openComputer({ link: link.href });
        await using terminal = await computer.createTerminal(shellProfile);

        const pauses = Array.from({ length: 8 }, () => testShell.pause).join("; ");
        const result = await terminal.interact({
            text: `${pauses}; ${testShell.printSum("renewed", 3, 4)}`,
            keys: ["enter"],
            waitFor: { text: "renewed-7" },
            timeoutMilliseconds: 60_000,
        });

        expect(result.waited).toBe("text-appeared");
        expect((await terminal.interact()).screen.lines.join("\n")).toContain("renewed-7");
    } finally {
        await runClayton(["stop"], directory.path);
        await shortRelay.close();
    }
}, 90_000);

for (const [index, shell] of testShells.entries()) {
    test(`Given a ${shell.name} terminal, When an agent runs a script with quotes, formatting, long output and errors, Then it gets the complete output and exit code`, async () => {
        await using shared = await startSharedTerminal(relay.origin, shell.command);
        const access = await helper.joinTerminal({ link: shared.link.href });
        await using session = await helper.openSession({ access });
        const posix = shell.name === "sh" || shell.name === "bash";
        const first = `it's "quoted" $HOME naïve café ✓`;
        const script = posix
            ? [
                  `printf '%s\\n' 'it'"'"'s "quoted" $HOME naïve café ✓'`,
                  "i=0; while [ $i -lt 300 ]; do echo line-$i; i=$((i+1)); done",
                  "echo failed-on-purpose >&2",
                  "exit 3",
              ].join("\n")
            : [
                  "Write-Output 'it''s \"quoted\" $HOME naïve café ✓'",
                  '0..299 | ForEach-Object { "line-$_" }',
                  "[pscustomobject]@{ Item = 'alpha'; Count = 2 } | Format-Table -AutoSize",
                  "[pscustomobject]@{ Item = 'beta'; Count = 4 } | Format-List",
                  "[Console]::Error.WriteLine('failed-on-purpose')",
                  "exit 3",
              ].join("\n");

        const result = await session.run({ language: posix ? "sh" : "powershell", script });

        const lines = result.output.split(/\r?\n/u);
        expect(lines[0]).toBe(first);
        expect(lines).toContain("line-0");
        expect(lines).toContain("line-299");
        if (!posix) {
            expect(result.output).toContain("alpha");
            expect(result.output).toContain("beta");
        }
        expect(result.output).toContain("failed-on-purpose");
        expect(result.exitCode).toBe(3);

        if (index === 0) {
            // Verify Base64 padding lengths mod 3 and mismatched script language rejection on the primary shell.
            const codes: number[] = [];
            for (const padding of ["", " ", "  "]) {
                codes.push(
                    (await session.run({ language: posix ? "sh" : "powershell", script: `exit 7${padding}` })).exitCode,
                );
            }
            expect(codes).toEqual([7, 7, 7]);
            await expect(
                session.run({ language: posix ? "powershell" : "sh", script: "echo nope" }),
            ).rejects.toMatchObject({ code: "run_unsupported" });
        }
    }, 90_000);
}

test("Given a POSIX shell reached through a path with spaces, When an agent runs a script, Then it runs and reports its output", async ({
    skip,
}) => {
    await using directory = await temporaryStateDirectory();
    const command = await posixShellInPathWithSpace(directory.path);
    if (command === null) {
        skip("Git Bash is not installed");
        return;
    }
    await using shared = await startSharedTerminal(relay.origin, command);
    const access = await helper.joinTerminal({ link: shared.link.href });
    await using session = await helper.openSession({ access });

    const result = await session.run({
        language: "sh",
        script: "printf 'spaced-ok\n'; echo spaced-err >&2; exit 4",
    });

    expect(result.output).toContain("spaced-ok");
    expect(result.output).toContain("spaced-err");
    expect(result.exitCode).toBe(4);
}, 60_000);

test("Given a non-shell program with a shell name in its arguments, When the agent calls run, Then it declines to send shell input", async () => {
    await using directory = await temporaryStateDirectory();
    const program = join(directory.path, "sh");
    await writeFile(program, 'process.stdin.resume(); process.stdout.write("ready\\n");');
    await using shared = await startSharedTerminal(relay.origin, [process.execPath, program]);
    const access = await helper.joinTerminal({ link: shared.link.href });
    await using session = await helper.openSession({ access });
    await expect(
        session.run({ language: "sh", script: "echo unexpected", timeoutMilliseconds: 1_500 }),
    ).rejects.toMatchObject({ code: "run_unsupported" });
});

test("Given an agent with file access, When it uploads, replaces, lists and downloads files, Then bytes and permissions are preserved", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    await using folder = await temporaryStateDirectory();
    const access = await helper.joinTerminal({ link: shared.link.href });
    const encode = (text: string) => new TextEncoder().encode(text);

    // Multi-chunk upload, list, download
    const bytes = new Uint8Array(300 * 1024).map((_value, index) => (index * 31) % 251);
    const saved = await helper.uploadFile({ access, directory: folder.path, name: "notes.bin", bytes });
    const downloaded = await helper.downloadFile({ access, path: saved });
    expect(downloaded.name).toBe("notes.bin");
    expect(Buffer.from(downloaded.bytes).equals(Buffer.from(bytes))).toBe(true);

    // Buffer subarray view only writes visible slice
    const storage = Buffer.alloc(64, 90);
    const slice = storage.subarray(11, 17);
    slice.set(Buffer.from("hello\n"));
    const tiny = await helper.uploadFile({ access, directory: folder.path, name: "tiny.txt", bytes: slice });
    expect(await readFile(tiny, "utf8")).toBe("hello\n");

    // Duplicate refusal, replace preserving permissions, and refusing folder replacement
    const scriptPath = await helper.uploadFile({
        access,
        directory: folder.path,
        name: "run.sh",
        bytes: encode("old"),
    });
    if (process.platform !== "win32") {
        await chmod(scriptPath, 0o755);
    }
    await mkdir(join(folder.path, "folder"));
    await expect(
        helper.uploadFile({ access, directory: folder.path, name: "run.sh", bytes: encode("refused") }),
    ).rejects.toMatchObject({ code: "file_exists" });
    const replaced = await helper.uploadFile({
        access,
        directory: folder.path,
        name: "run.sh",
        bytes: encode("new"),
        replace: true,
    });
    expect(replaced).toBe(scriptPath);
    expect(await readFile(scriptPath, "utf8")).toBe("new");
    if (process.platform !== "win32") {
        expect((await stat(scriptPath)).mode & 0o777).toBe(0o755);
    }
    await expect(
        helper.uploadFile({ access, directory: folder.path, name: "folder", bytes: encode("x"), replace: true }),
    ).rejects.toMatchObject({ code: "not_a_file" });

    const listing = await helper.listFiles({ access, path: folder.path });
    expect(listing.entries.map(({ name }) => name).sort()).toEqual(["folder", "notes.bin", "run.sh", "tiny.txt"]);
});

/** A TCP proxy to the relay whose open connections can all be cut at once. */
async function startCuttableProxy(target: URL) {
    const sockets = new Set<Socket>();
    let cut = 0;
    const server = createServer((client) => {
        const upstream = connect(Number(target.port), target.hostname);
        for (const socket of [client, upstream]) {
            sockets.add(socket);
            socket.once("close", () => sockets.delete(socket));
            socket.on("error", () => socket.destroy());
        }
        client.pipe(upstream).pipe(client);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return {
        host: `127.0.0.1:${port}`,
        cut: () => {
            cut += sockets.size;
            for (const socket of sockets) {
                socket.destroy();
            }
        },
        cuts: () => cut,
        [Symbol.asyncDispose]: async () => {
            for (const socket of sockets) {
                socket.destroy();
            }
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

const shellProfile = process.platform === "win32" ? "powershell" : "sh";

/**
 * A POSIX shell reached through an absolute path with a space in it: Git Bash on Windows (exercising Windows POSIX
 * path conversion too) or a symlinked sh on Unix.
 */
async function posixShellInPathWithSpace(directory: string): Promise<readonly string[] | null> {
    if (process.platform === "win32") {
        const installed = join(process.env["ProgramFiles"] ?? "C:\\Program Files", "Git", "bin", "bash.exe");
        return (await stat(installed).then(
            () => true,
            () => false,
        ))
            ? [installed]
            : null;
    }
    const spaced = join(directory, "a shell");
    await mkdir(spaced);
    const link = join(spaced, "sh");
    await symlink("/bin/sh", link);
    return [link];
}

/** Runs `clayton start` against a relay as a person would and returns the computer invitation it prints. */
async function startComputer(
    relayOrigin: string,
    directory: StateDirectory,
    environment: NodeJS.ProcessEnv = process.env,
): Promise<URL> {
    const started = await runClayton(["start", "--relay", relayOrigin], directory.path, undefined, environment);
    expect(started.code).toBe(0);
    return new URL(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
}

function runSum(session: Helper.ComputerTerminal, marker: string, answer: number) {
    return session.interact({
        text: testShell.printSum(marker, 2, answer - 2),
        keys: ["enter"],
        waitFor: { text: `${marker}-${answer}` },
    });
}

test("Given a computer with a managed Codex harness, When an agent starts, prompts, stops, and resumes a session, Then managed agent sessions are distinguished from shells and bound to their rollout", async () => {
    await using host = await temporaryStateDirectory();
    await using workspace = await temporaryStateDirectory();
    const codexHome = join(workspace.path, ".codex");
    const project = join(workspace.path, "project");
    await mkdir(project, { recursive: true });
    const fakeCodex = await writeFakeCodexHarness(workspace.path);

    try {
        const link = await startComputer(relay.origin, host, {
            ...process.env,
            CODEX_HOME: codexHome,
            CLAYTON_TEST_CODEX_EXECUTABLE: fakeCodex,
        });
        await using computer = await helper.openComputer({ link: link.href });
        expect(computer.list().agentHarnesses).toEqual([{ id: "codex", label: "Codex" }]);

        await using shell = await computer.createTerminal(shellProfile);
        await using agent = await computer.startAgent({
            harness: "codex",
            cwd: project,
            prompt: "First agent task",
        });

        // Wait for automatic rollout binding while verifying normal shell stays distinct.
        let bound: { readonly sessionId: string; readonly transcriptPath: string } | null = null;
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
            const listed = computer.list().terminals;
            const shellEntry = listed.find(({ id }) => id === shell.terminalId);
            const agentEntry = listed.find(({ id }) => id === agent.terminalId);
            expect(shellEntry?.agentSession).toBeUndefined();
            if (
                agentEntry?.agentSession?.sessionId !== undefined &&
                agentEntry.agentSession.transcriptPath !== undefined
            ) {
                bound = {
                    sessionId: agentEntry.agentSession.sessionId,
                    transcriptPath: agentEntry.agentSession.transcriptPath,
                };
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 150));
        }
        if (bound === null) {
            throw new Error("Expected the managed Codex session to bind its rollout file");
        }

        // Sending an agent prompt to a normal shell terminal is rejected.
        await expect(computer.sendAgentPrompt(shell.terminalId, "Should fail")).rejects.toMatchObject({
            code: "profile_unavailable",
        });

        // Follow-up prompt (including newline) is delivered to the running agent session.
        await computer.sendAgentPrompt(agent.terminalId, "Second line one\nSecond line two");
        const followUpDeadline = Date.now() + 10_000;
        let transcript = "";
        while (Date.now() < followUpDeadline) {
            transcript = await readFile(bound.transcriptPath, "utf8");
            if (transcript.includes("Follow-up reply: Second line one\\nSecond line two")) {
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 150));
        }
        expect(transcript).toContain("Fake Codex reply: First agent task");
        expect(transcript).toContain("Follow-up reply: Second line one\\nSecond line two");

        // Stopping kills the agent session while leaving the normal shell running.
        await computer.endTerminal(agent.terminalId);
        expect(computer.list().terminals.map(({ id }) => id)).toEqual([shell.terminalId]);

        // Resuming starts a new managed session bound immediately to the same rollout.
        await using resumed = await computer.startAgent({
            harness: "codex",
            cwd: project,
            sessionId: bound.sessionId,
            transcriptPath: bound.transcriptPath,
            prompt: "Third resumed task",
        });
        const resumedEntry = computer.list().terminals.find(({ id }) => id === resumed.terminalId);
        expect(resumedEntry?.agentSession).toMatchObject({
            harness: "codex",
            cwd: project,
            sessionId: bound.sessionId,
            transcriptPath: bound.transcriptPath,
        });
        const resumeDeadline = Date.now() + 10_000;
        while (Date.now() < resumeDeadline) {
            transcript = await readFile(bound.transcriptPath, "utf8");
            if (transcript.includes("Resumed reply: Third resumed task")) {
                break;
            }
            await new Promise((resolve) => setTimeout(resolve, 150));
        }
        expect(transcript).toContain("Resumed reply: Third resumed task");
        await computer.endTerminal(resumed.terminalId);
        await computer.endTerminal(shell.terminalId);
    } finally {
        await runClayton(["stop"], host.path);
    }
}, 30_000);
