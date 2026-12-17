import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createClaytonApi, generateEncryptionSecret, generateSecret, managementLink } from "@clayton/client";
import {
    computerIdFromLink,
    type LocalRelay,
    openPrimaryTerminal,
    runClayton,
    startLocalRelay,
    startSharedTerminal,
    statusReportingTuiCommand,
    temporaryStateDirectory,
    testShell,
    testShells,
} from "@clayton/test-support";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createIdentityStore } from "../src/state/identity-store.ts";
import { joinAsViewer, joinDevice } from "./support/test-viewer.ts";

let relay: LocalRelay;

beforeAll(async () => {
    relay = await startLocalRelay();
});

afterAll(async () => {
    await relay.close();
});

test.each(testShells)(
    "Given a viewer typing in a shared $name, When a second viewer joins, Then it starts from the same screen",
    async (shell) => {
        await using shared = await startSharedTerminal(relay.origin, shell.command);
        const first = await joinAsViewer(shared.link);
        first.connection.sendInput(`${shell.printSum("before", 1, 1)}\r`);
        await first.waitForScreen(/before-2/u);

        const second = await joinAsViewer(await secondLink(relay.origin, shared.stateDirectory));

        await second.waitForScreen(/before-2/u);
    },
);

test("Given a terminal with thousands of output rows, When a viewer joins, Then it receives earlier output and the current screen", async () => {
    await using shared = await startSharedTerminal(relay.origin, [
        process.execPath,
        "-e",
        'for (let i = 0; i < 3000; i++) console.log("history-row-" + i); process.stdin.resume()',
    ]);
    const first = await joinAsViewer(shared.link);
    await first.waitForScreen(/history-row-2999/u);

    const late = await joinAsViewer(await secondLink(relay.origin, shared.stateDirectory));
    await late.waitForScreen(/history-row-2999/u);
    expect(late.screen()).toMatch(/history-row-100\r?\n/u);
});

test("Given a person viewing a shared terminal, When an observer such as an AI agent joins and types, Then the terminal keeps the person's size", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const person = await joinAsViewer(shared.link, { cols: 80, rows: 24 });
    person.connection.sendInput(`${testShell.printSum("person", 1, 2)}\r`);
    await person.waitForScreen(/person-3/u);
    const observerLink = await secondLink(relay.origin, shared.stateDirectory);

    const observer = await joinAsViewer(observerLink, { cols: 132, rows: 50 }, { passive: true });
    observer.connection.sendInput(`${testShell.printSum("observer", 2, 3)}\r`);
    await person.waitForScreen(/observer-5/u);

    expect(observer.size()).toEqual({ cols: 80, rows: 24 });
    expect(person.size()).toEqual({ cols: 80, rows: 24 });
});

// Windows' console drops the terminal's answer to a program's OSC 7501 query, so programs there never report status.
const reportsProgramStatus = process.platform !== "win32";

test.runIf(reportsProgramStatus)(
    "Given a program that reports its status like Claude Code, When current, late, and legacy viewers watch it, Then each receives only its supported status",
    async () => {
        await using shared = await startSharedTerminal(relay.origin, statusReportingTuiCommand);
        const current = await joinAsViewer(shared.link);
        const legacy = await joinAsViewer(await secondLink(relay.origin, shared.stateDirectory), undefined, {
            followProgramStatus: false,
        });
        await current.waitForScreen(/Program status: supported/u);
        await current.waitForProgramStatus((status) => status.state === "idle");

        current.connection.sendInput("g");
        expect(await current.waitForProgramStatus((status) => status.state === "blocked")).toEqual({
            state: "blocked",
            kind: "permission",
            app: "status-tui",
            message: "Allow writing notes.txt?",
        });
        await legacy.waitForScreen(/Allow writing notes\.txt\?/u);
        expect(legacy.programStatuses()).toEqual([]);

        const late = await joinAsViewer(await secondLink(relay.origin, shared.stateDirectory));
        await late.waitForProgramStatus((status) => status.state === "blocked");
        expect(late.programStatuses()).toEqual([expect.objectContaining({ state: "blocked", kind: "permission" })]);

        current.connection.sendInput("y");
        await current.waitForProgramStatus((status) => status.state === "done");
    },
);

test.runIf(process.platform === "win32")(
    "Given Windows with PowerShell 7 installed, When clayton share runs without a command, Then it shares PowerShell 7",
    async () => {
        await using shared = await startSharedTerminal(relay.origin, []);
        const viewer = await joinAsViewer(shared.link);

        viewer.connection.sendInput('Write-Output ("powershell-" + $PSVersionTable.PSVersion.Major)\r');

        await viewer.waitForScreen(/powershell-7/u);
    },
);

