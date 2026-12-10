import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, readFile, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createClaytonApi, MAX_MANAGED_TERMINALS } from "@clayton/client";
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
    expect(guide).not.toContain("joinTerminal");
    expect(guide).not.toContain("Earlier terminal links");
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

test("Given a terminal shared with an AI agent, When the agent joins and runs a command, Then it reads the output from the screen", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href, label: "Test agent · Linux" });

    const result = await helper.interact({
        access,
        text: testShell.printSum("agent", 30, 12),
        keys: ["enter"],
        waitFor: { text: "agent-42" },
    });

    expect(result.waited).toBe("text-appeared");
    expect(result.screen.lines.every((line) => line === line.trimEnd())).toBe(true);
    expect(result.screen.lines.some((line) => line.includes("agent-42"))).toBe(true);
    expect(result.exitCode).toBeNull();
    const devices = await createClaytonApi(relay.origin, fetch).listDevices(
        computerIdFromLink(shared.link),
        access.deviceCredential,
        AbortSignal.timeout(10_000),
    );
    expect(devices).toEqual([expect.objectContaining({ label: "Test agent · Linux", current: true })]);
});

test("Given an agent that typed a command, When it later reads the screen in a new call, Then it sees the earlier output at the terminal's own size", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });
    const first = await helper.interact({
        access,
        text: testShell.printSum("earlier", 4, 5),
        keys: ["enter"],
        waitFor: { text: "earlier-9" },
    });
    expect(first.waited).toBe("text-appeared");

    const { screen, waited } = await helper.interact({ access });

    expect(waited).toBe("not-waited");
    expect(screen.lines.join("\n")).toContain("earlier-9");
    // The share runs without a local terminal at its default size; the agent asked for none of its own.
    expect({ cols: screen.cols, rows: screen.rows }).toEqual({ cols: 100, rows: 30 });
});

test("Given an agent with access, When it leaves, Then it can no longer use the terminal", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });

    await helper.leaveTerminal({ access });

    await expect(helper.interact({ access })).rejects.toMatchObject({ code: "access_ended" });
});

test("Given an agent whose terminal is no longer shared, When it reads the screen, Then it waits out its timeout and reports the terminal offline", async () => {
    const shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });
    await shared.stop();

    await expect(helper.interact({ access, timeoutMilliseconds: 500 })).rejects.toMatchObject({ code: "host_offline" });
});

test("Given a sharing link someone already used, When an agent joins with it, Then it is told to ask for a new link", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    await helper.joinTerminal({ link: shared.link.href });

    await expect(helper.joinTerminal({ link: shared.link.href })).rejects.toMatchObject({
        code: "sharing_link_invalid",
    });
});

test("Given a link to an origin without https, When an agent joins with it, Then the helper refuses before contacting it", async () => {
    await expect(
        helper.joinTerminal({ link: "http://clayton.example/terminal/AAAAAAAAAAAAAAAAAAAAAA#ticket=x&key=y" }),
    ).rejects.toMatchObject({ code: "invalid_link" });
});

test("Given an agent that saved its access, When a later process loads it, Then that process can use the terminal", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const accessFile = join(helperDirectory.path, "access", "terminal.json");
    await helper.saveAccess(accessFile, await helper.joinTerminal({ link: shared.link.href }));

    const access = await helper.loadAccess(accessFile);
    const result = await helper.interact({
        access,
        text: testShell.printSum("loaded", 6, 7),
        keys: ["enter"],
        waitFor: { text: "loaded-13" },
    });

    expect(result.waited).toBe("text-appeared");
    if (process.platform !== "win32") {
        expect((await stat(accessFile)).mode & 0o077).toBe(0);
    }
});

test("Given a command whose done marker the typed line does not contain, When the agent waits for the marker, Then it returns after the command's own output", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });

    // The guide's pattern: the shell joins the marker, so the echoed command line cannot match it.
    const result = await helper.interact({
        access,
        text: `${testShell.printSum("work", 20, 1)}; ${testShell.printSum("CLAYTON_DONE", 0, 0)}`,
        keys: ["enter"],
        waitFor: { text: "CLAYTON_DONE-0" },
    });

    const screen = result.screen.lines.join("\n");
    expect(result.waited).toBe("text-appeared");
    expect(screen.indexOf("work-21")).toBeLessThan(screen.lastIndexOf("CLAYTON_DONE-0"));
});

