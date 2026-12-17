import { spawn } from "node:child_process";
import { once } from "node:events";
import { createConnection, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { ClaytonError, hostMessageSchema } from "@clayton/client";
import * as v from "valibot";
import { checkPrivateDirectory, controlEndpoint, hostLockHeld, isCode } from "./control-endpoint.ts";
import {
    type AttachInput,
    type ControlRequest,
    type ControlResponse,
    controlResponseSchema,
    readJsonLines,
    writeJsonLine,
} from "./control-protocol.ts";

const START_TIMEOUT_MILLISECONDS = 15_000;
const STOP_TIMEOUT_MILLISECONDS = 30_000;
const POLL_MILLISECONDS = 50;

/** Sends one request to the installation's host and returns its answer, or null when no host is running. */
export async function requestHost(
    stateDirectory: string,
    request: ControlRequest,
    signal: AbortSignal,
): Promise<ControlResponse | null> {
    const socket = await connectHost(stateDirectory, signal);
    if (socket === null) {
        return null;
    }
    try {
        writeJsonLine(socket, { ...request, token: (await controlEndpoint(stateDirectory)).token });
        return await nextResponse(socket, signal);
    } finally {
        socket.destroy();
    }
}

/**
 * Returns the running host's status, starting a host first when none runs. A host of another version that shares
 * nothing is replaced, so the host matches the `clayton` that asked; one that shares a terminal is kept running.
 */
export async function ensureHost(
    stateDirectory: string,
    start: { readonly entry: string; readonly version: string; readonly env: NodeJS.ProcessEnv },
    signal: AbortSignal,
): Promise<Extract<ControlResponse, { kind: "status" }>> {
    const running = await requestHost(stateDirectory, { kind: "status" }, signal);
    if (
        running?.kind === "status" &&
        (running.version === start.version || running.terminal !== null || running.managing === true)
    ) {
        return running;
    }
    if (running !== null) {
        await stopHost(stateDirectory, signal);
    }
    const child = spawn(process.execPath, [start.entry, "__host"], {
        detached: true,
        windowsHide: true,
        env: start.env,
        stdio: "ignore",
    });
    await once(child, "spawn");
    child.unref();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(START_TIMEOUT_MILLISECONDS)]);
    while (!deadline.aborted) {
        const status = await requestHost(stateDirectory, { kind: "status" }, deadline).catch(() => null);
        if (status?.kind === "status") {
            return status;
        }
        await delay(POLL_MILLISECONDS, undefined, { signal: deadline }).catch(() => undefined);
    }
    signal.throwIfAborted();
    throw new ClaytonError("host_not_started", "The Clayton host did not start. See clayton logs.");
}

/** Stops the host, ending the shared program, and resolves once the host process has let go of the installation. */
export async function stopHost(stateDirectory: string, signal: AbortSignal): Promise<boolean> {
    // A host that is already stopping, for another `clayton stop`, may close the connection before it answers.
    const answer = await requestHost(stateDirectory, { kind: "stop" }, signal).catch((cause: unknown) => {
        if (
            (cause instanceof ClaytonError && cause.code === "host_connection_lost") ||
            isCode(cause, "ECONNRESET") ||
            isCode(cause, "EPIPE")
        ) {
            return { kind: "stopping" } as const;
        }
        throw cause;
    });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(STOP_TIMEOUT_MILLISECONDS)]);
    while (hostLockHeld(stateDirectory)) {
        if (deadline.aborted) {
            throw new ClaytonError("host_not_stopped", "The Clayton host did not stop. See clayton logs.");
        }
        await delay(POLL_MILLISECONDS);
    }
    return answer !== null;
}

/** How a local window's time attached to the shared terminal ended. */
export type Detachment =
    | { readonly kind: "detached" }
    | { readonly kind: "exited"; readonly exitCode: number }
    | { readonly kind: "lost" };

const DETACH_KEY = "\u001d"; // Ctrl-]
/** Leaves the alternate screen and turns off the modes a program may have left on, so the shell is usable again. */
const RESTORE_LOCAL_TERMINAL =
    "\u001b[?1049l\u001b[?25h\u001b[0m\u001b[?1000l\u001b[?1002l\u001b[?1003l\u001b[?1006l\u001b[?2004l\r\n";

/**
 * Shows the shared terminal in this window and types into it until Ctrl-] is pressed or the program exits. The window
 * is a participant like a browser: the terminal takes its size while it is the one in use.
 */
