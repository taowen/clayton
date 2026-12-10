import {
    type ChannelCipher,
    ClaytonError,
    createChannelCipher,
    FILE_EXPLORER_FEATURE,
    type FileResult,
    type FileTarget,
    generateEncryptionSecret,
    type HostMessage,
    type HostToRelayFrame,
    type ManagementReply,
    type ManagementRequest,
    PROGRAM_STATUS_FEATURE,
    type SealedFrame,
    TERMINAL_MANAGEMENT_FEATURE,
    type TerminalKey,
    viewerMessageSchema,
} from "@clayton/client";
import * as v from "valibot";
import { createFileSession } from "./file-session.ts";
import type { FileDestination } from "./file-targets.ts";
import { jsonScriptCapability, runJsonScript } from "./json-script.ts";
import { resolveExecutable } from "./resolve-executable.ts";
import type { ScreenVideoSource } from "./screen-capture.ts";
import { createScreenVideoSession } from "./screen-video.ts";
import type { TerminalSession, Viewer } from "./terminal-session.ts";

interface TerminalManagement {
    readonly state: () => ManagementReply;
    readonly request: (request: ManagementRequest, signal: AbortSignal) => Promise<ManagementReply | null>;
    readonly fileTarget: (target: FileTarget) => FileDestination;
}

export type SharingEndpoint =
    | { readonly kind: "terminal"; readonly terminal: TerminalSession; readonly cwd: string }
    | {
          readonly kind: "management";
          readonly management: TerminalManagement;
          readonly screenVideo: ScreenVideoSource | null;
          readonly env: NodeJS.ProcessEnv;
          readonly cwd: string;
          readonly log: (line: string) => void;
      };

type Channel =
    | { readonly kind: "awaiting-hello"; readonly cipher: ChannelCipher }
    | {
          readonly kind: "challenged";
          readonly cipher: ChannelCipher;
          readonly challenge: string;
          readonly viewer: Viewer;
      }
    | {
          readonly kind: "attached";
          readonly cipher: ChannelCipher;
          readonly files: ReturnType<typeof createFileSession> | null;
          readonly lifetime: AbortController;
          readonly screens: ReturnType<typeof createScreenVideoSession> | null;
      };

export interface ViewerChannels {
    readonly receive: (channel: string, frame: SealedFrame) => void;
    readonly left: (channel: string) => void;
    /** Delivers a host message to one viewer. */
    readonly send: (channel: string, message: HostMessage) => void;
    /** Sends an updated list to management viewers. */
    readonly publishManagement: () => void;
    /** Forgets every channel, for example after the relay connection dropped. */
    readonly reset: () => void;
    readonly cancelOperations: () => void;
    readonly owns: (channel: string) => boolean;
    /** Viewers that completed the handshake. */
    readonly count: () => number;
    /** Resolves once every message sealed so far has been handed to the relay connection. */
    readonly drain: () => Promise<void>;
}

/**
 * The host's side of every viewer's encrypted channel. A channel must open with `hello`, answer a fresh challenge
 * with `ready`, and only then may it send input. Any failure rejects the channel; a channel identifier is never
 * accepted twice by the same process.
 */
