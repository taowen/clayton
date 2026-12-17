import type { Socket } from "node:net";
import { type AccessTerm, ClaytonError, createClaytonApi, type TerminalSize } from "@clayton/client";
import * as v from "valibot";
import { describeRelayRetry } from "../host/relay-connection.ts";
import { type Sharing, type SharingStatus, startSharing } from "../host/sharing.ts";
import { startTerminalSession, type TerminalProcess } from "../host/terminal-session.ts";
import type { ComputerIdentity } from "../state/identity-store.ts";
import { attachInputSchema, type SharingState, type TerminalStatus, writeJsonLine } from "./control-protocol.ts";

/** Until a participant opens it, a new terminal has the size of a typical laptop window. */
const INITIAL_SIZE: TerminalSize = { cols: 100, rows: 30 };

/** One running program, its relay connection and the local windows attached to it. */
export interface HostedTerminal {
    readonly relayOrigin: string;
    readonly status: () => TerminalStatus;
    /**
     * Makes the terminal reachable with `identity` and returns a new one-time grant. Sharing starts again when it ended,
     * or when the identity changed, as `clayton revoke-all-access` changes it.
     */
    readonly share: (
        identity: ComputerIdentity,
        term: AccessTerm,
        signal: AbortSignal,
    ) => Promise<{
        readonly ticket: string;
        readonly encryptionSecret: string;
        readonly expiresAt: number;
        /** When the device that opens the link loses access; null from a relay that does not say. */
        readonly accessExpiresAt: number | null;
    }>;
    /** Whether `share` with this identity would start sharing anew, rather than reuse the current connection. */
    readonly needsSharing: (identity: ComputerIdentity) => boolean;
    /** Uses a rotated credential from the next connection to the relay on. */
    readonly presentCredential: (computerCredential: string) => void;
    /** Attaches a local window that asked over the control socket; returns the handler for its later lines. */
    readonly attach: (socket: Socket, size: TerminalSize) => (line: unknown) => void;
    /** Resolves with the program's exit code once it exited and viewers were told. */
    readonly exited: Promise<number>;
    readonly sendInput: (data: string) => void;
    readonly terminate: () => void;
}

export function startHostedTerminal(options: {
    readonly command: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env: Readonly<Record<string, string>>;
    readonly relayOrigin: string;
    readonly log: (line: string) => void;
    readonly terminalProcess?: TerminalProcess | undefined;
}): HostedTerminal {
    const { log } = options;
    const startedAt = Date.now();
    const locals = new Map<string, Socket>();
    let attachments = 0;
    let sharing: Sharing | null = null;

    const session = startTerminalSession({
        command: options.command,
        args: options.args,
        cwd: options.cwd,
        env: options.env,
        terminalProcess: options.terminalProcess,
        size: INITIAL_SIZE,
        send: (channel, message) => {
            const local = locals.get(channel);
            if (local === undefined) {
                sharing?.send(channel, message);
                return;
            }
            writeJsonLine(local, message);
            if (message.kind === "exited") {
                local.end();
            }
        },
    });
    log(`Started ${options.command} in ${options.cwd}.`);

    let ended = false;
    const checkRunning = () => {
        if (ended) {
            throw new ClaytonError("terminal_exited", "The terminal program has exited.");
        }
    };

    const exited = session.exited.then(async (exitCode) => {
        ended = true;
        log(`${options.command} exited with code ${exitCode}.`);
        // Viewers receive the exit notice before the connection closes: the close frame follows queued data.
        await sharing?.stop();
        return exitCode;
    });

    const sharingState = (): SharingState => {
        const status: SharingStatus = sharing?.status() ?? { kind: "connecting" };
        return status.kind === "ended" ? { kind: "ended", reason: status.end.kind } : { kind: status.kind };
    };

    return {
        relayOrigin: options.relayOrigin,
        status: () => ({
            command: options.command,
            args: [...options.args],
            cwd: options.cwd,
            relayOrigin: options.relayOrigin,
            startedAt,
            sharing: sharingState(),
            viewers: sharing?.viewers() ?? 0,
            attached: locals.size,
        }),
        needsSharing: (identity) => needsSharing(sharing, identity),
        presentCredential: (computerCredential) => sharing?.presentCredential(computerCredential),
        share: async (identity, term, signal) => {
            signal.throwIfAborted();
            checkRunning();
            const current = sharing;
            if (needsSharing(current, identity)) {
                sharing = null;
                await current?.stop();
                checkRunning();
                const connected = await startSharing({
                    identity,
                    endpoint: { kind: "terminal", terminal: session, cwd: options.cwd },
                    onStatus: (status) => log(describeSharing(status)),
                });
                if (ended || signal.aborted) {
                    await connected.stop();
                    signal.throwIfAborted();
                    checkRunning();
                }
                sharing = connected;
            }
            sharing?.presentCredential(identity.computerCredential);
            const created = await createClaytonApi(identity.relayOrigin, fetch).createSharingLink(
                identity.computerId,
                identity.computerCredential,
                { term },
                signal,
            );
            checkRunning();
            return {
                ticket: created.ticket,
                encryptionSecret: identity.encryptionSecret,
                expiresAt: created.expiresAt,
                accessExpiresAt: created.accessExpiresAt ?? null,
            };
        },
        attach: (socket, size) => {
            attachments += 1;
            // Remote channel identifiers never contain a colon, so a local one cannot collide with them.
            const channel = `local:${String(attachments)}`;
            locals.set(channel, socket);
            socket.once("close", () => {
                locals.delete(channel);
                session.detachViewer(channel);
            });
            writeJsonLine(socket, { kind: "attached" });
            session.attachViewer(channel, {
                participation: { kind: "participant", size },
                followsProgramStatus: false,
            });
            return (line) => {
                const parsed = v.safeParse(attachInputSchema, line);
                if (!parsed.success) {
                    socket.destroy();
                    return;
                }
                switch (parsed.output.kind) {
                    case "input":
                        session.inputFromViewer(channel, parsed.output.data);
                        return;
                    case "resize":
                        session.resizeFromViewer(channel, parsed.output.size);
                        return;
                    default:
                        return parsed.output satisfies never;
                }
            };
        },
        sendInput: (data) => {
            checkRunning();
            session.sendInput(data);
        },
        exited,
        terminate: () => {
            if (!ended) {
                session.terminate();
            }
        },
    };
}

/** Sharing starts anew when it ended, or when a revocation gave the Computer a new encryption secret. */
function needsSharing(sharing: Sharing | null, identity: ComputerIdentity): boolean {
    return (
        sharing === null ||
        sharing.status().kind === "ended" ||
        sharing.identity.computerId !== identity.computerId ||
        sharing.identity.encryptionSecret !== identity.encryptionSecret
    );
}

function describeSharing(status: SharingStatus): string {
    switch (status.kind) {
        case "connecting":
            return "Connecting to Clayton.";
        case "connected":
            return "Connected to Clayton; the terminal is shared.";
        case "reconnecting":
            return `Connection to Clayton lost; reconnecting (${describeRelayRetry(status)}).`;
        case "ended":
            switch (status.end.kind) {
                case "revoked":
                    return "Access was revoked; the terminal is no longer shared.";
                case "replaced":
                    return "Another host took over this computer; the terminal is no longer shared.";
                case "unauthorized":
                    return "Clayton no longer accepts this computer's credential; the terminal is no longer shared.";
                default:
                    return status.end satisfies never;
            }
        default:
            return status satisfies never;
    }
}
