import * as v from "valibot";
import { apiPaths } from "./api.ts";
import { type ClaytonApi, webSocketUrl } from "./api-client.ts";
import { createChannelCipher, E2EError, type TerminalKey } from "./encryption.ts";
import { ClaytonCancellationError, ClaytonError, ClaytonTimeoutError } from "./errors.ts";
import { createFileClient, type FileClient } from "./file-client.ts";
import { FILE_EXPLORER_FEATURE } from "./files.ts";
import { generateIdentifier } from "./identifiers.ts";
import {
    closeCodes,
    decodeFrame,
    HEARTBEAT_INTERVAL_MILLISECONDS,
    HEARTBEAT_REQUEST,
    HEARTBEAT_RESPONSE,
    HEARTBEAT_TIMEOUT_MILLISECONDS,
    relayToViewerFrameSchema,
} from "./relay-frames.ts";
import { type ManagementReply, type ManagementRequest, TERMINAL_MANAGEMENT_FEATURE } from "./terminal-management.ts";
import {
    hostMessageSchema,
    PROGRAM_STATUS_FEATURE,
    type ProgramStatus,
    type TerminalSize,
    type ViewerMessage,
} from "./terminal-messages.ts";

const CONNECT_TIMEOUT_MILLISECONDS = 15_000;
/** Keystrokes typed before the terminal is live are kept, up to this many characters, and sent once it is. */
const MAX_TYPE_AHEAD_LENGTH = 64 * 1024;

/** Why a viewer connection ended. Only `connection-lost` and `host-restarted` are worth reconnecting after. */
export type ViewerClosure =
    | { readonly kind: "closed" }
    | { readonly kind: "access-ended" }
    | {
          readonly kind: "connection-lost";
          readonly reason: "heartbeat_timeout" | "socket_closed";
          readonly closeCode?: number;
      }
    | { readonly kind: "host-restarted" }
    | { readonly kind: "rejected"; readonly code: string };

interface ViewerEvents {
    readonly onHostOffline: () => void;
    readonly onSnapshot: (snapshot: {
        readonly size: TerminalSize;
        readonly title: string;
        /** The command line the terminal was shared with, from hosts that say. */
        readonly program?: string | undefined;
        /** The executable name without arguments, from hosts that report it. */
        readonly executable?: string | undefined;
        readonly data: string;
    }) => void;
    readonly onOutput: (data: string) => void;
    readonly onResized: (size: TerminalSize) => void;
    readonly onExited: (exitCode: number) => void;
    /** The program's own report of what it is doing; hosts that predate it never call this. */
    readonly onProgramStatus: (status: ProgramStatus) => void;
    readonly onClosed: (closure: ViewerClosure) => void;
}

export interface ViewerConnection {
    readonly files: FileClient;
    readonly manage: (request: ManagementRequest) => void;
    readonly sendInput: (data: string) => void;
    readonly resize: (size: TerminalSize) => void;
    /** Resolves once everything sent so far is encrypted and handed to the socket, so closing next loses nothing. */
    readonly drain: () => Promise<void>;
    readonly close: () => void;
}

interface ViewerConnectionOptions {
    readonly api: ClaytonApi;
    readonly origin: string;
    readonly computerId: string;
    readonly deviceCredential: string;
    readonly key: TerminalKey;
    readonly size: TerminalSize;
    /** Join as an observer that never changes the terminal's size. */
    readonly passive?: boolean;
    /** Whether to receive the program's status reports; true unless set, as for every current viewer. */
    readonly followProgramStatus?: boolean;
    readonly fileExplorer?: boolean;
    readonly onManagement?: (reply: ManagementReply) => void;
    readonly events: ViewerEvents;
    readonly signal: AbortSignal;
}

type ChannelState =
    | { readonly kind: "waiting-for-host" }
    | { readonly kind: "handshaking" }
    | { readonly kind: "live" }
    | { readonly kind: "ended" };

/**
 * Opens one encrypted viewer channel to the Computer's terminal. Resolves once the relay accepted the socket; the
 * terminal snapshot arrives through `onSnapshot` after the host answers the handshake.
 */
