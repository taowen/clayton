import { basename } from "node:path";
import {
    type HostMessage,
    MAX_OUTPUT_CHUNK_LENGTH,
    MAX_PROGRAM_LENGTH,
    MAX_SNAPSHOT_CHUNK_LENGTH,
    MAX_TERMINAL_COLUMNS,
    MAX_TERMINAL_ROWS,
    type ProgramStatus,
    TERMINAL_SCROLLBACK_ROWS,
    type TerminalSize,
} from "@clayton/client";
import * as pty from "@lydell/node-pty";
import xtermSerialize from "@xterm/addon-serialize";
import xtermHeadless from "@xterm/headless";
import { PROGRAM_STATUS_OSC, PROGRAM_STATUS_REPLY, readProgramStatusSignal } from "./program-status.ts";
import { chunkText } from "./text-chunks.ts";

// Both xterm packages are CommonJS without statically detectable named exports; the default import is the module.
const { Terminal } = xtermHeadless;
const { SerializeAddon } = xtermSerialize;

const SNAPSHOT_BYTE_TARGET = 1024 * 1024;

function snapshotData(serializer: InstanceType<typeof SerializeAddon>): string {
    let scrollback = TERMINAL_SCROLLBACK_ROWS;
    while (true) {
        const data = serializer.serialize({ scrollback });
        // Keep a complete screen even when the screen alone exceeds the history budget.
        if (scrollback === 0 || Buffer.byteLength(data) <= SNAPSHOT_BYTE_TARGET) {
            return data;
        }
        scrollback = Math.floor(scrollback / 2);
    }
}

export interface TerminalSessionOptions {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly size: TerminalSize;
    readonly terminalProcess?: TerminalProcess | undefined;
    /** Delivers a message to one viewer: a browser or agent channel, or a local terminal attached to the host. */
    readonly send: (channel: string, message: HostMessage) => void;
}

export interface TerminalProcess {
    readonly write: (data: string) => void;
    readonly resize: (columns: number, rows: number) => void;
    readonly onData: (listener: (data: string) => void) => void;
    readonly onExit: (listener: (event: { readonly exitCode: number }) => void) => void;
    readonly kill: () => void;
}

export interface TerminalSession {
    /** Sends the viewer a snapshot of the screen, then streams every later change to it. */
    readonly attachViewer: (channel: string, viewer: Viewer) => void;
    readonly detachViewer: (channel: string) => void;
    /** Detaches every viewer whose channel `matches`, for example every remote one after the relay dropped. */
    readonly detachViewers: (matches: (channel: string) => boolean) => void;
    readonly viewerChannels: () => readonly string[];
    readonly inputFromViewer: (channel: string, data: string) => void;
    readonly sendInput: (data: string) => void;
    readonly resizeFromViewer: (channel: string, size: TerminalSize) => void;
    readonly exited: Promise<number>;
    readonly terminate: () => void;
}

/**
 * A participant's screen size competes for the terminal's size; an observer, such as an AI agent, reads and types at
 * whatever size the participants chose.
 */
type Participation = { readonly kind: "participant"; readonly size: TerminalSize } | { readonly kind: "observer" };

/** How a viewer takes part, and whether it understands the program's status reports. */
export interface Viewer {
    readonly participation: Participation;
    readonly followsProgramStatus: boolean;
    readonly fileExplorerRoot?: string;
}

/** A viewer waits for its snapshot while later output is held back for it, then follows the terminal live. */
type ViewerState = Viewer &
    (
        | { readonly kind: "catching-up"; readonly attachment: number; readonly pending: readonly string[] }
        | { readonly kind: "live" }
    );

/**
 * Runs one command in a pseudo-terminal and shares it with viewers. A headless terminal mirrors the screen so a viewer
 * that joins later starts from a faithful snapshot. The PTY size follows whichever participant was active most
 * recently, like tmux's `window-size latest`.
 */
