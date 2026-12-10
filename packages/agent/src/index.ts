import { ClaytonError, createClaytonApi } from "@clayton/client";
import { parseAccess, type TerminalAccess } from "./access.ts";
import {
    DEFAULT_TIMEOUT_MILLISECONDS,
    type InteractOptions,
    type InteractResult,
    performInteraction,
    timeoutOf,
} from "./interaction.ts";
import { parseLink } from "./link.ts";
import { openTerminal } from "./terminal.ts";

export type { FileTarget, FileTargetEntry, ProgramState, ProgramStatus } from "@clayton/client";
export {
    type ComputerAccess,
    loadAccess,
    loadComputerAccess,
    saveAccess,
    saveComputerAccess,
    type TerminalAccess,
} from "./access.ts";
export { type Computer, type ComputerTerminal, joinComputer, openComputer } from "./computer.ts";
export { type DirectoryContents, downloadFile, type FileEntry, listFiles, uploadFile } from "./files.ts";
export type { InteractOptions, InteractResult } from "./interaction.ts";
export type { Key } from "./keys.ts";
export type { RunOptions, RunResult } from "./run.ts";
export { openSession, type Session } from "./session.ts";
export type { TerminalScreen } from "./terminal.ts";
export type { WaitFor, WaitOutcome } from "./wait.ts";

/**
 * Joins a shared terminal with a one-time sharing link and returns the access to keep. The link's fragment holds the
 * encryption secret; only the one-time ticket is sent to Clayton.
 */
export async function joinTerminal(options: {
    /** The sharing link exactly as shared: the full URL, including the fragment after `#`. */
    readonly link: string;
    /** How the device list shows this agent, such as "<agent name> · <operating system>". */
    readonly label?: string;
    readonly signal?: AbortSignal;
}): Promise<TerminalAccess> {
    const signal = options.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MILLISECONDS);
    const link = parseLink(options.link.trim());
    const joined = await createClaytonApi(link.origin, fetch).joinDevice(
        link.computerId,
        { ticket: link.ticket, label: options.label ?? "AI agent" },
        signal,
    );
    return {
        version: 1,
        origin: link.origin,
        computerId: link.computerId,
        deviceId: joined.deviceId,
        deviceCredential: joined.deviceCredential,
        encryptionSecret: link.encryptionSecret,
        accessExpiresAt: joined.accessExpiresAt,
    };
}

/**
 * Opens the terminal, optionally types `text` and presses `keys`, each sent on its own so a program does not take them
 * for a paste, waits, and returns the screen. With input it waits by default until output settles for a second;
 * `waitFor` can wait for text, your own condition, the program to exit, or nothing. It never changes the terminal's
 * size: it reads at the size the people using the terminal chose. For many steps, `openSession` keeps one connection.
 */
export async function interact(
    options: InteractOptions & { readonly access: TerminalAccess; readonly signal?: AbortSignal },
): Promise<InteractResult> {
    const terminal = await openTerminal(parseAccess(options.access), timeoutOf(options), options.signal);
    try {
        // One call, one connection: a connection that ends is reported, not reopened.
        return await performInteraction({ current: () => terminal, reopen: async () => null }, options);
    } finally {
        await terminal.close();
    }
}

/**
 * Ends this agent's access; the people using the terminal see it leave the device list. Leaving again, or after the
 * access already ended, succeeds too.
 */
export async function leaveTerminal(options: {
    readonly access: TerminalAccess;
    readonly signal?: AbortSignal;
}): Promise<void> {
    const access = parseAccess(options.access);
    try {
        await createClaytonApi(access.origin, fetch).endDevice(
            access.computerId,
            access.deviceCredential,
            access.deviceId,
            options.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MILLISECONDS),
        );
    } catch (error) {
        if (error instanceof ClaytonError && (error.code === "access_ended" || error.code === "unauthorized")) {
            return;
        }
        throw error;
    }
}
