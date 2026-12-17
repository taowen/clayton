import { ClaytonError } from "@clayton/client";
import { parseAccess, type TerminalAccess } from "./access.ts";
import { type DirectoryContents, downloadIn, listIn, transferTimeout, uploadIn } from "./files.ts";
import {
    connectionEndedError,
    type InteractOptions,
    type InteractResult,
    performInteraction,
    timeoutOf,
} from "./interaction.ts";
import { type RunOptions, type RunResult, runScript } from "./run.ts";
import { type OpenTerminal, openTerminal } from "./terminal.ts";

/** Per-call options for files in a session. */
interface TransferOptions {
    /** How long the transfer may take: 60 seconds by default, at most 600. */
    readonly timeoutMilliseconds?: number;
    readonly signal?: AbortSignal;
}

/**
 * One open connection to the terminal for many steps: reading, typing, waiting and files, without joining the
 * terminal again for each. Calls run one at a time, in the order made. Close it when done; `await using` does that.
 */
export interface Session extends AsyncDisposable {
    readonly interact: (options?: InteractOptions) => Promise<InteractResult>;
    readonly listFiles: (options?: TransferOptions & { readonly path?: string }) => Promise<DirectoryContents>;
    readonly downloadFile: (
        options: TransferOptions & { readonly path: string },
    ) => Promise<{ readonly name: string; readonly bytes: Uint8Array }>;
    readonly uploadFile: (
        options: TransferOptions & {
            readonly directory: string;
            readonly name: string;
            readonly bytes: Uint8Array;
            /** Replace a regular file of the same name instead of failing with `file_exists`. */
            readonly replace?: boolean;
        },
    ) => Promise<string>;
    /**
     * Runs a script in a child process of the terminal's shell and returns its exit code and complete output, without
     * quoting: PowerShell in PowerShell and Command Prompt terminals, sh in sh, bash, zsh and WSL terminals.
     */
    readonly run: (options: RunOptions) => Promise<RunResult>;
    /** Sends what is still queued, then closes the connection. Closing again does nothing. */
    readonly close: () => Promise<void>;
}

/**
 * Opens the terminal once for a sequence of steps, such as driving a program through a long task. When the connection
 * drops, for example on a network failure or because the person restarted Clayton, the session opens it again and
 * carries on, including in the middle of a wait. When access has ended, calls fail with `access_ended`; a terminal
 * opened through a computer first asks the computer for new access, as long as the computer's access lasts.
 */
export async function openSession(options: SessionOptions): Promise<Session> {
    return await startSession(options, null);
}

interface SessionOptions {
    readonly access: TerminalAccess;
    /** How long to wait for the terminal to open, now and after a drop: 30 seconds by default, at most 600. */
    readonly timeoutMilliseconds?: number;
    /** Aborting it cancels the opening and ends the session. */
    readonly signal?: AbortSignal;
}

/**
 * Opens a session whose access can be renewed. A terminal opened through a computer holds shorter access than the
 * computer itself; when that access ends, `renew` asks the computer for new access and the session carries on with
 * it. Without `renew`, or when renewing fails, ended access ends the session.
 */
export async function startSession(
    options: SessionOptions,
    renew: (() => Promise<TerminalAccess>) | null,
): Promise<Session> {
    let access = parseAccess(options.access);
    const open = () => openTerminal(access, timeoutOf(options), options.signal, { files: true, untilClosed: true });
    let terminal = await open();
    let queue: Promise<unknown> = Promise.resolve();
    let closed: Promise<void> | null = null;
    const reopen = async (reason: string): Promise<OpenTerminal | null> => {
        if (closed !== null || reason === "closed") {
            return null;
        }
        if (reason === "access-ended") {
            if (renew === null) {
                return null;
            }
            const renewed = await renew().catch(() => null);
            if (renewed === null) {
                return null;
            }
            access = parseAccess(renewed);
        }
        await terminal.close().catch(() => undefined);
        terminal = await open();
        return terminal;
    };
    const live = async (): Promise<OpenTerminal> => {
        const ended = terminal.ended();
        if (ended === null) {
            return terminal;
        }
        const reopened = await reopen(ended);
        if (reopened === null) {
            throw connectionEndedError(ended);
        }
        return reopened;
    };
    const serially = <T>(work: (current: OpenTerminal) => Promise<T>): Promise<T> => {
        const result = queue.then(async () => {
            if (closed !== null) {
                throw new ClaytonError("session_closed", "This session is closed. Open a new one.");
            }
            return await work(await live());
        });
        queue = result.catch(() => undefined);
        return result;
    };
    const signalFor = (transfer: TransferOptions) =>
        AbortSignal.any([
            AbortSignal.timeout(transferTimeout(transfer)),
            ...(transfer.signal === undefined ? [] : [transfer.signal]),
        ]);
    const close = () => {
        closed ??= queue.then(() => terminal.close());
        return closed;
    };
    return {
        interact: (interaction = {}) =>
            serially(() => performInteraction({ current: () => terminal, reopen }, interaction)),
        listFiles: (transfer = {}) => serially((current) => listIn(current, transfer.path, signalFor(transfer))),
        downloadFile: (transfer) => serially((current) => downloadIn(current, transfer.path, signalFor(transfer))),
        uploadFile: (transfer) =>
            serially((current) =>
                uploadIn(
                    current,
                    transfer.directory,
                    transfer.name,
                    transfer.bytes,
                    signalFor(transfer),
                    transfer.replace === true,
                ),
            ),
        run: (options) => serially(() => runScript({ current: () => terminal, reopen }, options)),
        close,
        [Symbol.asyncDispose]: close,
    };
}
