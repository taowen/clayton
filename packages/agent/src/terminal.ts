import {
    ClaytonError,
    connectViewer,
    createClaytonApi,
    type FileClient,
    importTerminalKey,
    type ProgramStatus,
    type TerminalSize,
    type ViewerConnection,
} from "@clayton/client";
import xtermHeadless from "@xterm/headless";
import type { TerminalAccess } from "./access.ts";

// The package is CommonJS without statically detectable named exports; the default import is the module.
const { Terminal } = xtermHeadless;

/**
 * Programs that redraw clear the screen and then draw it again, so a read can land between the two. The screen an
 * agent gets is taken once output has paused this long, waiting at most `FRAME_WAIT_MILLISECONDS` for such a pause.
 */
const FRAME_GAP_MILLISECONDS = 25;
const FRAME_WAIT_MILLISECONDS = 250;

/** Only hosts that predate observers use this; current hosts keep the size the people chose. */
const FALLBACK_SIZE: TerminalSize = { cols: 120, rows: 40 };

/** The visible screen, one string per row with trailing spaces removed. */
export interface TerminalScreen {
    readonly title: string;
    readonly cols: number;
    readonly rows: number;
    readonly cursor: { readonly row: number; readonly col: number };
    readonly lines: readonly string[];
    /** Lines that scrolled off above the screen, oldest first, as many as were asked for; otherwise empty. */
    readonly history: readonly string[];
}

/** Lines kept above the screen, as many as the host keeps, so a reader can see output longer than one screen. */
const SCROLLBACK_LINES = 1_000;

/** A terminal this helper has open: its rendered screen, and the program's output as it arrives. */
export interface OpenTerminal {
    /** The screen as rendered so far, for checks while waiting. */
    readonly read: () => Promise<TerminalScreen>;
    /** The screen between two redraws, for what the agent sees, with `history` lines above it. */
    readonly readFrame: (history?: number) => Promise<TerminalScreen>;
    readonly sendInput: (input: string) => void;
    readonly exitCode: () => number | null;
    /** The program's latest status report, and how many reports have arrived since the terminal opened. */
    readonly programStatus: () => { readonly status: ProgramStatus; readonly reports: number };
    /** The command line the terminal was shared with; when that program exits, the shared terminal ends. */
    readonly sharedProgram: () => string | null;
    readonly sharedExecutable: () => string | null;
    /** The computer's files, when the terminal was opened with `files` and the host supports them. */
    readonly files: () => FileClient | null;
    /** Calls `listener` after each output is rendered, on each status report, and on exit; returns how to stop. */
    readonly onChange: (listener: () => void) => () => void;
    /** Why the connection ended after it opened, such as `host-restarted`; null while it is open. */
    readonly ended: () => string | null;
    /** Sends whatever input is still being encrypted, then closes the channel. */
    readonly close: () => Promise<void>;
}

interface TerminalOptions {
    /** Ask the host for the computer's files as well as the terminal. */
    readonly files?: boolean;
    /** Keep the connection until `close`, rather than only as long as one call may take. */
    readonly untilClosed?: boolean;
}

/** Failures of the network, not of the terminal or the access, that one more attempt often gets past. */
const TRANSIENT_CODES = new Set(["network_unavailable", "connection_lost", "operation_timed_out"]);

/**
 * Opens an encrypted channel as an observer and renders the screen from the host's snapshot and later output. The
 * person may have just run `clayton share`, whose connection can follow the link by a moment, so an offline host is
 * awaited until the timeout. Opening sends nothing to the terminal, so a network failure is retried once while time
 * remains.
 */
export async function openTerminal(
    access: TerminalAccess,
    timeout: number,
    outer: AbortSignal | undefined,
    options: TerminalOptions = {},
): Promise<OpenTerminal> {
    const startedAt = Date.now();
    try {
        return await openOnce(access, timeout, outer, options);
    } catch (error) {
        const remaining = timeout - (Date.now() - startedAt);
        if (
            !(error instanceof ClaytonError && TRANSIENT_CODES.has(error.code)) ||
            remaining < 1_000 ||
            outer?.aborted
        ) {
            throw error;
        }
        return await openOnce(access, remaining, outer, options);
    }
}