test("Given an agent that already left, When it leaves again, Then leaving succeeds", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });
    await helper.leaveTerminal({ access });

    await expect(helper.leaveTerminal({ access })).resolves.toBeUndefined();
});

test("Given a program that never stops redrawing, When an agent quits it and waits for the exit, Then the call returns with the exit code", async () => {
    await using shared = await startSharedTerminal(relay.origin, redrawingTuiCommand);
    const access = await helper.joinTerminal({ link: shared.link.href });
    // As the guide says: wait for the first frame. A key pressed before the program reads keys may never reach it.
    await helper.interact({ access, waitFor: { text: "Redrawing TUI" } });

    // Shorter than the scenario's timeout, so a wait that never sees the exit reports what the screen showed.
    const result = await helper.interact({ access, text: "q", waitFor: { exit: true }, timeoutMilliseconds: 15_000 });

    expect(result.waited, `screen:\n${result.screen.lines.join("\n")}`).toBe("program-exited");
    expect(result.exitCode).toBe(0);
});

test("Given a marker still on screen from an earlier command, When the agent waits for the same marker from a new command, Then it waits for the new one", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });
    await helper.interact({
        access,
        text: testShell.printSum("again", 1, 1),
        keys: ["enter"],
        waitFor: { text: "again-2" },
    });

    const result = await helper.interact({
        access,
        // The shell echoes the command line at once and prints its results a second later.
        text: `${testShell.pause}; ${testShell.printSum("between", 1, 2)}; ${testShell.printSum("again", 1, 1)}`,
        keys: ["enter"],
        waitFor: { text: "again-2" },
    });

    const screen = result.screen.lines.join("\n");
    expect(result.waited).toBe("text-appeared");
    expect(screen.indexOf("between-3")).toBeGreaterThan(screen.indexOf("again-2"));
    expect(screen.lastIndexOf("again-2")).toBeGreaterThan(screen.indexOf("between-3"));
});

test("Given a program that never stops redrawing, When an agent presses a key without waiting, Then the call returns at once and a later read shows the effect", async () => {
    await using shared = await startSharedTerminal(relay.origin, redrawingTuiCommand);
    const access = await helper.joinTerminal({ link: shared.link.href });

    const pressed = await helper.interact({ access, text: "b", waitFor: "nothing" });
    const after = await helper.interact({ access, waitFor: { text: "Last key: b" } });

    expect(pressed.waited).toBe("not-waited");
    expect(after.waited).toBe("text-appeared");
});

// Windows' console drops the terminal's answer to a program's OSC 7501 query, so programs there never report status.
const reportsProgramStatus = process.platform !== "win32";

test.runIf(reportsProgramStatus)(
    "Given a program that reports its status like Claude Code, When an agent starts a task and waits until it is idle or blocked, Then it learns the program needs permission",
    async () => {
        await using shared = await startSharedTerminal(relay.origin, statusReportingTuiCommand);
        const access = await helper.joinTerminal({ link: shared.link.href });
        const ready = await helper.interact({ access, waitFor: { programStatus: ["idle"] } });

        const started = await helper.interact({ access, text: "g", waitFor: { programStatus: ["idle", "blocked"] } });

        expect(ready.waited).toBe("status-reported");
        expect(started.waited).toBe("status-reported");
        expect(started.programStatus).toEqual({
            state: "blocked",
            kind: "permission",
            app: "status-tui",
            message: "Allow writing notes.txt?",
        });
        expect(started.screen.lines.join("\n")).toContain("Allow writing notes.txt? (y/n)");
    },
);

test.runIf(reportsProgramStatus)(
    "Given a program waiting for permission, When an agent grants it and waits until it is idle, Then the call waits for a report after the input",
    async () => {
        await using shared = await startSharedTerminal(relay.origin, statusReportingTuiCommand);
        const access = await helper.joinTerminal({ link: shared.link.href });
        await helper.interact({ access, text: "g", waitFor: { programStatus: ["blocked"] } });

        const granted = await helper.interact({ access, text: "y", waitFor: { programStatus: ["idle"] } });

        expect(granted.waited).toBe("status-reported");
        expect(granted.programStatus.state).toBe("idle");
        expect(granted.screen.lines.join("\n")).toContain("Task done.");
    },
);

