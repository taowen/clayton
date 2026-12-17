import {
    type AgentHarnessId,
    ClaytonError,
    connectViewer,
    type FileTarget,
    importTerminalKey,
    type ManagementErrorCode,
    type ManagementReply,
    type ManagementRequest,
    type ManagementState,
    parseSharingGrant,
    type TerminalKey,
    type ViewerClosure,
    type ViewerConnection,
} from "@clayton/client";
import { createStore } from "zustand/vanilla";
import type { DeviceAccess } from "../../services/device-access-storage.ts";
import type { ClaytonApplication } from "../clayton-application.ts";
import { type ComputerNavigationStore, createComputerNavigationStore } from "../terminal/computer-navigation-store.ts";
import { createDevicesStore, type DevicesStore } from "../terminal/devices-store.ts";
import { createFileExplorerStore, type FileExplorerStore } from "../terminal/file-explorer-store.ts";
import { createTerminalStore, type TerminalStore } from "../terminal/terminal-store.ts";

import { type AgentCatalog, type AgentCatalogStore, createAgentCatalogStore } from "./agent-catalog-store.ts";
import { type AgentHistoryStore, createAgentHistoryStore } from "./agent-history-store.ts";
import { type HistoryAgentId, historyAgents, isHistoryAgent } from "./history-agents.ts";
import { sameTranscriptPath } from "./history-session.ts";
import { createScreenPreviewStore, type ScreenPreviewStore } from "./screen-preview-store.ts";
import { createSharingStore, type SharingStore } from "./sharing-store.ts";
import { detectShellChoices, type ShellChoice } from "./shell-profiles.ts";

interface OpenTerminal {
    readonly id: string;
    readonly store: TerminalStore;
}

export type WorkspacePaneId = "first" | "second";
type DeviceFileTarget = Extract<FileTarget, { readonly profileId: string }>;
export type WorkspacePane =
    | { readonly kind: "terminals" }
    | { readonly kind: "agents"; readonly store: AgentCatalogStore }
    | { readonly kind: "files"; readonly store: FileExplorerStore; readonly target: DeviceFileTarget | undefined }
    | { readonly kind: "screen"; readonly display: number; readonly store: ScreenPreviewStore }
    | { readonly kind: HistoryAgentId; readonly store: AgentHistoryStore };
type PaneChoice = Exclude<WorkspacePane["kind"], "screen">;
export const workspacePaneOptions = [
    { id: "terminals", label: "Terminals" },
    { id: "agents", label: "Agents" },
] as const;

export function workspaceFileOptions(list: ManagementState) {
    const host = list.fileTargets?.find(({ target }) => !("profileId" in target));
    const devices =
        list.fileTargetBrowsing === true
            ? (list.fileTargets ?? []).flatMap(({ label, target }) =>
                  "profileId" in target
                      ? [
                            {
                                id: `files:${target.profileId}`,
                                label: `${label.replace(/^ADB · /u, "Android · ")} Files`,
                                target,
                            },
                        ]
                      : [],
              )
            : [];
    return { hostLabel: host === undefined ? "Files" : `${host.label} Files`, devices };
}

const paneIds = ["first", "second"] as const;

type Phase =
    | { readonly kind: "connecting" }
    | { readonly kind: "failed"; readonly message: string }
    | {
          readonly kind: "ready";
          readonly link: "connected" | "reconnecting";
          readonly list: ManagementState;
          readonly selected: Readonly<Record<WorkspacePaneId, OpenTerminal | null>>;
          readonly panes: Readonly<Record<WorkspacePaneId, WorkspacePane>>;
          readonly operation: ManagementRequest | null;
          readonly dialog:
              | { readonly kind: "detecting-shells" }
              | { readonly kind: "shell-probe-failed"; readonly pane: WorkspacePaneId }
              | { readonly kind: "shell-probe-unsupported" }
              | { readonly kind: "new"; readonly choices: readonly ShellChoice[] }
              | { readonly kind: "devices"; readonly store: DevicesStore }
              | { readonly kind: "sharing"; readonly store: SharingStore }
              | { readonly kind: "rename"; readonly id: string; readonly problem: string | null }
              | {
                    readonly kind: "start-agent";
                    readonly harness: AgentHarnessId;
                    readonly pane: WorkspacePaneId;
                    readonly defaultCwd: string;
                }
              | { readonly kind: "close"; readonly id: string }
              | null;
          readonly pendingAgent: {
              readonly pane: WorkspacePaneId;
              readonly terminalId: string;
              readonly harness: AgentHarnessId;
              readonly cwd: string;
              readonly prompt: string;
          } | null;
          readonly problem: string | null;
      };