export async function connectViewer(options: ViewerConnectionOptions): Promise<ViewerConnection> {
    const { api, computerId, events, key, signal } = options;
    const { connectionTicket } = await api.createConnectionTicket(computerId, options.deviceCredential, signal);
    const channel = generateIdentifier();
    const cipher = createChannelCipher(key, channel, "viewer");
    const socket = new WebSocket(
        webSocketUrl(options.origin, apiPaths.viewer(computerId), { ticket: connectionTicket, channel }),
    );
    await opened(socket, signal);

    let state: ChannelState = { kind: "waiting-for-host" };
    let size = options.size;
    let typeAhead = "";
    let heartbeatDeadline: ReturnType<typeof setTimeout> | null = null;
    let receiving = Promise.resolve();
    let peerEnding = false;
    const clearHeartbeatDeadline = () => {
        if (heartbeatDeadline !== null) {
            clearTimeout(heartbeatDeadline);
            heartbeatDeadline = null;
        }
    };

    const heartbeat = setInterval(() => {
        socket.send(HEARTBEAT_REQUEST);
        clearHeartbeatDeadline();
        heartbeatDeadline = setTimeout(
            () => end({ kind: "connection-lost", reason: "heartbeat_timeout" }),
            HEARTBEAT_TIMEOUT_MILLISECONDS,
        );
    }, HEARTBEAT_INTERVAL_MILLISECONDS);

    const end = (closure: ViewerClosure) => {
        if (state.kind === "ended") {
            return;
        }
        state = { kind: "ended" };
        cipher.close();
        files.close();
        clearInterval(heartbeat);
        clearHeartbeatDeadline();
        signal.removeEventListener("abort", abort);
        // Browser-style WebSockets cannot send reserved protocol close codes.
        socket.close(1000);
        events.onClosed(closure);
    };
    const endAfterReceivedFrames = (closure: ViewerClosure) => {
        if (peerEnding || state.kind === "ended") {
            return;
        }
        peerEnding = true;
        // The relay can report the host offline while its last authenticated frame is still decrypting.
        const finish = () => end(closure);
        void receiving.then(finish, finish);
    };
    const abort = () => end({ kind: "closed" });
    signal.addEventListener("abort", abort, { once: true });

    // Encryption is asynchronous; these are the messages not yet handed to the socket.
    const sealing = new Set<Promise<void>>();
    const send = (message: ViewerMessage) => {
        const sealed = cipher.seal(message).then(
            (frame) => {
                if (state.kind !== "ended" && !peerEnding) {
                    socket.send(JSON.stringify({ type: "frame", ...frame }));
                }
            },
            (cause: unknown) => end({ kind: "rejected", code: cause instanceof E2EError ? cause.code : "e2e_failed" }),
        );
        sealing.add(sealed);
        void sealed.finally(() => sealing.delete(sealed));
    };

    const files = createFileClient((requestId, request) => {
        if (state.kind === "live") {
            send({ kind: "files.request", requestId, request });
        }
    });

    socket.addEventListener("close", (event) => {
        const closure = closureFor(event.code);
        if (closure.kind === "connection-lost") {
            endAfterReceivedFrames(closure);
        } else {
            end(closure);
        }
    });
    socket.addEventListener("message", (event) => {
        if (peerEnding || state.kind === "ended") {
            return;
        }
        if (event.data === HEARTBEAT_RESPONSE) {
            clearHeartbeatDeadline();
            return;
        }
        const frame = decodeFrame(relayToViewerFrameSchema, event.data);
        if (frame === null) {
            end({ kind: "rejected", code: "invalid_relay_frame" });
            return;
        }
        switch (frame.type) {
            case "host.online":
                if (state.kind === "waiting-for-host") {
                    state = { kind: "handshaking" };
                    send({
                        kind: "hello",
                        size,
                        features: [
                            ...(options.followProgramStatus === false ? [] : [PROGRAM_STATUS_FEATURE]),
                            ...(options.fileExplorer === true ? [FILE_EXPLORER_FEATURE] : []),
                            ...(options.onManagement === undefined ? [] : [TERMINAL_MANAGEMENT_FEATURE]),
                        ],
                        ...(options.passive === true ? { passive: true } : {}),
                    });
                } else {
                    // A new host process has fresh channel state; this channel cannot continue with it.
                    endAfterReceivedFrames({ kind: "host-restarted" });
                }
                return;
            case "host.offline":
                if (state.kind !== "waiting-for-host") {
                    endAfterReceivedFrames({ kind: "host-restarted" });
                    return;
                }
                events.onHostOffline();
                return;
            case "frame":
                receiving = cipher.open(frame).then(
                    (plaintext) => receive(plaintext),
                    (cause: unknown) =>
                        end({ kind: "rejected", code: cause instanceof E2EError ? cause.code : "e2e_failed" }),
                );
                return;
            default:
                return frame satisfies never;
        }
    });

    const receive = (plaintext: unknown) => {
        if (state.kind === "ended") {
            return;
        }
        const parsed = v.safeParse(hostMessageSchema, plaintext);
        if (!parsed.success) {
            end({ kind: "rejected", code: "invalid_host_message" });
            return;
        }
        const message = parsed.output;
        switch (message.kind) {
            case "challenge":
                if (state.kind === "handshaking") {
                    send({ kind: "ready", challenge: message.challenge });
                }
                return;
            case "management.state":
                if (options.onManagement === undefined) {
                    end({ kind: "rejected", code: "unexpected_management" });
                    return;
                }
                state = { kind: "live" };
                files.enableManagement(message.state, options.fileExplorer === true);
                options.onManagement(message);
                return;
            case "management.opened":
            case "management.prompt-sent":
            case "management.error":
                if (state.kind === "live") {
                    options.onManagement?.(message);
                }
                return;
            case "snapshot":
                if (options.onManagement !== undefined) {
                    end({ kind: "rejected", code: "management_unavailable" });
                    return;
                }
                files.enable(message.fileExplorerRoot ?? null);
                state = { kind: "live" };
                events.onSnapshot(message);
                if (typeAhead.length > 0) {
                    send({ kind: "input", data: typeAhead });
                    typeAhead = "";
                }
                return;
            case "output":
                events.onOutput(message.data);
                return;
            case "resized":
                events.onResized(message.size);
                return;
            case "exited":
                events.onExited(message.exitCode);
                return;
            case "files.changed":
                files.changed(message);
                return;
            case "files.reply":
                files.receive(message);
                return;
            case "status":
                events.onProgramStatus(message.status);
                return;
            default:
                return message satisfies never;
        }
    };

    return {
        files: files.client,
        manage: (request) => {
            if (state.kind === "live" && options.onManagement !== undefined) {
                send({ kind: "management.request", request });
            }
        },
        sendInput: (data) => {
            if (state.kind === "live") {
                send({ kind: "input", data });
            } else if (state.kind !== "ended") {
                typeAhead = (typeAhead + data).slice(-MAX_TYPE_AHEAD_LENGTH);
            }
        },
        resize: (next) => {
            size = next;
            if (state.kind === "live") {
                send({ kind: "resize", size: next });
            }
        },
        drain: async () => {
            await Promise.all(sealing);
        },
        close: () => end({ kind: "closed" }),
    };
}