test("Given a viewer of a shared terminal, When the owner revokes all access, Then the viewer and the sharing process lose access", async () => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const viewer = await joinAsViewer(shared.link);
    viewer.connection.sendInput(`${testShell.printSum("live", 2, 2)}\r`);
    await viewer.waitForScreen(/live-4/u);

    const revoke = await runClayton(["revoke-all-access"], shared.stateDirectory);

    expect(revoke).toMatchObject({ code: 0, stdout: expect.stringMatching(/lost access/u) });
    expect((await viewer.closed).kind).not.toBe("closed");
    await expect(
        viewer.api.createConnectionTicket(
            computerIdFromLink(shared.link),
            viewer.deviceCredential,
            AbortSignal.timeout(10_000),
        ),
    ).rejects.toMatchObject({
        code: "access_ended",
    });
    await shared.waitForStatus(null);
});

test("Given two clayton share processes starting together on a new computer, When the owner revokes all access, Then no device of either keeps access", async () => {
    await using state = await temporaryStateDirectory();
    const stateDirectory = state.path;
    const shares = await Promise.all([
        startSharedTerminal(relay.origin, testShell.command, { stateDirectory }),
        startSharedTerminal(relay.origin, testShell.command, { stateDirectory }),
    ]);
    try {
        const devices = await Promise.all(shares.map((shared) => joinDevice(shared.link)));

        const revoke = await runClayton(["revoke-all-access"], stateDirectory);

        expect(revoke.code).toBe(0);
        expect(await Promise.all(devices.map((device) => device.canConnect()))).toEqual([false, false]);
    } finally {
        await Promise.all(shares.map((shared) => shared.stop()));
    }
});

test("Given a computer that shared through two relays, When the owner revokes all access, Then devices on both relays lose access", async () => {
    const otherRelay = await startLocalRelay();
    await using state = await temporaryStateDirectory();
    const stateDirectory = state.path;
    const onFirst = await startSharedTerminal(relay.origin, testShell.command, { stateDirectory });
    const firstDevice = await joinDevice(await computerInvitation(relay.origin, stateDirectory));
    await onFirst.stop();
    const onSecond = await startSharedTerminal(otherRelay.origin, testShell.command, { stateDirectory });
    try {
        const devices = [firstDevice, await joinDevice(await computerInvitation(otherRelay.origin, stateDirectory))];

        const revoke = await runClayton(["revoke-all-access"], stateDirectory);

        expect(revoke.code).toBe(0);
        expect(await Promise.all(devices.map((device) => device.canConnect()))).toEqual([false, false]);
    } finally {
        await onSecond.stop();
        await otherRelay.close();
    }
});

test("Given a revocation the relay applied before the CLI could save its result, When the owner revokes all access again, Then it completes and the computer can share again", async () => {
    await using state = await temporaryStateDirectory();
    const first = await startSharedTerminal(relay.origin, testShell.command, { stateDirectory: state.path });
    const earlierDevice = await joinDevice(await computerInvitation(relay.origin, state.path));
    await first.stop();
    // What `revoke-all-access` saves before it asks the relay: the successor credential and encryption secret.
    const identityFile = join(
        state.path,
        "management",
        "identities",
        (await readdir(join(state.path, "management", "identities")))[0] ?? "",
    );
    const identity: Record<string, unknown> = JSON.parse(await readFile(identityFile, "utf8"));
    const successor = generateSecret("computerCredential");
    await writeFile(
        identityFile,
        JSON.stringify({
            ...identity,
            pendingRevocation: { computerCredential: successor, encryptionSecret: generateEncryptionSecret() },
        }),
        { mode: 0o600 },
    );
    // The relay applies it; the CLI is interrupted before saving the outcome.
    const applied = await fetch(
        new URL(`/api/v1/computers/${String(identity["computerId"])}/revocations`, relay.origin),
        {
            method: "POST",
            headers: {
                authorization: `Bearer ${String(identity["computerCredential"])}`,
                "content-type": "application/json",
            },
            body: JSON.stringify({ successor }),
        },
    );
    expect(applied.status).toBe(201);

    const revoke = await runClayton(["revoke-all-access"], state.path);

    expect(revoke).toMatchObject({ code: 0 });
    expect(await earlierDevice.canConnect()).toBe(false);
    await using again = await startSharedTerminal(relay.origin, testShell.command, { stateDirectory: state.path });
    const viewer = await joinAsViewer(again.link);
    viewer.connection.sendInput(`${testShell.printSum("recovered", 2, 3)}\r`);
    await viewer.waitForScreen(/recovered-5/u);
});

/** Issues another sharing link for the same Computer with the identity `clayton share` saved. */
async function secondLink(relayOrigin: string, stateDirectory: string): Promise<URL> {
    const identity = await createIdentityStore(join(stateDirectory, "management")).read(relayOrigin);
    if (identity === null) {
        throw new Error("clayton share saved no identity");
    }
    const { ticket } = await createClaytonApi(relayOrigin, fetch).createSharingLink(
        identity.computerId,
        identity.computerCredential,
        { term: "1h" },
        AbortSignal.timeout(10_000),
    );
    return await openPrimaryTerminal(
        new URL(
            managementLink(relayOrigin, identity.computerId, { ticket, encryptionSecret: identity.encryptionSecret }),
        ),
    );
}

async function computerInvitation(origin: string, directory: string): Promise<URL> {
    const started = await runClayton(["start", "--relay", origin], directory);
    expect(started.code).toBe(0);
    return new URL(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
}