export function createViewerChannels(
    key: TerminalKey,
    endpoint: SharingEndpoint,
    sendFrame: (frame: HostToRelayFrame) => void,
): ViewerChannels {
    const terminal = endpoint.kind === "terminal" ? endpoint.terminal : null;
    const channels = new Map<string, Channel>();
    const used = new Set<string>();
    const sealing = new Set<Promise<unknown>>();
    const managing = new Set<AbortController>();
    let scriptJob: {
        readonly requestId: string;
        readonly lifetime: AbortController;
        readonly abort: AbortController;
    } | null = null;
    const probing = new Set<AbortController>();

    const clean = (channel: string) => {
        const state = channels.get(channel);
        if (state?.kind === "attached") {
            state.lifetime.abort();
            state.screens?.close();
        }
        if (state?.kind === "attached" && state.files !== null) {
            const closing = state.files.close().catch(() => undefined);
            sealing.add(closing);
            void closing.finally(() => sealing.delete(closing));
        }
    };
    const reject = (channel: string) => {
        clean(channel);
        channels.get(channel)?.cipher.close();
        channels.delete(channel);
        terminal?.detachViewer(channel);
        sendFrame({ type: "channel.reject", channel });
    };

    const send = (channel: string, message: HostMessage) => {
        const state = channels.get(channel);
        if (state === undefined) {
            return;
        }
        const sealed = state.cipher.seal(message).then(
            (frame) => {
                if (channels.get(channel) === state) {
                    sendFrame({ type: "frame", channel, ...frame });
                }
            },
            () => reject(channel),
        );
        sealing.add(sealed);
        void sealed.finally(() => sealing.delete(sealed));
    };

    const handle = (channel: string, plaintext: unknown) => {
        const state = channels.get(channel);
        const parsed = v.safeParse(viewerMessageSchema, plaintext);
        if (state === undefined) {
            return;
        }
        if (!parsed.success) {
            reject(channel);
            return;
        }
        const message = parsed.output;
        switch (state.kind) {
            case "awaiting-hello": {
                if (
                    message.kind !== "hello" ||
                    (message.features?.includes(TERMINAL_MANAGEMENT_FEATURE) === true) !==
                        (endpoint.kind === "management")
                ) {
                    reject(channel);
                    return;
                }
                const challenge = generateEncryptionSecret();
                const viewer: Viewer = {
                    participation:
                        message.passive === true ? { kind: "observer" } : { kind: "participant", size: message.size },
                    followsProgramStatus: message.features?.includes(PROGRAM_STATUS_FEATURE) === true,
                    ...(message.features?.includes(FILE_EXPLORER_FEATURE) === true
                        ? { fileExplorerRoot: endpoint.cwd }
                        : {}),
                };
                channels.set(channel, { kind: "challenged", cipher: state.cipher, challenge, viewer });
                send(channel, { kind: "challenge", challenge });
                return;
            }
            case "challenged": {
                if (message.kind !== "ready" || message.challenge !== state.challenge) {
                    reject(channel);
                    return;
                }
                channels.set(channel, {
                    kind: "attached",
                    cipher: state.cipher,
                    files:
                        state.viewer.fileExplorerRoot === undefined
                            ? null
                            : createFileSession(
                                  state.viewer.fileExplorerRoot,
                                  endpoint.kind === "management" ? (event) => send(channel, event) : undefined,
                                  endpoint.kind === "management" ? endpoint.management.fileTarget : undefined,
                              ),
                    lifetime: new AbortController(),
                    screens:
                        endpoint.kind === "management" &&
                        endpoint.screenVideo !== null &&
                        state.viewer.fileExplorerRoot !== undefined
                            ? createScreenVideoSession(endpoint.screenVideo)
                            : null,
                });
                if (endpoint.kind === "management") {
                    send(channel, endpoint.management.state());
                } else {
                    endpoint.terminal.attachViewer(channel, state.viewer);
                }
                return;
            }
            case "attached":
                switch (message.kind) {
                    case "management.request": {
                        if (endpoint.kind !== "management" || managing.has(state.lifetime)) {
                            reject(channel);
                            return;
                        }
                        managing.add(state.lifetime);
                        void endpoint.management
                            .request(message.request, state.lifetime.signal)
                            .then(
                                (reply) => {
                                    if (reply !== null && channels.get(channel) === state) {
                                        send(channel, reply);
                                    }
                                },
                                () => reject(channel),
                            )
                            .finally(() => managing.delete(state.lifetime));
                        return;
                    }
                    case "files.request": {
                        const request = message.request;
                        const respond = (result: FileResult) => {
                            if (channels.get(channel) === state && !state.lifetime.signal.aborted) {
                                send(channel, { kind: "files.reply", requestId: message.requestId, result });
                            }
                        };
                        if (
                            request.operation === "cancel" &&
                            scriptJob?.lifetime === state.lifetime &&
                            request.id === scriptJob.requestId
                        ) {
                            scriptJob.abort.abort();
                            scriptJob = null;
                            respond({ kind: "accepted" });
                            return;
                        }
                        if (request.operation === "run-json-script") {
                            if (
                                endpoint.kind !== "management" ||
                                state.files === null ||
                                jsonScriptCapability(process.platform) === undefined
                            ) {
                                respond({
                                    kind: "error",
                                    code: "script_unsupported",
                                    message: "This computer does not support JSON scripts.",
                                });
                                return;
                            }
                            if (scriptJob !== null && !scriptJob.lifetime.signal.aborted) {
                                respond({
                                    kind: "error",
                                    code: "script_busy",
                                    message: "A JSON script is already running.",
                                });
                                return;
                            }
                            const abort = new AbortController();
                            const active = { requestId: message.requestId, lifetime: state.lifetime, abort };
                            scriptJob = active;
                            const signal = AbortSignal.any([state.lifetime.signal, abort.signal]);
                            void runJsonScript(request, endpoint.cwd, endpoint.env, signal)
                                .then(
                                    (output) => respond({ kind: "script-json", output }),
                                    (error: unknown) => {
                                        if (signal.aborted) {
                                            return;
                                        }
                                        if (error instanceof ClaytonError) {
                                            respond({ kind: "error", code: error.code, message: error.message });
                                        } else {
                                            respond({
                                                kind: "error",
                                                code: "script_failed",
                                                message: "The JSON script failed.",
                                            });
                                        }
                                    },
                                )
                                .finally(() => {
                                    if (scriptJob === active) {
                                        scriptJob = null;
                                    }
                                });
                            return;
                        }
                        if (request.operation === "screen-read" || request.operation === "screen-close") {
                            if (state.screens === null) {
                                respond({
                                    kind: "error",
                                    code: "screen_unavailable",
                                    message: "This computer has no screen preview.",
                                });
                                return;
                            }
                            void state.screens.request(request, state.lifetime.signal).then(respond, (error: unknown) =>
                                respond(
                                    error instanceof ClaytonError
                                        ? { kind: "error", code: error.code, message: error.message }
                                        : {
                                              kind: "error",
                                              code: "screen_ended",
                                              message: "The screen stream ended.",
                                          },
                                ),
                            );
                            return;
                        }
                        if (request.operation === "probe-executables") {
                            if (endpoint.kind !== "management") {
                                reject(channel);
                                return;
                            }
                            if (probing.has(state.lifetime)) {
                                endpoint.log("Executable probe rejected: files_busy.");
                                respond({
                                    kind: "error",
                                    code: "files_busy",
                                    message: "A file probe is still running.",
                                });
                                return;
                            }
                            probing.add(state.lifetime);
                            const started = performance.now();
                            const elapsed = () => Math.round(performance.now() - started);
                            const signal = AbortSignal.any([state.lifetime.signal, AbortSignal.timeout(5000)]);
                            void Promise.all(
                                request.queries.map((query) => resolveExecutable(query, endpoint.env, signal)),
                            )
                                .then(
                                    (paths) => {
                                        const found = paths.map((path) => path !== null);
                                        const matches = found.filter(Boolean).length;
                                        endpoint.log(
                                            `Executable probe completed: ${matches} of ${found.length} candidates found in ${elapsed()} ms.`,
                                        );
                                        respond({ kind: "executables", found });
                                    },
                                    () => {
                                        const outcome = state.lifetime.signal.aborted
                                            ? "cancelled"
                                            : signal.aborted
                                              ? "timed out"
                                              : "failed";
                                        endpoint.log(
                                            `Executable probe ${outcome}: ${request.queries.length} candidates in ${elapsed()} ms.`,
                                        );
                                        respond({
                                            kind: "error",
                                            code: "file_probe_failed",
                                            message: "Could not check executable files.",
                                        });
                                    },
                                )
                                .finally(() => probing.delete(state.lifetime));
                            return;
                        }
                        if (
                            state.files === null ||
                            ((request.operation === "sqlite-select" || request.operation === "sqlite-snapshot") &&
                                endpoint.kind !== "management")
                        ) {
                            reject(channel);
                            return;
                        }
                        const operation = state.files
                            .request(request)
                            .then(respond)
                            .catch(() => reject(channel));
                        sealing.add(operation);
                        void operation.finally(() => sealing.delete(operation));
                        return;
                    }
                    case "input":
                        if (terminal === null) {
                            reject(channel);
                        } else {
                            terminal.inputFromViewer(channel, message.data);
                        }
                        return;
                    case "resize":
                        if (terminal === null) {
                            reject(channel);
                        } else {
                            terminal.resizeFromViewer(channel, message.size);
                        }
                        return;
                    case "hello":
                    case "ready":
                        reject(channel);
                        return;
                    default:
                        return message satisfies never;
                }
            default:
                return state satisfies never;
        }
    };

    return {
        receive: (channel, frame) => {
            let state = channels.get(channel);
            if (state === undefined) {
                if (used.has(channel)) {
                    sendFrame({ type: "channel.reject", channel });
                    return;
                }
                used.add(channel);
                state = { kind: "awaiting-hello", cipher: createChannelCipher(key, channel, "host") };
                channels.set(channel, state);
            }
            state.cipher.open(frame).then(
                (plaintext) => handle(channel, plaintext),
                () => reject(channel),
            );
        },
        left: (channel) => {
            clean(channel);
            channels.get(channel)?.cipher.close();
            channels.delete(channel);
            terminal?.detachViewer(channel);
        },
        send,
        publishManagement: () => {
            if (endpoint.kind === "management") {
                const message = endpoint.management.state();
                for (const [channel, state] of channels) {
                    if (state.kind === "attached") {
                        send(channel, message);
                    }
                }
            }
        },
        reset: () => {
            for (const [channel, state] of channels) {
                clean(channel);
                state.cipher.close();
            }
            const ended = new Set(channels.keys());
            channels.clear();
            terminal?.detachViewers((channel) => ended.has(channel));
        },
        cancelOperations: () => {
            for (const channel of channels.keys()) {
                clean(channel);
            }
        },
        owns: (channel) => channels.has(channel),
        count: () => [...channels.values()].filter((state) => state.kind === "attached").length,
        drain: async () => {
            await Promise.all(sealing);
        },
    };
}