test("Given a command that can end two ways, When an agent waits for either text, Then it learns which one appeared and what program the terminal shares", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });

    const result = await helper.interact({
        access,
        text: testShell.printSum("either", 1, 2),
        keys: ["enter"],
        waitFor: { text: ["either-99", "either-3"] },
    });

    expect(result.waited).toBe("text-appeared");
    expect(result.matchedText).toBe("either-3");
    expect(result.sharedProgram).toBe(testShell.command.join(" "));
});

test("Given one computer invitation, When the agent creates two terminals, Then both sessions work independently", async () => {
    await using directory = await temporaryStateDirectory();
    try {
        const started = await runClayton(["start", "--relay", relay.origin], directory.path);
        expect(started.code).toBe(0);
        const link = started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "";
        await using computer = await helper.openComputer({ link });
        expect(computer.list().terminals).toEqual([]);
        const profile = process.platform === "win32" ? "powershell" : "sh";
        expect(computer.list().profiles).toContainEqual(expect.objectContaining({ id: profile }));
        await using first = await computer.createTerminal(profile);
        await using second = await computer.createTerminal(profile);
        const run = (session: Helper.ComputerTerminal, marker: string, answer: number) =>
            session.interact({
                text: testShell.printSum(marker, 2, answer - 2),
                keys: ["enter"],
                waitFor: { text: `${marker}-${answer}` },
            });
        const results = await Promise.all([run(first, "first", 31), run(second, "second", 42)]);
        expect(results.map(({ matchedText }) => matchedText)).toEqual(["first-31", "second-42"]);
        expect(computer.list().terminals.map(({ id }) => id)).toEqual([first.terminalId, second.terminalId]);
        await using reopened = await computer.openTerminal(first.terminalId);
        expect((await reopened.interact()).screen.lines.join("\n")).toContain("first-31");
    } finally {
        await runClayton(["stop"], directory.path);
    }
}, 60_000);

test("Given a computer already running as many terminals as it allows, When the agent ends one, Then the computer stops listing it and the agent can open another", async () => {
    await using directory = await temporaryStateDirectory();
    try {
        const link = await startComputer(relay.origin, directory);
        await using computer = await helper.openComputer({ link: link.href });
        for (let count = 0; count < MAX_MANAGED_TERMINALS; count += 1) {
            await (await computer.createTerminal(shellProfile)).close();
        }
        await expect(computer.createTerminal(shellProfile)).rejects.toMatchObject({ code: "terminal_limit" });
        const [ended] = computer.list().terminals;

        await computer.endTerminal(ended?.id ?? "");

        expect(computer.list().terminals).toHaveLength(MAX_MANAGED_TERMINALS - 1);
        expect(computer.list().terminals.map(({ id }) => id)).not.toContain(ended?.id);
        await using replacement = await computer.createTerminal(shellProfile);
        expect((await runSum(replacement, "replaced", 42)).matchedText).toBe("replaced-42");
        // Ending a terminal that is already gone leaves the computer as the agent wants it.
        await computer.endTerminal(ended?.id ?? "");
    } finally {
        await runClayton(["stop"], directory.path);
    }
}, 120_000);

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

test("Given a session waiting for text that never comes, When the agent cancels that wait, Then the call ends at once and its next call runs", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });
    await using session = await helper.openSession({ access });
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
});

for (const shell of testShells) {
    test(`Given a ${shell.name} terminal, When an agent runs a script full of quotes that prints more than a screen and fails, Then it gets the complete output and the exit code`, async () => {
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
                  "[Console]::Error.WriteLine('failed-on-purpose')",
                  "exit 3",
              ].join("\n");

        const result = await session.run({ language: posix ? "sh" : "powershell", script });

        const lines = result.output.split(/\r?\n/u);
        expect(lines[0]).toBe(first);
        expect(lines).toContain("line-0");
        expect(lines).toContain("line-299");
        expect(result.output).toContain("failed-on-purpose");
        expect(result.exitCode).toBe(3);
    }, 90_000);
}

test("Given scripts of every length modulo three, When an agent runs them, Then each reports its own exit code", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });
    await using session = await helper.openSession({ access });
    const posix = process.platform !== "win32";

    const codes: number[] = [];
    for (const padding of ["", " ", "  "]) {
        const result = await session.run({ language: posix ? "sh" : "powershell", script: `exit 7${padding}` });
        codes.push(result.exitCode);
    }

    expect(codes).toEqual([7, 7, 7]);
});

test("Given a terminal, When an agent asks to run a script in a language that terminal does not run, Then it is told so", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });
    await using session = await helper.openSession({ access });
    const language = process.platform === "win32" ? "sh" : "powershell";

    await expect(session.run({ language, script: "echo nope" })).rejects.toMatchObject({ code: "run_unsupported" });
});