/** What the relay meant by closing the viewer socket. Any other close is a connection worth retrying. */
function closureFor(code: number): ViewerClosure {
    switch (code) {
        case closeCodes.accessEnded:
            return { kind: "access-ended" };
        case closeCodes.channelRejected:
            return { kind: "rejected", code: "channel_rejected" };
        default:
            return { kind: "connection-lost", reason: "socket_closed", closeCode: code };
    }
}

async function opened(socket: WebSocket, signal: AbortSignal): Promise<void> {
    const lifetime = new AbortController();
    try {
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new ClaytonTimeoutError("viewer connection")),
                CONNECT_TIMEOUT_MILLISECONDS,
            );
            lifetime.signal.addEventListener("abort", () => clearTimeout(timer));
            socket.addEventListener("open", () => resolve(), { signal: lifetime.signal });
            socket.addEventListener(
                "close",
                (event) =>
                    reject(
                        event.code === closeCodes.accessEnded
                            ? new ClaytonError("access_ended", "This device no longer has access")
                            : new ClaytonError("network_unavailable", "Could not connect to the terminal relay"),
                    ),
                { signal: lifetime.signal },
            );
            signal.addEventListener("abort", () => reject(new ClaytonCancellationError()), {
                signal: lifetime.signal,
            });
        });
    } catch (error) {
        socket.close();
        throw error;
    } finally {
        lifetime.abort();
    }
}