export async function attachHost(
    stateDirectory: string,
    local: { readonly input: NodeJS.ReadStream; readonly output: NodeJS.WriteStream },
    signal: AbortSignal,
): Promise<Detachment> {
    const socket = await connectHost(stateDirectory, signal);
    if (socket === null) {
        throw new ClaytonError("not_shared", "No terminal is shared on this computer.");
    }
    const size = { cols: Math.max(local.output.columns || 80, 2), rows: Math.max(local.output.rows || 24, 1) };
    writeJsonLine(socket, { kind: "attach", size, token: (await controlEndpoint(stateDirectory)).token });
    const send = (input: AttachInput) => writeJsonLine(socket, input);
    return await new Promise<Detachment>((resolve, reject) => {
        let state: "waiting" | "attached" | "done" = "waiting";
        const finish = (detachment: Detachment) => {
            if (state === "done") {
                return;
            }
            const wasAttached = state === "attached";
            state = "done";
            local.input.off("data", onInput);
            local.output.off("resize", onResize);
            signal.removeEventListener("abort", onAbort);
            if (local.input.isTTY) {
                local.input.setRawMode(false);
            }
            local.input.pause();
            if (wasAttached) {
                local.output.write(RESTORE_LOCAL_TERMINAL);
            }
            socket.destroy();
            resolve(detachment);
        };
        const onInput = (data: Buffer) => {
            const text = data.toString("utf8");
            const at = text.indexOf(DETACH_KEY);
            if (at === -1) {
                send({ kind: "input", data: text });
                return;
            }
            if (at > 0) {
                send({ kind: "input", data: text.slice(0, at) });
            }
            // The keystroke must reach the host before the socket closes; end() sends what is queued first.
            socket.end(() => finish({ kind: "detached" }));
        };
        const onResize = () => {
            send({
                kind: "resize",
                size: { cols: Math.max(local.output.columns, 2), rows: Math.max(local.output.rows, 1) },
            });
        };
        const onAbort = () => finish({ kind: "detached" });
        signal.addEventListener("abort", onAbort, { once: true });
        socket.once("close", () => finish({ kind: "lost" }));
        readJsonLines(socket, (line) => {
            if (state === "waiting") {
                const response = v.safeParse(controlResponseSchema, line);
                if (response.success && response.output.kind === "attached") {
                    state = "attached";
                    if (local.input.isTTY) {
                        local.input.setRawMode(true);
                    }
                    local.input.on("data", onInput);
                    local.output.on("resize", onResize);
                    local.input.resume();
                    return;
                }
                state = "done";
                socket.destroy();
                reject(
                    response.success && response.output.kind === "error"
                        ? new ClaytonError(response.output.code, response.output.message)
                        : new ClaytonError("invalid_host_response", "The Clayton host sent an invalid response."),
                );
                return;
            }
            const message = v.safeParse(hostMessageSchema, line);
            if (!message.success) {
                finish({ kind: "lost" });
                return;
            }
            switch (message.output.kind) {
                case "snapshot":
                    // Reset the window first: the snapshot draws the whole screen from a blank terminal.
                    local.output.write(`\u001bc${message.output.data}`);
                    return;
                case "output":
                    local.output.write(message.output.data);
                    return;
                case "exited":
                    finish({ kind: "exited", exitCode: message.output.exitCode });
                    return;
                case "management.state":
                case "management.opened":
                case "management.prompt-sent":
                case "management.error":
                case "files.reply":
                case "files.changed":
                case "resized":
                case "status":
                case "challenge":
                    return;
                default:
                    return message.output satisfies never;
            }
        });
    });
}

/** Connects to the host's control endpoint, or returns null when no host listens there. */
async function connectHost(stateDirectory: string, signal: AbortSignal): Promise<Socket | null> {
    const endpoint = await controlEndpoint(stateDirectory);
    try {
        await checkPrivateDirectory(endpoint.path);
    } catch (cause) {
        if (isCode(cause, "ENOENT")) {
            return null;
        }
        throw cause;
    }
    const socket = createConnection(endpoint.path);
    try {
        await new Promise<void>((resolve, reject) => {
            const abort = () => reject(signal.reason);
            signal.addEventListener("abort", abort, { once: true });
            socket.once("connect", () => {
                signal.removeEventListener("abort", abort);
                resolve();
            });
            socket.once("error", (cause) => {
                signal.removeEventListener("abort", abort);
                reject(cause);
            });
        });
        return socket;
    } catch (cause) {
        socket.destroy();
        if (isCode(cause, "ENOENT") || isCode(cause, "ECONNREFUSED")) {
            return null;
        }
        throw cause;
    }
}

async function nextResponse(socket: Socket, signal: AbortSignal): Promise<ControlResponse> {
    // Another stop can close this socket while the control credential is being read, before listeners attach.
    if (socket.destroyed || socket.readableEnded) {
        throw new ClaytonError("host_connection_lost", "The Clayton host closed the connection.");
    }
    return await new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        socket.once("close", () =>
            reject(new ClaytonError("host_connection_lost", "The Clayton host closed the connection.")),
        );
        readJsonLines(socket, (line) => {
            signal.removeEventListener("abort", abort);
            const parsed = v.safeParse(controlResponseSchema, line);
            if (parsed.success) {
                resolve(parsed.output);
            } else {
                reject(new ClaytonError("invalid_host_response", "The Clayton host sent an invalid response."));
            }
        });
    });
}