test("Given a shell shared by a path that contains a space, When an agent runs a script, Then it runs and reports its output", async ({
    skip,
}) => {
    await using directory = await temporaryStateDirectory();
    const command = await shellInPathWithSpace(directory.path);
    if (command === null) {
        skip("PowerShell 7 is not installed");
        return;
    }
    await using shared = await startSharedTerminal(relay.origin, command);
    const access = await helper.joinTerminal({ link: shared.link.href });
    await using session = await helper.openSession({ access });
    const posix = process.platform !== "win32";

    const result = await session.run({
        language: posix ? "sh" : "powershell",
        script: posix ? "echo spaced-ok" : "Write-Output 'spaced-ok'",
    });

    expect(result.output.trim()).toBe("spaced-ok");
    expect(result.exitCode).toBe(0);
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

test("Given an agent with access, When it uploads, lists and downloads a file, Then the bytes arrive unchanged without touching the terminal", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    await using folder = await temporaryStateDirectory();
    const access = await helper.joinTerminal({ link: shared.link.href });
    const bytes = new Uint8Array(300 * 1024).map((_value, index) => (index * 31) % 251);

    const saved = await helper.uploadFile({ access, directory: folder.path, name: "notes.bin", bytes });
    const listing = await helper.listFiles({ access, path: folder.path });
    const downloaded = await helper.downloadFile({ access, path: saved });

    expect(listing.entries).toEqual([
        expect.objectContaining({ name: "notes.bin", kind: "file", size: bytes.byteLength }),
    ]);
    expect(downloaded.name).toBe("notes.bin");
    expect(Buffer.from(downloaded.bytes).equals(Buffer.from(bytes))).toBe(true);
    await expect(
        helper.uploadFile({ access, directory: folder.path, name: "notes.bin", bytes: new Uint8Array([1]) }),
    ).rejects.toMatchObject({ code: expect.any(String) });
});

test("Given a file on the computer, When the agent uploads that name again asking to replace it, Then the file holds the new bytes and keeps its permissions", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    await using folder = await temporaryStateDirectory();
    const access = await helper.joinTerminal({ link: shared.link.href });
    const encode = (text: string) => new TextEncoder().encode(text);
    const saved = await helper.uploadFile({ access, directory: folder.path, name: "run.sh", bytes: encode("old") });
    if (process.platform !== "win32") {
        await chmod(saved, 0o755);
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
    await expect(
        helper.uploadFile({ access, directory: folder.path, name: "folder", bytes: encode("x"), replace: true }),
    ).rejects.toMatchObject({ code: "not_a_file" });

    expect(replaced).toBe(saved);
    expect(await readFile(saved, "utf8")).toBe("new");
    if (process.platform !== "win32") {
        expect((await stat(saved)).mode & 0o777).toBe(0o755);
    }
    const listing = await helper.listFiles({ access, path: folder.path });
    expect(listing.entries.map(({ name }) => name).sort()).toEqual(["folder", "run.sh"]);
});

test("Given an agent uploading a Buffer view, When the host verifies the upload, Then it saves only the visible bytes", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    await using folder = await temporaryStateDirectory();
    const access = await helper.joinTerminal({ link: shared.link.href });
    const storage = Buffer.alloc(64, 90);
    const bytes = storage.subarray(11, 17);
    bytes.set(Buffer.from("hello\n"));

    const saved = await helper.uploadFile({ access, directory: folder.path, name: "tiny.txt", bytes });

    expect(await readFile(saved, "utf8")).toBe("hello\n");
});
test("Given output longer than the screen, When an agent asks for history, Then it reads the lines that scrolled off", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });

    const result = await helper.interact({
        access,
        text: `node -e "for (let i = 1; i <= 80; i += 1) console.log('row-' + i)"`,
        keys: ["enter"],
        waitFor: { text: "row-80" },
        history: 200,
    });

    expect(result.waited).toBe("text-appeared");
    expect([...result.screen.history, ...result.screen.lines]).toEqual(
        expect.arrayContaining(["row-1", "row-40", "row-80"]),
    );
    expect(result.screen.lines).not.toContain("row-1");
});