async function openOnce(
    access: TerminalAccess,
    timeout: number,
    outer: AbortSignal | undefined,
    options: TerminalOptions,
): Promise<OpenTerminal> {
    const lifetime = new AbortController();
    // A one-off call's connection ends shortly after its own timeout; a session's lasts until the session closes.
    const signal = AbortSignal.any([
        lifetime.signal,
        ...(options.untilClosed === true ? [] : [AbortSignal.timeout(timeout + 15_000)]),
        ...optional(outer),
    ]);
    const screen = new Terminal({
        cols: FALLBACK_SIZE.cols,
        rows: FALLBACK_SIZE.rows,
        scrollback: SCROLLBACK_LINES,
        allowProposedApi: true,
    });
    const listeners = new Set<() => void>();
    const announce = () => {
        for (const listener of listeners) {
            listener();
        }
    };
    const written = (data: string) =>
        new Promise<void>((resolve) => {
            screen.write(data, resolve);
        });
    let title = "";
    let program: string | null = null;
    let executable: string | null = null;
    let lastOutputAt = 0;
    let exitCode: number | null = null;
    let programStatus: ProgramStatus = { state: "none" };
    let statusReports = 0;
    // The host sends the current status right after the snapshot; reports count only after that.
    let statusAwaited = false;
    let hostOffline = false;
    let endedBecause: string | null = null;
    let connection: ViewerConnection | null = null;
    const release = () => {
        connection?.close();
        lifetime.abort();
        screen.dispose();
    };

    const ready = new Promise<void>((resolve, reject) => {
        void importTerminalKey(access.encryptionSecret, access.computerId)
            .then((key) =>
                connectViewer({
                    api: createClaytonApi(access.origin, fetch),
                    origin: access.origin,
                    computerId: access.computerId,
                    deviceCredential: access.deviceCredential,
                    key,
                    size: FALLBACK_SIZE,
                    passive: true,
                    fileExplorer: options.files === true,
                    signal,
                    events: {
                        onHostOffline: () => {
                            hostOffline = true;
                        },
                        onSnapshot: (snapshot) => {
                            title = snapshot.title;
                            program = snapshot.program ?? null;
                            executable = snapshot.executable ?? null;
                            statusAwaited = true;
                            screen.reset();
                            screen.resize(snapshot.size.cols, snapshot.size.rows);
                            void written(snapshot.data).then(() => resolve());
                        },
                        onOutput: (data) => {
                            lastOutputAt = Date.now();
                            void written(data).then(announce);
                        },
                        onResized: (size) => screen.resize(size.cols, size.rows),
                        onExited: (code) => {
                            exitCode = code;
                            announce();
                        },
                        onProgramStatus: (status) => {
                            programStatus = status;
                            if (statusAwaited) {
                                statusAwaited = false;
                            } else {
                                statusReports += 1;
                            }
                            // Output before the report may still be rendering; announce once it has.
                            void written("").then(announce);
                        },
                        onClosed: (closure) => {
                            endedBecause = closure.kind;
                            if (closure.kind === "access-ended") {
                                reject(new ClaytonError("access_ended", "This agent no longer has access."));
                            } else if (closure.kind !== "closed") {
                                reject(
                                    new ClaytonError(
                                        "connection_lost",
                                        `The terminal connection ended (${closure.kind}).`,
                                    ),
                                );
                            }
                            announce();
                        },
                    },
                }),
            )
            .then((opened) => {
                connection = opened;
            }, reject);
    });
    try {
        await withTimeout(ready, timeout, () =>
            hostOffline
                ? new ClaytonError("host_offline", "The terminal is not shared right now.")
                : new ClaytonError("operation_timed_out", "Timed out waiting for the terminal."),
        );
    } catch (error) {
        release();
        throw error;
    }
    return {
        read: async () => {
            await written("");
            return readScreen(screen, title);
        },
        readFrame: async (history = 0) => {
            const deadline = Date.now() + FRAME_WAIT_MILLISECONDS;
            for (let quiet = Date.now() - lastOutputAt; quiet < FRAME_GAP_MILLISECONDS && Date.now() < deadline; ) {
                await new Promise((resolve) => setTimeout(resolve, FRAME_GAP_MILLISECONDS - quiet));
                quiet = Date.now() - lastOutputAt;
            }
            await written("");
            return readScreen(screen, title, history);
        },
        sendInput: (input) => connection?.sendInput(input),
        exitCode: () => exitCode,
        programStatus: () => ({ status: programStatus, reports: statusReports }),
        sharedProgram: () => program,
        sharedExecutable: () => executable,
        ended: () => endedBecause,
        files: () => connection?.files ?? null,
        onChange: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        },
        close: async () => {
            try {
                await connection?.drain();
            } finally {
                release();
            }
        },
    };
}

function readScreen(screen: InstanceType<typeof Terminal>, title: string, history = 0): TerminalScreen {
    const buffer = screen.buffer.active;
    const above: string[] = [];
    for (let row = Math.max(buffer.viewportY - history, 0); row < buffer.viewportY; row += 1) {
        above.push((buffer.getLine(row)?.translateToString(true) ?? "").trimEnd());
    }
    const lines: string[] = [];
    for (let row = 0; row < screen.rows; row += 1) {
        // translateToString only drops never-written cells; spaces a program printed, such as after a prompt, stay.
        lines.push((buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "").trimEnd());
    }
    return {
        title,
        cols: screen.cols,
        rows: screen.rows,
        cursor: { row: buffer.cursorY, col: buffer.cursorX },
        lines,
        history: above,
    };
}

function optional(signal: AbortSignal | undefined): AbortSignal[] {
    return signal === undefined ? [] : [signal];
}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number, timedOut: () => ClaytonError): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(timedOut()), milliseconds);
            }),
        ]);
    } finally {
        clearTimeout(timer);
    }
}