export function startTerminalSession(options: TerminalSessionOptions): TerminalSession {
    const { send } = options;
    const viewers = new Map<string, ViewerState>();
    let attachments = 0;
    let size = clampSize(options.size);
    let active: string | null = null;
    let title = "";
    let programStatus: ProgramStatus = { state: "none" };

    const windows = process.platform === "win32";
    const program = [options.command, ...options.args].join(" ").slice(0, MAX_PROGRAM_LENGTH);
    const executable = basename(options.command).slice(0, MAX_PROGRAM_LENGTH);
    const child =
        options.terminalProcess ??
        pty.spawn(options.command, [...options.args], {
            // The system ConPTY backend can leave a headless console behind after the shell exits.
            useConptyDll: windows,
            name: "xterm-256color",
            cols: size.cols,
            rows: size.rows,
            cwd: options.cwd,
            env: { ...options.env, CLAYTON: "1" },
        });
    const screen = new Terminal({
        cols: size.cols,
        rows: size.rows,
        scrollback: TERMINAL_SCROLLBACK_ROWS,
        allowProposedApi: true,
    });
    const serializer = new SerializeAddon();
    screen.loadAddon(serializer);
    if (options.terminalProcess !== undefined) {
        child.resize(size.cols, size.rows);
    } else if (windows) {
        // ConPTY needs cursor-position replies even if no interactive terminal is attached.
        screen.onData((reply) => {
            if (reply.startsWith("\u001b[") && /^\d+;\d+R$/u.test(reply.slice(2))) {
                child.write(reply);
            }
        });
    }
    screen.onTitleChange((next) => {
        title = next.slice(0, 256);
    });
    // The headless terminal parses output in order, so a report reaches viewers after the output that preceded it.
    screen.parser.registerOscHandler(PROGRAM_STATUS_OSC, (payload) => {
        const signal = readProgramStatusSignal(payload);
        switch (signal.kind) {
            case "query":
                child.write(PROGRAM_STATUS_REPLY);
                break;
            case "report":
                programStatus = signal.status;
                for (const [channel, viewer] of viewers) {
                    if (viewer.kind === "live" && viewer.followsProgramStatus) {
                        send(channel, { kind: "status", status: programStatus });
                    }
                }
                break;
            case "ignored":
                break;
            default:
                return signal satisfies never;
        }
        return true;
    });

    const resize = (next: TerminalSize) => {
        const clamped = clampSize(next);
        if (clamped.cols === size.cols && clamped.rows === size.rows) {
            return;
        }
        size = clamped;
        child.resize(size.cols, size.rows);
        screen.resize(size.cols, size.rows);
        for (const [channel, viewer] of viewers) {
            if (viewer.kind === "live") {
                send(channel, { kind: "resized", size });
            }
        }
    };

    const activate = (client: string, clientSize: TerminalSize) => {
        active = client;
        resize(clientSize);
    };

    child.onData((data) => {
        screen.write(data);
        for (const [channel, viewer] of viewers) {
            if (viewer.kind === "catching-up") {
                viewers.set(channel, { ...viewer, pending: [...viewer.pending, data] });
            } else {
                for (const chunk of chunkText(data, MAX_OUTPUT_CHUNK_LENGTH)) {
                    send(channel, { kind: "output", data: chunk });
                }
            }
        }
    });

    const exited = new Promise<number>((resolve) => {
        child.onExit(({ exitCode }) => {
            for (const [channel, viewer] of viewers) {
                if (viewer.kind === "live") {
                    send(channel, { kind: "exited", exitCode });
                }
            }
            viewers.clear();
            screen.dispose();
            resolve(exitCode);
        });
    });

    // The terminal keeps its size until another participant becomes active.
    const fallBackFrom = (channel: string) => {
        if (active === channel) {
            active = null;
        }
    };

    return {
        attachViewer: (channel, viewer) => {
            attachments += 1;
            const attachment = attachments;
            viewers.set(channel, { ...viewer, kind: "catching-up", attachment, pending: [] });
            if (viewer.participation.kind === "participant") {
                activate(channel, viewer.participation.size);
            }
            // Earlier output is already queued in the headless terminal; the snapshot is taken after it is parsed,
            // and output that arrives meanwhile is held back for this viewer until the snapshot is sent.
            screen.write("", () => {
                const state = viewers.get(channel);
                if (state?.kind !== "catching-up" || state.attachment !== attachment) {
                    return;
                }
                const [first = "", ...rest] = chunkText(snapshotData(serializer), MAX_SNAPSHOT_CHUNK_LENGTH);
                send(channel, {
                    kind: "snapshot",
                    ...(viewer.fileExplorerRoot === undefined ? {} : { fileExplorerRoot: viewer.fileExplorerRoot }),
                    size,
                    title,
                    program,
                    executable,
                    data: first,
                });
                if (state.followsProgramStatus) {
                    send(channel, { kind: "status", status: programStatus });
                }
                for (const chunk of [
                    ...rest,
                    ...state.pending.flatMap((data) => chunkText(data, MAX_OUTPUT_CHUNK_LENGTH)),
                ]) {
                    send(channel, { kind: "output", data: chunk });
                }
                viewers.set(channel, {
                    kind: "live",
                    participation: state.participation,
                    followsProgramStatus: state.followsProgramStatus,
                });
            });
        },
        detachViewer: (channel) => {
            viewers.delete(channel);
            fallBackFrom(channel);
        },
        detachViewers: (matches) => {
            for (const channel of [...viewers.keys()].filter(matches)) {
                viewers.delete(channel);
                fallBackFrom(channel);
            }
        },
        viewerChannels: () => [...viewers.keys()],
        inputFromViewer: (channel, data) => {
            const viewer = viewers.get(channel);
            if (viewer === undefined) {
                return;
            }
            if (viewer.participation.kind === "participant" && active !== channel) {
                activate(channel, viewer.participation.size);
            }
            child.write(data);
        },
        sendInput: (data) => {
            child.write(data);
        },
        resizeFromViewer: (channel, viewerSize) => {
            const viewer = viewers.get(channel);
            if (viewer === undefined || viewer.participation.kind === "observer") {
                return;
            }
            viewers.set(channel, { ...viewer, participation: { kind: "participant", size: viewerSize } });
            if (active === channel) {
                resize(viewerSize);
            }
        },
        exited,
        terminate: () => child.kill(),
    };
}

function clampSize(size: TerminalSize): TerminalSize {
    return {
        cols: Math.min(Math.max(size.cols, 2), MAX_TERMINAL_COLUMNS),
        rows: Math.min(Math.max(size.rows, 1), MAX_TERMINAL_ROWS),
    };
}