test("Given an agent with its own idea of done, When it waits until a condition on the screen holds, Then the call returns as soon as it does", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });

    const result = await helper.interact({
        access,
        text: testShell.printSum("until", 2, 3),
        keys: ["enter"],
        waitFor: { until: (screen) => screen.lines.some((line) => line.trim() === "until-5") },
    });

    expect(result.waited).toBe("condition-met");
});

test("Given an agent working through many steps, When it uses one session, Then it types, reads and moves files over one connection until it closes", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    await using folder = await temporaryStateDirectory();
    const access = await helper.joinTerminal({ link: shared.link.href });
    const session = await helper.openSession({ access });

    const first = await session.interact({
        text: testShell.printSum("step", 1, 1),
        keys: ["enter"],
        waitFor: { text: "step-2" },
    });
    const saved = await session.uploadFile({
        directory: folder.path,
        name: "plan.txt",
        bytes: new TextEncoder().encode("ship it"),
    });
    const listing = await session.listFiles({ path: folder.path });
    const downloaded = await session.downloadFile({ path: saved });
    const second = await session.interact({
        text: testShell.printSum("step", 2, 2),
        keys: ["enter"],
        waitFor: { text: "step-4" },
    });
    await session.close();

    expect([first.waited, second.waited]).toEqual(["text-appeared", "text-appeared"]);
    expect(listing.entries.map((entry) => entry.name)).toEqual(["plan.txt"]);
    expect(new TextDecoder().decode(downloaded.bytes)).toBe("ship it");
    await expect(session.interact()).rejects.toMatchObject({ code: "session_closed" });
});

test("Given a session opened with a short timeout, When the agent keeps using it well past that timeout, Then the connection is still open", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });
    await using session = await helper.openSession({ access, timeoutMilliseconds: 1_000 });

    // A one-off call's connection ends 15 seconds after its timeout; a session's must not.
    await new Promise((resolve) => setTimeout(resolve, 17_000));
    const result = await session.interact({
        text: testShell.printSum("later", 4, 5),
        keys: ["enter"],
        waitFor: { text: "later-9" },
    });

    expect(result.waited).toBe("text-appeared");
}, 45_000);

test("Given a program that looks done for a moment between two steps, When an agent waits until its condition holds for a while, Then it waits for the real end", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const access = await helper.joinTerminal({ link: shared.link.href });
    const steps = [
        testShell.printSum("ready", 0, 1),
        testShell.pause,
        testShell.printSum("busy", 0, 0),
        testShell.pause,
        testShell.printSum("ready", 1, 1),
    ];
    // Done means the latest marker the program printed says ready.
    const done = (screen: Helper.TerminalScreen) =>
        screen.lines
            .findLast((line) => /^(ready|busy)-\d+$/u.test(line.trim()))
            ?.trim()
            .startsWith("ready") === true;

    const result = await helper.interact({
        access,
        text: steps.join("; "),
        keys: ["enter"],
        waitFor: { until: done, holdMilliseconds: 2_000 },
    });

    expect(result.waited).toBe("condition-met");
    expect(result.screen.lines.map((line) => line.trim())).toContain("ready-2");
});

test("Given a session waiting on a long task, When the network drops its connection, Then the session reconnects and the wait carries on", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    // The agent reaches the relay through a proxy the scenario can cut, as a network failure would.
    await using proxy = await startCuttableProxy(new URL(relay.origin));
    const link = new URL(shared.link);
    link.host = proxy.host;
    const access = await helper.joinTerminal({ link: link.href });
    await using session = await helper.openSession({ access });

    const waiting = session.interact({ waitFor: { text: "back-7" }, timeoutMilliseconds: 60_000 });
    await new Promise((resolve) => setTimeout(resolve, 500));
    proxy.cut();
    await helper.interact({
        access,
        text: testShell.printSum("back", 3, 4),
        keys: ["enter"],
        waitFor: { text: "back-7" },
    });

    const result = await waiting;
    expect(result.waited).toBe("text-appeared");
    expect(proxy.cuts()).toBeGreaterThan(0);
}, 90_000);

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
 * A shell reached through an absolute path with a space in it, the way Windows installs PowerShell 7 under
 * "Program Files". Returns null where this machine has no such shell.
 */
async function shellInPathWithSpace(directory: string): Promise<readonly string[] | null> {
    if (process.platform === "win32") {
        const installed = join(process.env["ProgramFiles"] ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe");
        return (await stat(installed).then(
            () => true,
            () => false,
        ))
            ? [installed, "-NoLogo", "-NoProfile"]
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
