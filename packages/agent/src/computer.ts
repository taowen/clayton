import {
    type AgentHarness,
    type AgentHarnessId,
    ClaytonCancellationError,
    ClaytonError,
    ClaytonTimeoutError,
    connectViewer,
    createClaytonApi,
    type FileTarget,
    type FileTargetEntry,
    importTerminalKey,
    type ManagementReply,
    type ManagementRequest,
    type ManagementState,
    managementRequestSchema,
    type ViewerClosure,
    type ViewerConnection,
} from "@clayton/client";
import * as v from "valibot";
import { type ComputerAccess, parseComputerAccess, type TerminalAccess } from "./access.ts";
import { parseLink } from "./link.ts";
import { type Session, startSession } from "./session.ts";

type Opened = Extract<ManagementReply, { kind: "management.opened" }>;

export interface ComputerTerminal extends Session {
    readonly terminalId: string;
}

export interface Computer extends AsyncDisposable {
    readonly list: () => Readonly<{
        profiles: readonly Readonly<ManagementState["profiles"][number]>[];
        terminals: readonly Readonly<ManagementState["terminals"][number]>[];
        fileTargets: readonly Readonly<FileTargetEntry>[];
        agentHarnesses: readonly Readonly<AgentHarness>[];
    }>;
    readonly createTerminal: (profileId: string) => Promise<ComputerTerminal>;
    readonly startAgent: (options: {
        readonly harness: AgentHarnessId;
        readonly cwd: string;
        readonly prompt: string;
        readonly sessionId?: string;
        readonly transcriptPath?: string;
    }) => Promise<ComputerTerminal>;
    readonly sendAgentPrompt: (terminalId: string, prompt: string) => Promise<void>;
    readonly openTerminal: (terminalId: string) => Promise<ComputerTerminal>;
    /**
     * Ends a terminal's program and removes the terminal from the computer, freeing its place among the few a computer
     * allows. Use it for terminals you opened; a terminal the person is using ends for them too. Ending a terminal
     * that is already gone succeeds.
     */
    readonly endTerminal: (terminalId: string) => Promise<void>;
    readonly uploadFile: (options: {
        readonly target: FileTarget;
        readonly directory: string;
        readonly name: string;
        readonly bytes: Uint8Array;
        readonly replace?: boolean;
        readonly signal?: AbortSignal;
    }) => Promise<string>;
    readonly downloadFile: (options: {
        readonly target: FileTarget;
        readonly path: string;
        readonly signal?: AbortSignal;
    }) => Promise<{ readonly name: string; readonly bytes: Uint8Array }>;
    /** Disconnects the agent and its terminal views. Running terminals remain on the computer. */
    readonly close: () => Promise<void>;
}

type Pending =
    | { readonly kind: "open"; readonly resolve: (value: Opened) => void; readonly reject: (error: unknown) => void }
    | {
          readonly kind: "end";
          readonly terminalId: string;
          readonly resolve: () => void;
          readonly reject: (error: unknown) => void;
      }
    | {
          readonly kind: "prompt";
          readonly terminalId: string;
          readonly resolve: () => void;
          readonly reject: (error: unknown) => void;
      };

function describePendingAction(kind: Pending["kind"]): string {
    switch (kind) {
        case "open":
            return "open this terminal";
        case "end":
            return "end this terminal";
        case "prompt":
            return "send a prompt to this agent session";
        default:
            return kind satisfies never;
    }
}

/** How long one attempt to reach the computer may take, at first and after a drop. */
const CONNECT_TIMEOUT_MILLISECONDS = 30_000;
/** How long a request to open a terminal may take, including waiting for the computer to come back. */
const OPEN_TIMEOUT_MILLISECONDS = 60_000;
/** After a drop, the agent keeps trying to reach the computer this long before giving up. */
const RECONNECT_WINDOW_MILLISECONDS = 5 * 60_000;
const RECONNECT_DELAYS_MILLISECONDS = [500, 1_000, 2_000, 5_000, 10_000, 30_000] as const;

/** Drops worth reconnecting after; every other ending is final. */
function retryable(closure: ViewerClosure): boolean {
    return closure.kind === "connection-lost" || closure.kind === "host-restarted";
}