interface ComputerState {
    readonly phase: Phase;
    readonly openedAgents: readonly HistoryAgentId[];
    /** The pane the person used last; on a phone, the terminal input sheet types into it. */
    readonly activePane: WorkspacePaneId;
    readonly inputOpen: boolean;
    readonly activatePane: (pane: WorkspacePaneId) => void;
    readonly toggleInput: () => void;
    readonly openAgent: (pane: WorkspacePaneId, agent: HistoryAgentId) => void;
    readonly open: () => void;
    readonly close: () => void;
    readonly openScreen: (pane: WorkspacePaneId, display: number) => void;
    readonly openTerminal: (pane: WorkspacePaneId, id: string) => void;
    readonly showList: (pane: WorkspacePaneId) => void;
    readonly revealFile: (id: WorkspacePaneId, path: string) => void;
    readonly setPane: (pane: WorkspacePaneId, kind: PaneChoice) => void;
    readonly openDeviceFiles: (pane: WorkspacePaneId, optionId: string) => void;
    readonly navigation: ComputerNavigationStore;
    readonly showDevices: () => void;
    readonly showSharing: () => void;
    readonly showProfiles: (pane: WorkspacePaneId) => void;
    readonly showStartAgent: (pane: WorkspacePaneId, harness: AgentHarnessId, defaultCwd?: string) => void;
    readonly startAgent: (
        pane: WorkspacePaneId,
        options: {
            readonly harness: AgentHarnessId;
            readonly cwd: string;
            readonly prompt: string;
            readonly sessionId?: string;
            readonly transcriptPath?: string;
        },
    ) => void;
    readonly sendAgentPrompt: (terminalId: string, prompt: string) => void;
    readonly stopAgent: (terminalId: string) => void;
    readonly openAgentChat: (pane: WorkspacePaneId, terminalId: string) => void;
    readonly startRename: (id: string) => void;
    readonly saveName: (name: string) => void;
    readonly confirmClose: (id: string) => void;
    readonly dismissDialog: () => void;
    readonly run: (request: ManagementRequest, pane?: WorkspacePaneId) => void;
}

const messages: Readonly<Record<ManagementErrorCode, string>> = {
    profile_unavailable: "This shell is no longer available. Open New terminal to check again.",
    terminal_missing: "This terminal has already ended.",
    terminal_limit: "Close a terminal before opening another.",
    operation_failed: "Clayton could not complete this action. Try again.",
};

function managementErrorMessage(operation: ManagementRequest | null, code: ManagementErrorCode): string {
    if (code === "profile_unavailable") {
        if (operation?.action === "start-agent") {
            return "Could not start the agent session. Check that the directory exists and the agent is available.";
        }
        if (operation?.action === "send-agent-prompt") {
            return "This terminal is not a managed agent session.";
        }
    }
    return messages[code];
}

const CONNECTION_TIMEOUT = 20_000;
const RETRY_DELAYS = [0, 500, 1_000, 2_000, 5_000, 10_000] as const;
const MAX_WORKSPACE_RETRIES = 40;
const MAX_INITIAL_RETRIES = 3;
const OPERATION_TIMEOUT = 65_000;

export type TerminalManagementStore = ReturnType<typeof createTerminalManagementStore>;