function closureError(closure: ViewerClosure): ClaytonError {
    if (closure.kind === "access-ended") {
        return new ClaytonError("access_ended", "Your access to the computer has ended.");
    }
    return retryable(closure)
        ? new ClaytonError("connection_lost", `The computer connection dropped (${closure.kind}). Try again.`)
        : new ClaytonError("computer_connection_closed", "The computer connection closed.");
}

/** A request that failed only because the connection carrying it dropped. */
function droppedInFlight(error: unknown): boolean {
    return error instanceof ClaytonError && error.code === "connection_lost";
}

function accessEnded(error: unknown): boolean {
    return error instanceof ClaytonError && (error.code === "access_ended" || error.code === "unauthorized");
}

/** Waits for `promise`, but no longer than `signal` allows. */
async function within<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    return await new Promise<T>((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
}

interface ComputerConnectionOptions {
    readonly label?: string;
    readonly signal?: AbortSignal;
}

/** Redeems a one-time computer invitation and returns the device access to keep privately. */
export async function joinComputer(
    options: ComputerConnectionOptions & {
        readonly link: string;
    },
): Promise<ComputerAccess> {
    const link = parseLink(options.link.trim(), "computer");
    const timeout = AbortSignal.timeout(CONNECT_TIMEOUT_MILLISECONDS);
    const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
    const joined = await createClaytonApi(link.origin, fetch).joinDevice(
        link.computerId,
        { ticket: link.ticket, label: options.label ?? "AI agent" },
        signal,
    );
    return {
        version: 1,
        scope: "computer",
        origin: link.origin,
        computerId: link.computerId,
        encryptionSecret: link.encryptionSecret,
        ...joined,
    };
}

/**
 * Opens the computer from saved access or a fresh invitation. Keep the connection open for the duration of the task.
 * It reconnects after drops and renews its terminal views while the computer access lasts.
 */
export async function openComputer(
    options: ComputerConnectionOptions &
        (
            | { readonly link: string; readonly access?: never }
            | { readonly access: ComputerAccess; readonly link?: never }
        ),
): Promise<Computer> {
    const label = options.label ?? "AI agent";
    const lifetime = new AbortController();
    const signal = options.signal === undefined ? lifetime.signal : AbortSignal.any([options.signal, lifetime.signal]);
    const openingSignal = AbortSignal.any([signal, AbortSignal.timeout(CONNECT_TIMEOUT_MILLISECONDS)]);
    const access =
        options.link === undefined
            ? parseComputerAccess(options.access)
            : await joinComputer({ link: options.link, label, signal: openingSignal });
    const api = createClaytonApi(access.origin, fetch);
    const key = await importTerminalKey(access.encryptionSecret, access.computerId);
    openingSignal.throwIfAborted();

    let state: ManagementState = { profiles: [], terminals: [] };
    let pending: Pending | null = null;
    /** The management connection: being opened, live, being restored after a drop, or closed for good. */
    let management:
        | { readonly kind: "opening" }
        | { readonly kind: "live"; readonly viewer: ViewerConnection }
        | { readonly kind: "reconnecting"; readonly restored: Promise<ViewerConnection> }
        | { readonly kind: "closed" } = { kind: "opening" };
    signal.addEventListener(
        "abort",
        () => {
            const reason = signal.reason;
            const error = reason instanceof ClaytonError ? reason : new ClaytonCancellationError({ cause: reason });
            pending?.reject(error);
        },
        { once: true },
    );

    /** One connection attempt, finished once the computer has told the agent what it offers. */
    const connect = async (): Promise<ViewerConnection> => {
        const attempt = new AbortController();
        const timer = setTimeout(
            () => attempt.abort(new ClaytonTimeoutError("computer connection")),
            CONNECT_TIMEOUT_MILLISECONDS,
        );
        const described = Promise.withResolvers<void>();
        described.promise.catch(() => undefined);
        let connection: ViewerConnection | null = null;
        let ending: ViewerClosure | null = null;
        try {
            connection = await connectViewer({
                api,
                origin: access.origin,
                computerId: access.computerId,
                deviceCredential: access.deviceCredential,
                key,
                size: { cols: 80, rows: 24 },
                passive: true,
                followProgramStatus: false,
                fileExplorer: true,
                signal: AbortSignal.any([signal, attempt.signal]),
                onManagement: (reply) => {
                    const waiting = pending;
                    switch (reply.kind) {
                        case "management.state":
                            state = reply.state;
                            described.resolve();
                            if (
                                waiting?.kind === "end" &&
                                !state.terminals.some(({ id }) => id === waiting.terminalId)
                            ) {
                                waiting.resolve();
                            }
                            return;
                        case "management.opened":
                            if (waiting?.kind === "open") {
                                waiting.resolve(reply);
                            }
                            return;
                        case "management.prompt-sent":
                            if (waiting?.kind === "prompt" && waiting.terminalId === reply.terminalId) {
                                waiting.resolve();
                            }
                            return;
                        case "management.error":
                            if (waiting?.kind === "end" && reply.code === "terminal_missing") {
                                state = {
                                    ...state,
                                    terminals: state.terminals.filter(({ id }) => id !== waiting.terminalId),
                                };
                                waiting.resolve();
                            } else if (waiting !== null) {
                                waiting.reject(
                                    new ClaytonError(
                                        reply.code,
                                        `The computer could not ${describePendingAction(waiting.kind)}.`,
                                    ),
                                );
                            }
                            return;
                        default:
                            return reply satisfies never;
                    }
                },
                events: {
                    onHostOffline: () => undefined,
                    onSnapshot: () => undefined,
                    onOutput: () => undefined,
                    onResized: () => undefined,
                    onExited: () => undefined,
                    onProgramStatus: () => undefined,
                    onClosed: (closure) => {
                        ending = closure;
                        described.reject(closureError(closure));
                        if (connection !== null) {
                            dropped(connection, closure);
                        }
                    },
                },
            });
            if (ending !== null) {
                throw closureError(ending);
            }
            await within(described.promise, AbortSignal.any([signal, attempt.signal]));
            return connection;
        } catch (error) {
            attempt.abort(error);
            throw error;
        } finally {
            clearTimeout(timer);
        }
    };

    const reconnect = async (): Promise<ViewerConnection> => {
        const started = Date.now();
        for (let attempt = 0; ; attempt += 1) {
            const delay = RECONNECT_DELAYS_MILLISECONDS[Math.min(attempt, RECONNECT_DELAYS_MILLISECONDS.length - 1)];
            await within(new Promise((resolve) => setTimeout(resolve, delay)), signal);
            try {
                const viewer = await connect();
                management = { kind: "live", viewer };
                return viewer;
            } catch (error) {
                if (signal.aborted) {
                    throw signal.reason;
                }
                if (accessEnded(error)) {
                    lifetime.abort(new ClaytonError("access_ended", "Your access to the computer has ended."));
                    throw signal.reason;
                }
                if (error instanceof ClaytonError && error.code === "computer_connection_closed") {
                    lifetime.abort(error);
                    throw signal.reason;
                }
                if (Date.now() - started >= RECONNECT_WINDOW_MILLISECONDS) {
                    lifetime.abort(new ClaytonError("computer_connection_closed", "The computer connection closed."));
                    throw signal.reason;
                }
            }
        }
    };

    const restoreConnection = () => {
        const restored = reconnect();
        restored.catch(() => undefined);
        management = { kind: "reconnecting", restored };
    };

    /** The next request needs a fresh channel when a timed-out request may still have a reply in flight. */
    const discardConnection = (viewer: ViewerConnection) => {
        if (management.kind === "live" && management.viewer === viewer && !signal.aborted) {
            restoreConnection();
            viewer.close();
        }
    };

    /** A connection in use ended: fail the request it carried, then reconnect or end the computer. */
    const dropped = (connection: ViewerConnection, closure: ViewerClosure) => {
        if (management.kind !== "live" || management.viewer !== connection || signal.aborted) {
            return;
        }
        pending?.reject(closureError(closure));
        if (!retryable(closure)) {
            lifetime.abort(closureError(closure));
            return;
        }
        restoreConnection();
    };

    try {
        management = { kind: "live", viewer: await connect() };
    } catch (error) {
        lifetime.abort(error);
        throw error;
    }

    const live = async (): Promise<ViewerConnection> => {
        switch (management.kind) {
            case "live":
                return management.viewer;
            case "reconnecting":
                return await management.restored;
            case "opening":
            case "closed":
                throw new ClaytonError("computer_connection_closed", "The computer connection closed.");
            default:
                return management satisfies never;
        }
    };

    /** Sends one management request over the live viewer and waits for its matching reply until `deadline`. */
    const sendManagementRequest = async <T>(
        viewer: ViewerConnection,
        request: ManagementRequest,
        deadline: AbortSignal,
        timeoutError: (error: unknown) => unknown,
        createPending: (resolve: (value: T) => void, reject: (error: unknown) => void) => Pending,
    ): Promise<T> => {
        const reply = Promise.withResolvers<T>();
        const waiting = createPending(reply.resolve, reply.reject);
        const expire = () => {
            discardConnection(viewer);
            reply.reject(timeoutError(deadline.reason));
        };
        pending = waiting;
        deadline.addEventListener("abort", expire, { once: true });
        try {
            viewer.manage(request);
            return await reply.promise;
        } finally {
            deadline.removeEventListener("abort", expire);
            if (pending === waiting) {
                pending = null;
            }
        }
    };

    /** Asks the computer to open a terminal and joins it, returning the terminal's own access. */
    const requestAccess = async (
        request: ManagementRequest,
    ): Promise<{ readonly terminalId: string; readonly access: TerminalAccess }> => {
        signal.throwIfAborted();
        if (!v.safeParse(managementRequestSchema, request).success) {
            throw new ClaytonError("invalid_terminal_request", "Choose a shell or terminal from the computer list.");
        }
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(OPEN_TIMEOUT_MILLISECONDS)]);
        const failure = (error: unknown) =>
            deadline.aborted && !signal.aborted ? new ClaytonTimeoutError("opening terminal") : error;
        // Opening a running terminal is safe to repeat; creating one is not, as the host may already have started it.
        const repeatable = request.action === "open";
        let opened: Opened | null = null;
        while (opened === null) {
            const viewer = await within(live(), deadline).catch((error: unknown) => {
                throw failure(error);
            });
            if (deadline.aborted) {
                throw failure(deadline.reason);
            }
            try {
                opened = await sendManagementRequest<Opened>(viewer, request, deadline, failure, (resolve, reject) => ({
                    kind: "open",
                    resolve,
                    reject,
                }));
            } catch (error) {
                if (!(repeatable && droppedInFlight(error))) {
                    throw error;
                }
            }
        }
        const joinedTerminal = await api.joinDevice(opened.terminalId, { ticket: opened.ticket, label }, signal);
        return {
            terminalId: opened.terminalId,
            access: {
                version: 1,
                origin: access.origin,
                computerId: opened.terminalId,
                deviceId: joinedTerminal.deviceId,
                deviceCredential: joinedTerminal.deviceCredential,
                accessExpiresAt: Math.min(access.accessExpiresAt, joinedTerminal.accessExpiresAt),
                encryptionSecret: opened.encryptionSecret,
            },
        };
    };

    let queue: Promise<unknown> = Promise.resolve();
    const serially = <T>(work: () => Promise<T>): Promise<T> => {
        const result = queue.then(work);
        queue = result.catch(() => undefined);
        return result;
    };

    const open = (request: ManagementRequest): Promise<ComputerTerminal> =>
        serially(async () => {
            const { terminalId, access } = await requestAccess(request);
            // The computer grants each terminal shorter access than its own; renew it the same way it was opened.
            const renew = async () => (await serially(() => requestAccess({ action: "open", terminalId }))).access;
            const session = await startSession({ access, signal }, renew);
            return { ...session, terminalId };
        });

    /**
     * Asks the computer to end a terminal and waits until its list no longer holds it. Ending is safe to repeat, so a
     * dropped connection is followed by a look at the restored list and, if the terminal is still there, another ask.
     */
    const end = (terminalId: string): Promise<void> =>
        serially(async () => {
            const request: ManagementRequest = { action: "close", terminalId };
            if (!v.safeParse(managementRequestSchema, request).success) {
                throw new ClaytonError("invalid_terminal_request", "Choose a terminal from the computer list.");
            }
            signal.throwIfAborted();
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(OPEN_TIMEOUT_MILLISECONDS)]);
            const failure = (error: unknown) =>
                deadline.aborted && !signal.aborted ? new ClaytonTimeoutError("ending terminal") : error;
            for (;;) {
                const viewer = await within(live(), deadline).catch((error: unknown) => {
                    throw failure(error);
                });
                if (deadline.aborted) {
                    throw failure(deadline.reason);
                }
                if (!state.terminals.some(({ id }) => id === terminalId)) {
                    return;
                }
                try {
                    await sendManagementRequest<void>(viewer, request, deadline, failure, (resolve, reject) => ({
                        kind: "end",
                        terminalId,
                        resolve,
                        reject,
                    }));
                    return;
                } catch (error) {
                    if (!droppedInFlight(error)) {
                        throw error;
                    }
                }
            }
        });

    const sendPrompt = (terminalId: string, prompt: string): Promise<void> =>
        serially(async () => {
            const request: ManagementRequest = { action: "send-agent-prompt", terminalId, prompt };
            if (!v.safeParse(managementRequestSchema, request).success) {
                throw new ClaytonError(
                    "invalid_terminal_request",
                    "Provide a running agent terminal and non-empty prompt.",
                );
            }
            signal.throwIfAborted();
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(OPEN_TIMEOUT_MILLISECONDS)]);
            const failure = (error: unknown) =>
                deadline.aborted && !signal.aborted ? new ClaytonTimeoutError("sending agent prompt") : error;
            const viewer = await within(live(), deadline).catch((error: unknown) => {
                throw failure(error);
            });
            if (deadline.aborted) {
                throw failure(deadline.reason);
            }
            await sendManagementRequest<void>(viewer, request, deadline, failure, (resolve, reject) => ({
                kind: "prompt",
                terminalId,
                resolve,
                reject,
            }));
        });

    const close = async () => {
        lifetime.abort();
        management = { kind: "closed" };
        await queue;
    };
    const fileConnection = async (outer: AbortSignal | undefined) => {
        const deadline = AbortSignal.any([
            signal,
            ...(outer === undefined ? [] : [outer]),
            AbortSignal.timeout(120_000),
        ]);
        try {
            const viewer = await within(live(), deadline);
            return { files: viewer.files, deadline };
        } catch (cause) {
            if (!deadline.aborted || cause instanceof ClaytonError) {
                throw cause;
            }
            if (cause instanceof DOMException && cause.name === "TimeoutError") {
                throw new ClaytonTimeoutError("file transfer", { cause });
            }
            throw new ClaytonCancellationError({ cause });
        }
    };
    return {
        list: () => ({ ...state, fileTargets: state.fileTargets ?? [], agentHarnesses: state.agentHarnesses ?? [] }),
        createTerminal: (profileId) => open({ action: "create", profileId }),
        startAgent: ({ harness, cwd, prompt, sessionId, transcriptPath }) =>
            open({
                action: "start-agent",
                harness,
                cwd,
                prompt,
                ...(sessionId === undefined ? {} : { sessionId }),
                ...(transcriptPath === undefined ? {} : { transcriptPath }),
            }),
        sendAgentPrompt: sendPrompt,
        openTerminal: (terminalId) => open({ action: "open", terminalId }),
        endTerminal: end,
        uploadFile: async (options) => {
            const { files, deadline } = await fileConnection(options.signal);
            return await files.upload(options.directory, options.name, options.bytes, deadline, () => undefined, {
                target: options.target,
                replace: options.replace === true,
            });
        },
        downloadFile: async (options) => {
            const { files, deadline } = await fileConnection(options.signal);
            return await files.download(options.path, deadline, () => undefined, options.target);
        },
        close,
        [Symbol.asyncDispose]: close,
    };
}