export function createTerminalManagementStore(application: ClaytonApplication, computerId: string) {
    let lifetime: AbortController | null = null;
    let shellProbe: AbortController | null = null;
    let connection: ViewerConnection | null = null;
    let connectionAttempt: AbortController | null = null;
    let connectionTimer: ReturnType<typeof setTimeout> | null = null;
    const navigation = createComputerNavigationStore(
        application,
        computerId,
        application.deviceAccess.managementComputers,
    );
    const agents = createAgentCatalogStore(() => connection?.files ?? null);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let expiration: ReturnType<typeof setTimeout> | null = null;
    let targetPane: WorkspacePaneId = "first";
    // Terminal devices created through this view are kept only while the computer page is open.
    const children = new Map<string, DeviceAccess>();
    const terminalApplication: ClaytonApplication = {
        ...application,
        location: { takeFragment: () => "" },
        deviceAccess: {
            ...application.deviceAccess,
            read: (id) => children.get(id) ?? null,
            write: (id, access) => children.set(id, access),
            visit: () => undefined,
            remove: (id) => children.delete(id),
        },
    };
    const withTerminalNames = (list: ManagementState): ManagementState => ({
        ...list,
        terminals: list.terminals.map((terminal) => ({
            ...terminal,
            label: application.deviceAccess.name(terminal.id) ?? terminal.label,
        })),
    });
    return createStore<ComputerState>()((set, get) => {
        const clearTimer = () => {
            if (timer !== null) {
                clearTimeout(timer);
                timer = null;
            }
        };
        const clearConnectionTimer = () => {
            if (connectionTimer !== null) {
                clearTimeout(connectionTimer);
                connectionTimer = null;
            }
        };
        const closeDialog = () => {
            const phase = get().phase;
            if (phase.kind === "ready" && (phase.dialog?.kind === "sharing" || phase.dialog?.kind === "devices")) {
                phase.dialog.store.getState().close();
            }
        };
        const closePane = (pane: WorkspacePane) => {
            if (pane.kind !== "terminals" && pane.kind !== "agents") {
                pane.store.getState().close();
            }
        };
        const createFiles = (target?: DeviceFileTarget) =>
            createFileExplorerStore(() => connection?.files ?? null, application.clipboard, target);
        const setPane = (
            id: WorkspacePaneId,
            kind: PaneChoice,
            { catalog, target }: { readonly catalog?: AgentCatalog; readonly target?: DeviceFileTarget } = {},
        ) => {
            const { phase, openedAgents } = get();
            if (phase.kind !== "ready" || connection === null) {
                return;
            }
            const previous = phase.panes[id];
            if (
                previous.kind === kind &&
                (previous.kind !== "files" || previous.target?.profileId === target?.profileId)
            ) {
                return;
            }
            closePane(previous);
            const pane: WorkspacePane =
                kind === "terminals"
                    ? { kind }
                    : kind === "files"
                      ? { kind, target, store: createFiles(target) }
                      : kind === "agents"
                        ? { kind, store: agents }
                        : {
                              kind,
                              store: createAgentHistoryStore(
                                  connection.files,
                                  kind,
                                  application.clipboard.writeText,
                                  catalog,
                              ),
                          };
            const panes = { ...phase.panes, [id]: pane };
            const openingAgent = isHistoryAgent(kind);
            if (openingAgent || !paneIds.some((paneId) => panes[paneId].kind === "agents")) {
                agents.getState().pause();
            }
            set({
                phase: { ...phase, panes },
                openedAgents: openingAgent && !openedAgents.includes(kind) ? [...openedAgents, kind] : openedAgents,
            });
            if (pane.kind !== "terminals") {
                pane.store.getState().open();
            }
        };
        const close = () => {
            agents.getState().reset();
            shellProbe?.abort();
            shellProbe = null;
            closeDialog();
            lifetime?.abort();
            lifetime = null;
            clearConnectionTimer();
            connectionAttempt?.abort();
            connectionAttempt = null;
            connection?.close();
            connection = null;
            const phase = get().phase;
            if (phase.kind === "ready") {
                for (const id of paneIds) {
                    closePane(phase.panes[id]);
                    phase.selected[id]?.store.getState().close();
                }
            }
            children.clear();
            clearTimer();
            if (expiration !== null) {
                clearTimeout(expiration);
                expiration = null;
            }
            set({ phase: { kind: "connecting" } });
        };
        const fail = (message: string) => {
            close();
            set({ phase: { kind: "failed", message } });
        };
        const endAccess = () => {
            application.deviceAccess.removeManagement(computerId);
            fail("Computer access has ended. Open a new link from the host.");
        };
        const openBoundTranscript = (
            paneId: WorkspacePaneId,
            harness: AgentHarnessId,
            target: {
                readonly path: string;
                readonly cwd: string;
                readonly title: string;
                readonly sessionId?: string;
            },
        ) => {
            const after = get().phase;
            if (after.kind !== "ready") {
                return;
            }
            const pane = after.panes[paneId];
            if (pane.kind !== harness) {
                return;
            }
            const currentConv = pane.store.getState().phase;
            if (currentConv.kind === "conversation" && sameTranscriptPath(currentConv.session.path, target.path)) {
                return;
            }
            pane.store.getState().openTranscript({
                path: target.path,
                project: target.cwd,
                title: target.title,
                ...(target.sessionId === undefined ? {} : { sessionId: target.sessionId }),
            });
        };
        const activate = (id: string) => {
            const phase = get().phase;
            if (phase.kind !== "ready" || !phase.list.terminals.some((terminal) => terminal.id === id)) {
                return;
            }
            phase.selected[targetPane]?.store.getState().close();
            const store = createTerminalStore(terminalApplication, id);
            store.getState().open();
            clearTimer();
            set({
                phase: { ...phase, selected: { ...phase.selected, [targetPane]: { id, store } }, operation: null },
            });
        };
        const receive = async (message: ManagementReply, signal: AbortSignal) => {
            if (signal.aborted) {
                return;
            }
            const phase = get().phase;
            switch (message.kind) {
                case "management.state": {
                    if (phase.kind === "connecting") {
                        application.deviceAccess.visitManagement(computerId);
                        navigation.getState().refresh();
                        clearTimer();
                        const files = createFiles();
                        set({
                            phase: {
                                kind: "ready",
                                link: "connected",
                                list: withTerminalNames(message.state),
                                selected: { first: null, second: null },
                                panes: {
                                    first: { kind: "terminals" },
                                    second: { kind: "files", store: files, target: undefined },
                                },
                                operation: null,
                                dialog: null,
                                pendingAgent: null,
                                problem: null,
                            },
                        });
                        return;
                    }
                    if (phase.kind !== "ready") {
                        return;
                    }
                    const exists = (id: string) => message.state.terminals.some((terminal) => terminal.id === id);
                    for (const id of children.keys()) {
                        if (!exists(id)) {
                            children.delete(id);
                        }
                    }
                    const selected = { ...phase.selected };
                    for (const pane of paneIds) {
                        const child = selected[pane];
                        if (child !== null && !exists(child.id)) {
                            child.store.getState().close();
                            selected[pane] = null;
                        }
                    }
                    const finished = phase.operation?.action === "close" && !exists(phase.operation.terminalId);
                    if (finished) {
                        clearTimer();
                    }
                    let pendingAgent = phase.pendingAgent;
                    let boundTarget: {
                        readonly pane: WorkspacePaneId;
                        readonly harness: AgentHarnessId;
                        readonly path: string;
                        readonly cwd: string;
                        readonly title: string;
                        readonly sessionId?: string;
                    } | null = null;
                    if (pendingAgent !== null) {
                        const matched = message.state.terminals.find(({ id }) => id === pendingAgent?.terminalId);
                        if (matched === undefined) {
                            pendingAgent = null;
                        } else if (matched.agentSession?.transcriptPath !== undefined) {
                            boundTarget = {
                                pane: pendingAgent.pane,
                                harness: pendingAgent.harness,
                                path: matched.agentSession.transcriptPath,
                                cwd: matched.agentSession.cwd,
                                title: pendingAgent.prompt,
                                ...(matched.agentSession.sessionId === undefined
                                    ? {}
                                    : { sessionId: matched.agentSession.sessionId }),
                            };
                            pendingAgent = null;
                        }
                    }
                    set({
                        phase: {
                            ...phase,
                            link: "connected",
                            list: withTerminalNames(message.state),
                            selected,
                            pendingAgent,
                            operation: finished ? null : phase.operation,
                        },
                    });
                    if (boundTarget !== null) {
                        openBoundTranscript(boundTarget.pane, boundTarget.harness, boundTarget);
                    }
                    return;
                }
                case "management.opened": {
                    if (
                        phase.kind !== "ready" ||
                        phase.operation === null ||
                        phase.operation.action === "close" ||
                        phase.operation.action === "send-agent-prompt"
                    ) {
                        return;
                    }
                    const operation = phase.operation;
                    const device = await application.api.joinDevice(
                        message.terminalId,
                        {
                            ticket: message.ticket,
                            label: application.deviceLabel,
                        },
                        signal,
                    );
                    if (signal.aborted) {
                        return;
                    }
                    children.set(message.terminalId, { ...device, encryptionSecret: message.encryptionSecret });
                    if (operation.action !== "start-agent") {
                        activate(message.terminalId);
                        return;
                    }
                    clearTimer();
                    setPane(targetPane, operation.harness);
                    const current = get().phase;
                    if (current.kind !== "ready") {
                        return;
                    }
                    const live = current.list.terminals.find(({ id }) => id === message.terminalId);
                    const transcriptPath = operation.transcriptPath ?? live?.agentSession?.transcriptPath;
                    const sessionId = operation.sessionId ?? live?.agentSession?.sessionId;
                    if (transcriptPath !== undefined) {
                        set({ phase: { ...current, operation: null, pendingAgent: null } });
                        openBoundTranscript(targetPane, operation.harness, {
                            path: transcriptPath,
                            cwd: operation.cwd,
                            title: operation.prompt,
                            ...(sessionId === undefined ? {} : { sessionId }),
                        });
                    } else {
                        set({
                            phase: {
                                ...current,
                                operation: null,
                                pendingAgent: {
                                    pane: targetPane,
                                    terminalId: message.terminalId,
                                    harness: operation.harness,
                                    cwd: operation.cwd,
                                    prompt: operation.prompt,
                                },
                            },
                        });
                    }
                    return;
                }
                case "management.prompt-sent":
                    if (phase.kind === "ready" && phase.operation?.action === "send-agent-prompt") {
                        clearTimer();
                        set({ phase: { ...phase, operation: null } });
                    }
                    return;
                case "management.error":
                    clearTimer();
                    if (phase.kind === "ready") {
                        set({
                            phase: {
                                ...phase,
                                operation: null,
                                problem: managementErrorMessage(phase.operation, message.code),
                            },
                        });
                    }
                    return;
                default:
                    return message satisfies never;
            }
        };
        const open = async (signal: AbortSignal) => {
            const grant = parseSharingGrant(application.location.takeFragment());
            let access = application.deviceAccess.readManagement(computerId);
            if (grant !== null) {
                const joined = await application.api.joinDevice(
                    computerId,
                    { ticket: grant.ticket, label: application.deviceLabel },
                    signal,
                );
                signal.throwIfAborted();
                access = { ...joined, encryptionSecret: grant.encryptionSecret };
                application.deviceAccess.writeManagement(computerId, access);
            }
            if (access === null || access.accessExpiresAt <= Date.now()) {
                fail("Open a new computer link from Clayton on the host.");
                return;
            }
            const scheduleExpiration = (at: number) => {
                const remaining = at - Date.now();
                if (remaining <= 0) {
                    fail("Computer access has expired. Open a new link from the host.");
                    return;
                }
                expiration = setTimeout(() => scheduleExpiration(at), Math.min(remaining, 2_147_483_647));
            };
            scheduleExpiration(access.accessExpiresAt);
            const key = await importTerminalKey(access.encryptionSecret, computerId);
            signal.throwIfAborted();
            void connect(access, key, signal, 0);
        };

        const restoreWorkspace = (files: ViewerConnection["files"]) => {
            const phase = get().phase;
            if (phase.kind !== "ready") {
                return;
            }
            for (const pane of Object.values(phase.panes)) {
                if (pane.kind === "files") {
                    pane.store.getState().open();
                } else if (pane.kind === "screen") {
                    pane.store.getState().retry();
                } else if (pane.kind !== "agents" && pane.kind !== "terminals") {
                    pane.store.getState().replaceFiles(files);
                }
            }
        };
        const connect = async (
            access: DeviceAccess,
            key: TerminalKey,
            lifetimeSignal: AbortSignal,
            attempt: number,
        ) => {
            if (lifetimeSignal.aborted) {
                return;
            }
            const started = performance.now();
            const controller = new AbortController();
            connectionAttempt = controller;
            const signal = AbortSignal.any([controller.signal, lifetimeSignal]);
            let established = false;
            let restored = false;
            const restoreOnce = () => {
                if (established && !restored && !signal.aborted && connection !== null) {
                    restored = true;
                    restoreWorkspace(connection.files);
                }
            };
            const retry = (reason: string, closeCode?: number) => {
                if (signal.aborted) {
                    return;
                }
                clearConnectionTimer();
                controller.abort();
                connection = null;
                const phase = get().phase;
                const next = established ? 1 : attempt + 1;
                if (next > (phase.kind === "ready" ? MAX_WORKSPACE_RETRIES : MAX_INITIAL_RETRIES)) {
                    fail("Clayton could not reconnect to this computer. Try again.");
                    return;
                }
                console.info("Clayton computer connection interrupted", { reason, closeCode, attempt: next });
                if (phase.kind === "ready") {
                    clearTimer();
                    shellProbe?.abort();
                    shellProbe = null;
                    closeDialog();
                    set({
                        phase: {
                            ...phase,
                            link: "reconnecting",
                            operation: null,
                            dialog: null,
                            problem:
                                phase.operation === null
                                    ? phase.problem
                                    : "Connection dropped. Check the terminal list before trying that action again.",
                        },
                    });
                }
                const delay = RETRY_DELAYS[Math.min(next - 1, RETRY_DELAYS.length - 1)] ?? 10_000;
                connectionTimer = setTimeout(() => {
                    connectionTimer = null;
                    void connect(access, key, lifetimeSignal, next);
                }, delay);
            };
            const ended = (closure: ViewerClosure) => {
                if (signal.aborted) {
                    return;
                }
                switch (closure.kind) {
                    case "access-ended":
                        endAccess();
                        break;
                    case "connection-lost":
                    case "host-restarted":
                        if (closure.kind === "connection-lost") {
                            retry(closure.reason, closure.closeCode);
                        } else {
                            retry(closure.kind);
                        }
                        break;
                    case "rejected":
                        console.warn("Clayton computer connection rejected", { code: closure.code });
                        fail("Clayton could not verify this computer connection. Try again.");
                        break;
                    case "closed":
                        break;
                }
            };
            connectionTimer = setTimeout(() => retry("handshake_timeout"), CONNECTION_TIMEOUT);
            try {
                const connected = await connectViewer({
                    api: application.api,
                    origin: application.origin,
                    computerId,
                    deviceCredential: access.deviceCredential,
                    key,
                    size: { cols: 80, rows: 24 },
                    passive: true,
                    followProgramStatus: false,
                    fileExplorer: true,
                    signal,
                    onManagement: (message) => {
                        const firstState = message.kind === "management.state" && !established;
                        if (firstState) {
                            established = true;
                            clearConnectionTimer();
                            if (attempt > 0) {
                                console.info("Clayton computer connection restored", {
                                    attempt,
                                    handshakeMs: Math.round(performance.now() - started),
                                });
                            }
                        }
                        void receive(message, signal).then(restoreOnce, () => {
                            const current = get().phase;
                            if (!signal.aborted && current.kind === "ready") {
                                clearTimer();
                                set({
                                    phase: {
                                        ...current,
                                        operation: null,
                                        problem: "Could not open this terminal. Try again.",
                                    },
                                });
                            }
                        });
                    },
                    events: {
                        onHostOffline: () => undefined,
                        onClosed: ended,
                        onSnapshot: () => undefined,
                        onOutput: () => undefined,
                        onResized: () => undefined,
                        onExited: () => undefined,
                        onProgramStatus: () => undefined,
                    },
                });
                if (signal.aborted) {
                    connected.close();
                } else {
                    connection = connected;
                    restoreOnce();
                }
            } catch (error) {
                if (signal.aborted) {
                    return;
                }
                if (error instanceof ClaytonError && (error.code === "access_ended" || error.code === "unauthorized")) {
                    endAccess();
                } else {
                    retry(error instanceof ClaytonError ? error.code : "connect_failed");
                }
            }
        };

        const showDialog = (dialog: Extract<Phase, { kind: "ready" }>["dialog"]) => {
            shellProbe?.abort();
            shellProbe = null;
            const phase = get().phase;
            if (phase.kind === "ready") {
                closeDialog();
                set({ phase: { ...phase, dialog } });
            }
        };

        return {
            phase: { kind: "connecting" },
            navigation,
            openedAgents: [],
            activePane: "first",
            inputOpen: false,
            activatePane: (pane) => {
                if (get().activePane !== pane) {
                    set({ activePane: pane });
                }
            },
            toggleInput: () => set({ inputOpen: !get().inputOpen }),
            openAgent: (pane, id) => {
                const { phase } = agents.getState();
                const match = phase.kind === "unsupported" ? undefined : phase.found.find((agent) => agent.id === id);
                if (match !== undefined) {
                    setPane(pane, id, { catalog: match.catalog });
                    return;
                }
                const current = get().phase;
                if (current.kind === "ready" && current.list.agentHarnesses?.some((harness) => harness.id === id)) {
                    setPane(pane, id);
                }
            },
            open: () => {
                close();
                const controller = new AbortController();
                lifetime = controller;
                void open(controller.signal).catch((error: unknown) => {
                    if (controller.signal.aborted) {
                        return;
                    }
                    if (error instanceof ClaytonError && error.code === "access_ended") {
                        endAccess();
                    } else {
                        fail("Could not open the computer. Try again or request a new link.");
                    }
                });
            },
            close,
            openScreen: (pane, display) => {
                const { phase } = get();
                if (phase.kind !== "ready" || !phase.list.screens?.includes(display)) {
                    return;
                }
                const previous = phase.panes[pane];
                if (previous.kind === "screen" && previous.display === display) {
                    return;
                }
                closePane(previous);
                const panes: typeof phase.panes = {
                    ...phase.panes,
                    [pane]: {
                        kind: "screen",
                        display,
                        store: createScreenPreviewStore(display, () => connection?.files ?? null),
                    },
                };
                if (!paneIds.some((slot) => panes[slot].kind === "agents")) {
                    agents.getState().pause();
                }
                set({ phase: { ...phase, panes }, inputOpen: false });
            },
            openTerminal: (pane, id) => {
                const { phase, run } = get();
                if (phase.kind !== "ready" || phase.operation !== null || connection === null) {
                    return;
                }
                setPane(pane, "terminals");
                if (phase.selected[pane]?.id !== id || (children.get(id)?.accessExpiresAt ?? 0) <= Date.now()) {
                    run({ action: "open", terminalId: id }, pane);
                }
            },
            showList: (pane) => {
                setPane(pane, "terminals");
                const { phase } = get();
                if (phase.kind === "ready" && phase.selected[pane] !== null) {
                    phase.selected[pane].store.getState().close();
                    set({ phase: { ...phase, selected: { ...phase.selected, [pane]: null } } });
                }
            },
            setPane,
            openDeviceFiles: (pane, optionId) => {
                const { phase } = get();
                if (phase.kind === "ready") {
                    const device = workspaceFileOptions(phase.list).devices.find(({ id }) => id === optionId);
                    if (device !== undefined) {
                        setPane(pane, "files", { target: device.target });
                    }
                }
            },
            revealFile: (id, path) => {
                const target = id === "first" ? "second" : "first";
                setPane(target, "files");
                const phase = get().phase;
                if (phase.kind === "ready") {
                    const pane = phase.panes[target];
                    if (pane.kind === "files") {
                        pane.store.getState().reveal(path);
                    }
                }
            },
            showDevices: () => {
                if (get().phase.kind !== "ready") {
                    return;
                }
                const store = createDevicesStore(application, computerId, endAccess, "computer");
                showDialog({ kind: "devices", store });
                store.getState().load();
            },
            showSharing: () => {
                if (get().phase.kind !== "ready") {
                    return;
                }
                const store = createSharingStore(application, computerId, endAccess);
                showDialog({ kind: "sharing", store });
                store.getState().start();
            },
            showProfiles: (pane) => {
                const phase = get().phase;
                if (phase.kind !== "ready" || connection === null || phase.operation !== null) {
                    return;
                }
                targetPane = pane;
                const platform = phase.list.executableProbe;
                if (platform === undefined) {
                    showDialog({ kind: "shell-probe-unsupported" });
                    return;
                }
                showDialog({ kind: "detecting-shells" });
                const controller = new AbortController();
                shellProbe = controller;
                void detectShellChoices(platform, phase.list.profiles, connection.files, controller.signal).then(
                    (choices) => {
                        if (!controller.signal.aborted) {
                            showDialog({ kind: "new", choices });
                        }
                    },
                    () => {
                        if (!controller.signal.aborted) {
                            showDialog({ kind: "shell-probe-failed", pane });
                        }
                    },
                );
            },
            showStartAgent: (pane, harness, defaultCwd) => {
                const phase = get().phase;
                if (phase.kind !== "ready" || phase.operation !== null) {
                    return;
                }
                showDialog({
                    kind: "start-agent",
                    harness,
                    pane,
                    defaultCwd: defaultCwd ?? phase.list.fileExplorerRoot ?? phase.list.fileHome ?? "",
                });
            },
            startAgent: (pane, options) => {
                get().run(
                    {
                        action: "start-agent",
                        harness: options.harness,
                        cwd: options.cwd,
                        prompt: options.prompt,
                        ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
                        ...(options.transcriptPath === undefined ? {} : { transcriptPath: options.transcriptPath }),
                    },
                    pane,
                );
            },
            sendAgentPrompt: (terminalId, prompt) => {
                get().run({ action: "send-agent-prompt", terminalId, prompt });
            },
            stopAgent: (terminalId) => {
                get().run({ action: "close", terminalId });
            },
            openAgentChat: (pane, terminalId) => {
                const phase = get().phase;
                if (phase.kind !== "ready") {
                    return;
                }
                const terminal = phase.list.terminals.find(({ id }) => id === terminalId);
                const session = terminal?.agentSession;
                if (session === undefined) {
                    return;
                }
                setPane(pane, session.harness);
                const after = get().phase;
                if (after.kind !== "ready") {
                    return;
                }
                const fallbackTitle = terminal?.label ?? `${historyAgents[session.harness].label} session`;
                if (session.transcriptPath !== undefined) {
                    openBoundTranscript(pane, session.harness, {
                        path: session.transcriptPath,
                        cwd: session.cwd,
                        title: fallbackTitle,
                        ...(session.sessionId === undefined ? {} : { sessionId: session.sessionId }),
                    });
                } else {
                    set({
                        phase: {
                            ...after,
                            pendingAgent: {
                                pane,
                                terminalId,
                                harness: session.harness,
                                cwd: session.cwd,
                                prompt: fallbackTitle,
                            },
                        },
                    });
                }
            },
            startRename: (id) => showDialog({ kind: "rename", id, problem: null }),
            saveName: (name) => {
                const { phase } = get();
                if (phase.kind !== "ready" || phase.dialog?.kind !== "rename") {
                    return;
                }
                try {
                    application.deviceAccess.rename(phase.dialog.id, name);
                    set({ phase: { ...phase, list: withTerminalNames(phase.list), dialog: null } });
                } catch (error) {
                    showDialog({
                        ...phase.dialog,
                        problem:
                            error instanceof ClaytonError && error.code === "invalid_computer_name"
                                ? "Enter a terminal name between 1 and 60 characters."
                                : "This browser could not save the name. Try again.",
                    });
                }
            },
            confirmClose: (id) => showDialog({ kind: "close", id }),
            dismissDialog: () => showDialog(null),
            run: (request, pane) => {
                const phase = get().phase;
                if (phase.kind !== "ready" || phase.operation !== null || connection === null) {
                    return;
                }
                if (pane !== undefined) {
                    targetPane = pane;
                }
                if (request.action === "open") {
                    const access = children.get(request.terminalId);
                    if (access !== undefined && access.accessExpiresAt > Date.now()) {
                        activate(request.terminalId);
                        return;
                    }
                }
                closeDialog();
                set({ phase: { ...phase, operation: request, dialog: null, problem: null } });
                timer = setTimeout(
                    () => fail("Clayton did not respond. Reconnect to check your terminals."),
                    OPERATION_TIMEOUT,
                );
                connection.manage(request);
            },
        };
    });
}

/** The open terminal that a phone's input sheet types into: the active pane's, else the other pane's. */
export function inputTerminal(
    selected: Readonly<Record<WorkspacePaneId, OpenTerminal | null>>,
    activePane: WorkspacePaneId,
): OpenTerminal | null {
    return selected[activePane] ?? selected[activePane === "first" ? "second" : "first"];
}
