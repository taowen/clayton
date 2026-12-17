import type { ManagementState } from "@clayton/client";
import {
    Bot,
    Keyboard,
    type LucideIcon,
    MessageSquare,
    Pencil,
    Plus,
    Share2,
    Square,
    SquareTerminal,
    X,
} from "lucide-react";
import { useStore } from "zustand";
import { StartAgentForm } from "../../components/computer/start-agent-form.tsx";
import { NameForm } from "../../components/terminal/name-form.tsx";
import { Alert } from "../../components/ui/alert.tsx";
import { Button, iconButtonClassName } from "../../components/ui/button.tsx";
import { Dialog } from "../../components/ui/dialog.tsx";
import { Notice } from "../../components/ui/notice.tsx";
import { SplitPanes } from "../../components/ui/split-panes.tsx";
import { cn } from "../../components/utils/class-names.ts";
import { NarrowScreen } from "../../components/utils/narrow-screen.tsx";
import { historyAgents } from "../../view-models/computer/history-agents.ts";
import {
    inputTerminal,
    type TerminalManagementStore,
    type WorkspacePane,
    type WorkspacePaneId,
    workspaceFileOptions,
    workspacePaneOptions,
} from "../../view-models/computer/terminal-management-store.ts";
import { currentComputerName } from "../../view-models/terminal/computer-navigation-store.ts";
import { ComputerMenu } from "../terminal/computer-menu.tsx";
import { DevicesDialog } from "../terminal/devices-dialog.tsx";
import { FileExplorer } from "../terminal/file-explorer.tsx";
import { RenameComputerDialog } from "../terminal/rename-computer-dialog.tsx";
import { TerminalInput, TerminalPage } from "../terminal/terminal-page.tsx";
import { AgentCatalogPanel } from "./agent-catalog-panel.tsx";
import { AgentHistoryPanel } from "./agent-history-panel.tsx";
import { ScreenPreview } from "./screen-preview.tsx";
import { SharingDialog } from "./sharing-dialog.tsx";

export function ComputerPage({ store }: { readonly store: TerminalManagementStore }) {
    const computer = useStore(store.getState().navigation);
    const phase = useStore(store, (state) => state.phase);
    const openedAgents = useStore(store, (state) => state.openedAgents);
    const activePane = useStore(store, (state) => state.activePane);
    const inputOpen = useStore(store, (state) => state.inputOpen);
    const options = [...workspacePaneOptions, ...openedAgents.map((id) => ({ id, label: historyAgents[id].label }))];
    const {
        open,
        openTerminal,
        openScreen,
        showList,
        showProfiles,
        showStartAgent,
        startAgent,
        sendAgentPrompt,
        stopAgent,
        openAgentChat,
        navigation,
        showDevices,
        showSharing,
        setPane,
        openDeviceFiles,
        openAgent,
        revealFile,
        startRename,
        saveName,
        confirmClose,
        dismissDialog,
        run,
        activatePane,
        toggleInput,
    } = store.getState();
    if (phase.kind === "connecting") {
        return <Notice title="Connecting to the computer…" pending />;
    }
    if (phase.kind === "failed") {
        return <Notice title={phase.message} action={<Button onClick={open}>Try again</Button>} />;
    }

    const reconnecting = phase.link === "reconnecting";
    const fileOptions = workspaceFileOptions(phase.list);
    const pending = reconnecting || phase.operation !== null;
    const agentHarnesses = phase.list.agentHarnesses ?? [];
    const agentTerminals = phase.list.terminals.filter((terminal) => terminal.agentSession !== undefined);
    const terminalOptions = phase.list.terminals.map(({ id, label }) => ({ id, label, value: `terminal:${id}` }));
    const screens = phase.list.screens ?? [];
    const screenPickerOnHost = phase.list.screenPickerOnHost === true;
    const screenLabel = (display: number) => (screenPickerOnHost ? "Screen (choose on host)" : `Screen ${display + 1}`);
    const closing = phase.dialog?.kind === "close" ? phase.dialog.id : null;
    const closeTarget = phase.list.terminals.find(({ id }) => id === closing);
    const renaming = phase.dialog?.kind === "rename" ? phase.dialog : null;
    const renameTarget = phase.list.terminals.find(({ id }) => id === renaming?.id);
    const startingAgent = phase.dialog?.kind === "start-agent" ? phase.dialog : null;
    const startingHarness =
        startingAgent === null ? undefined : agentHarnesses.find(({ id }) => id === startingAgent.harness);

    const paneContent = (id: WorkspacePaneId, pane: WorkspacePane, narrow: boolean) => {
        if (pane.kind === "files") {
            return <FileExplorer store={pane.store} />;
        }
        if (pane.kind === "agents") {
            return (
                <AgentCatalogPanel
                    store={pane.store}
                    agentHarnesses={agentHarnesses}
                    runningSessions={agentTerminals}
                    pending={pending}
                    onSelect={(agent) => openAgent(id, agent)}
                    onStartAgent={(harness) => showStartAgent(id, harness)}
                    onOpenRunning={(terminalId) => openAgentChat(id, terminalId)}
                    onOpenTerminal={(terminalId) => openTerminal(id, terminalId)}
                    onStopSession={stopAgent}
                />
            );
        }
        if (pane.kind === "screen") {
            return (
                <ScreenPreview
                    key={pane.display}
                    label={screenLabel(pane.display)}
                    chooseOnHost={screenPickerOnHost}
                    supportsInteraction={
                        phase.list.jsonScript === "powershell" && phase.list.screens?.length === 1 && pane.display === 0
                    }
                    store={pane.store}
                />
            );
        }
        if (pane.kind !== "terminals") {
            const harness = agentHarnesses.find((item) => item.id === pane.kind);
            const matchingRunning = agentTerminals.filter((terminal) => terminal.agentSession?.harness === pane.kind);
            const matchingPending =
                phase.pendingAgent !== null && phase.pendingAgent.harness === pane.kind ? phase.pendingAgent : null;
            return (
                <AgentHistoryPanel
                    store={pane.store}
                    canStart={harness !== undefined}
                    runningSessions={matchingRunning}
                    pendingSession={matchingPending}
                    pending={pending}
                    onRevealFile={(path) => revealFile(id, path)}
                    onOpenRunning={(terminalId) => openAgentChat(id, terminalId)}
                    onOpenTerminal={(terminalId) => openTerminal(id, terminalId)}
                    onStopSession={stopAgent}
                    onSendPrompt={sendAgentPrompt}
                    {...(harness === undefined
                        ? {}
                        : {
                              onNewSession: () => showStartAgent(id, harness.id),
                              onResumeSession: (options) =>
                                  startAgent(id, {
                                      harness: harness.id,
                                      cwd: options.cwd,
                                      sessionId: options.sessionId,
                                      transcriptPath: options.transcriptPath,
                                      prompt: options.prompt,
                                  }),
                          })}
                />
            );
        }
        const selected = phase.selected[id];
        if (selected === null) {
            return (
                <TerminalList
                    terminals={phase.list.terminals}
                    pending={pending}
                    onNew={narrow ? () => showProfiles(id) : null}
                    onSelect={(terminalId) => openTerminal(id, terminalId)}
                    onOpenChat={(terminalId) => openAgentChat(id, terminalId)}
                    onRename={startRename}
                    onClose={confirmClose}
                    onStopAgent={stopAgent}
                />
            );
        }
        const selectedMeta = phase.list.terminals.find(({ id: terminalId }) => terminalId === selected.id);
        return (
            <div className="flex h-full min-h-0 flex-col">
                {selectedMeta?.agentSession !== undefined && (
                    <div className="flex shrink-0 items-center justify-between gap-2 border-b border-black/[0.06] bg-fill-1 px-3 py-1.5 text-12">
                        <span className="inline-flex min-w-0 items-center gap-1.5 font-medium text-foreground">
                            <Bot aria-hidden="true" className="size-3.5 shrink-0 text-success" />
                            <span className="truncate">Agent session · {selectedMeta.label}</span>
                        </span>
                        <div className="flex shrink-0 items-center gap-1">
                            <Button
                                variant="secondary"
                                disabled={pending}
                                onClick={() => openAgentChat(id, selected.id)}
                            >
                                <MessageSquare aria-hidden="true" className="size-3.5" />
                                Chat
                            </Button>
                            <Button variant="danger" disabled={pending} onClick={() => stopAgent(selected.id)}>
                                <Square aria-hidden="true" className="size-3.5" />
                                Stop
                            </Button>
                        </div>
                    </div>
                )}
                <div className="min-h-0 flex-1">
                    <TerminalPage
                        key={selected.id}
                        store={selected.store}
                        presentation={{
                            kind: "embedded",
                            onReconnect: () => openTerminal(id, selected.id),
                            inputInSheet: narrow,
                        }}
                    />
                </div>
            </div>
        );
    };
    const computerMenu = (compact: boolean) => (
        <ComputerMenu
            compact={compact}
            computerId={computer.computerId}
            name={currentComputerName(computer)}
            computers={computer.computers}
            status={null}
            terminalTitle={null}
            destination="/computer/$computerId"
            onRefresh={computer.refresh}
            onRename={computer.startRename}
            onDevices={showDevices}
        />
    );
    const shareButton = (
        <Button
            variant="secondary"
            onClick={showSharing}
            disabled={reconnecting}
            className="max-sm:size-11 max-sm:border-transparent max-sm:px-0"
        >
            <Share2 aria-hidden="true" className="size-4" />
            <span className="max-sm:sr-only">Share computer</span>
        </Button>
    );
    const paneSwitcher = (id: WorkspacePaneId, chip: boolean) => {
        const pane = phase.panes[id];
        const selected = pane.kind === "terminals" ? phase.selected[id] : null;
        return (
            <select
                aria-label={paneLabel(id)}
                className={cn(
                    "select-chevron min-h-9 min-w-0 cursor-pointer appearance-none rounded-full border-0 bg-fill-2 py-0 pr-8 pl-3.5 text-13 font-medium text-foreground transition-colors duration-150 hover:bg-fill-3 pointer-coarse:min-h-11",
                    chip && "min-h-11 flex-1 truncate",
                    chip && id === activePane && "bg-white shadow-[0_1px_3px_rgba(23,30,36,0.12)] hover:bg-white",
                )}
                value={
                    pane.kind === "screen"
                        ? `screen:${pane.display}`
                        : pane.kind === "files" && pane.target !== undefined
                          ? `files:${pane.target.profileId}`
                          : selected === null
                            ? pane.kind
                            : `terminal:${selected.id}`
                }
                onChange={(event) => {
                    const value = event.currentTarget.value;
                    if (value === "terminals") {
                        showList(id);
                        return;
                    }
                    if (value === "files") {
                        setPane(id, "files");
                        return;
                    }
                    if (fileOptions.devices.some((option) => option.id === value)) {
                        openDeviceFiles(id, value);
                        return;
                    }
                    const option = options.find(({ id }) => id === value);
                    if (option !== undefined) {
                        setPane(id, option.id);
                        return;
                    }
                    const screen = screens.find((display) => `screen:${display}` === value);
                    if (screen !== undefined) {
                        openScreen(id, screen);
                        return;
                    }
                    const terminal = terminalOptions.find((option) => option.value === value);
                    if (terminal !== undefined) {
                        openTerminal(id, terminal.id);
                    }
                }}
            >
                {options.map(({ id, label }) => (
                    <option key={id} value={id}>
                        {label}
                    </option>
                ))}
                <option value="files">{fileOptions.hostLabel}</option>
                {fileOptions.devices.map(({ id, label }) => (
                    <option key={id} value={id}>
                        {label}
                    </option>
                ))}
                {terminalOptions.map(({ id, label, value }) => (
                    <option key={id} value={value} disabled={pending}>
                        {label}
                    </option>
                ))}
                {screens.map((display) => (
                    <option key={`screen:${display}`} value={`screen:${display}`} disabled={reconnecting}>
                        {screenLabel(display)}
                    </option>
                ))}
            </select>
        );
    };
    const typingInto =
        phase.panes[activePane].kind === "screen"
            ? null
            : inputTerminal(
                  {
                      first: phase.panes.first.kind === "screen" ? null : phase.selected.first,
                      second: phase.panes.second.kind === "screen" ? null : phase.selected.second,
                  },
                  activePane,
              );
    // On a phone the panes get the whole screen; one bar at the bottom, within reach of a thumb, holds every control.
    const workspaceToolbar = (
        <div className="shrink-0 border-t border-black/[0.06] bg-sidebar pb-[env(safe-area-inset-bottom)]">
            {inputOpen && typingInto !== null ? (
                <section aria-label="Terminal input" className="border-b border-black/[0.06] pb-1">
                    <TerminalInput key={typingInto.id} store={typingInto.store} sheet />
                </section>
            ) : null}
            <nav aria-label="Workspace" className="flex items-center gap-1 px-1 py-1">
                {paneSwitcher("first", true)}
                {paneSwitcher("second", true)}
                <button
                    type="button"
                    aria-label="Terminal input"
                    aria-pressed={inputOpen && typingInto !== null}
                    disabled={typingInto === null}
                    onClick={toggleInput}
                    className={cn(
                        iconButtonClassName,
                        "size-11 aria-pressed:bg-foreground aria-pressed:text-background",
                    )}
                >
                    <Keyboard aria-hidden="true" />
                </button>
                {computerMenu(true)}
                {shareButton}
            </nav>
        </div>
    );
    const workspacePane = (id: WorkspacePaneId, narrow: boolean) => {
        const pane = phase.panes[id];
        const selected = pane.kind === "terminals" ? phase.selected[id] : null;
        return (
            <section
                id={`workspace-${id}`}
                aria-label={paneLabel(id)}
                onPointerDownCapture={() => activatePane(id)}
                className="flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md bg-background shadow-module max-sm:rounded-none max-sm:shadow-none"
            >
                {narrow ? null : (
                    <div className="flex shrink-0 items-center gap-1 px-2 pt-2">
                        {paneSwitcher(id, false)}
                        {selected === null ? null : (
                            <TerminalAction
                                label="Rename terminal"
                                icon={Pencil}
                                onClick={() => startRename(selected.id)}
                            />
                        )}
                        {pane.kind === "terminals" && selected === null ? (
                            <Button
                                variant="secondary"
                                className="ml-auto shrink-0 whitespace-nowrap"
                                onClick={() => showProfiles(id)}
                                disabled={pending}
                            >
                                <Plus aria-hidden="true" className="size-4" />
                                New terminal
                            </Button>
                        ) : null}
                    </div>
                )}
                <div className="min-h-0 min-w-0 flex-1 overflow-hidden">{paneContent(id, pane, narrow)}</div>
            </section>
        );
    };
    return (
        <NarrowScreen>
            {(narrow) => (
                <div className="flex h-dvh flex-col bg-sidebar text-foreground">
                    <h1 className="sr-only">Computer workspace</h1>
                    {narrow ? null : (
                        <header className="flex shrink-0 items-center gap-2 px-2 py-1.5 sm:px-3">
                            <div className="min-w-0 flex-1">{computerMenu(false)}</div>
                            {shareButton}
                        </header>
                    )}
                    {reconnecting && (
                        <Alert tone="warning" role="status" className="mx-2 mb-2 shrink-0 sm:mx-3">
                            Reconnecting to the computer…
                        </Alert>
                    )}
                    {phase.problem === null ? null : (
                        <Alert tone="warning" role="alert" className="mx-2 mb-2 shrink-0 sm:mx-3">
                            {phase.problem}
                        </Alert>
                    )}
                    <div className="flex min-h-0 flex-1 px-2 pb-2 max-sm:px-0 max-sm:pb-0 sm:px-3 sm:pb-3">
                        <SplitPanes first={workspacePane("first", narrow)} second={workspacePane("second", narrow)} />
                    </div>
                    {narrow ? workspaceToolbar : null}
                    {renaming === null || renameTarget === undefined ? null : (
                        <Dialog
                            title="Rename terminal"
                            description="The name is saved in this browser."
                            onClose={dismissDialog}
                        >
                            <NameForm
                                label="Terminal name"
                                name={renameTarget.label}
                                problem={renaming.problem}
                                onSave={saveName}
                                onCancel={dismissDialog}
                            />
                        </Dialog>
                    )}
                    {startingAgent === null || startingHarness === undefined ? null : (
                        <Dialog
                            title={`New ${startingHarness.label} session`}
                            description="Start a managed agent session in a directory on this computer."
                            onClose={dismissDialog}
                        >
                            <StartAgentForm
                                harnessLabel={startingHarness.label}
                                defaultCwd={startingAgent.defaultCwd}
                                pending={pending}
                                onStart={({ cwd, prompt }) =>
                                    startAgent(startingAgent.pane, {
                                        harness: startingAgent.harness,
                                        cwd,
                                        prompt,
                                    })
                                }
                                onCancel={dismissDialog}
                            />
                        </Dialog>
                    )}
                    <RenameComputerDialog navigation={navigation} />
                    {phase.dialog?.kind === "devices" ? (
                        <DevicesDialog store={phase.dialog.store} onClose={dismissDialog} />
                    ) : null}
                    {phase.dialog?.kind === "sharing" ? (
                        <SharingDialog
                            store={phase.dialog.store}
                            onClose={dismissDialog}
                            sharesHistory={phase.list.fileHome !== undefined}
                        />
                    ) : null}
                    {phase.dialog?.kind === "new" ||
                    phase.dialog?.kind === "detecting-shells" ||
                    phase.dialog?.kind === "shell-probe-failed" ||
                    phase.dialog?.kind === "shell-probe-unsupported" ? (
                        <Dialog
                            title="New terminal"
                            description="Choose a shell installed on this computer."
                            onClose={dismissDialog}
                        >
                            {phase.dialog.kind === "detecting-shells" ? (
                                <p role="status" className="text-13 text-text-3">
                                    Checking installed shells…
                                </p>
                            ) : phase.dialog.kind === "shell-probe-unsupported" ? (
                                <p className="text-13 text-text-2">
                                    Update Clayton on this computer with{" "}
                                    <code className="font-mono text-12 text-foreground">
                                        npx @portalcrew/clayton@latest restart
                                    </code>
                                    .
                                </p>
                            ) : phase.dialog.kind === "shell-probe-failed" ? (
                                <div className="space-y-3">
                                    <p className="text-13 text-destructive">Could not check installed shells.</p>
                                    <Button
                                        variant="secondary"
                                        onClick={() =>
                                            showProfiles(
                                                phase.dialog?.kind === "shell-probe-failed"
                                                    ? phase.dialog.pane
                                                    : "first",
                                            )
                                        }
                                    >
                                        Try again
                                    </Button>
                                </div>
                            ) : phase.dialog.choices.length === 0 ? (
                                <p className="text-13 text-text-3">No supported shells were detected.</p>
                            ) : (
                                <div className="grid gap-0.5">
                                    {phase.dialog.choices.map(({ id, label, request }) => (
                                        <button
                                            key={id}
                                            type="button"
                                            className="flex min-h-10 items-center gap-2.5 rounded-[16px] px-3 text-left text-14 font-medium text-text-2 outline-none transition-colors duration-150 hover:bg-fill-2 hover:text-foreground active:bg-fill-3 pointer-coarse:min-h-11"
                                            onClick={() => run(request)}
                                        >
                                            <SquareTerminal
                                                aria-hidden="true"
                                                className="size-4 shrink-0 text-text-3"
                                            />
                                            {label}
                                        </button>
                                    ))}
                                </div>
                            )}
                        </Dialog>
                    ) : null}
                    {closeTarget === undefined ? null : (
                        <Dialog
                            title={`Close ${closeTarget.label}?`}
                            description="This ends the processes running in this terminal and disconnects its viewers."
                            onClose={dismissDialog}
                        >
                            <div className="flex justify-end gap-2">
                                <Button variant="secondary" onClick={dismissDialog}>
                                    Cancel
                                </Button>
                                <Button
                                    variant="danger"
                                    onClick={() => run({ action: "close", terminalId: closeTarget.id })}
                                >
                                    Close terminal
                                </Button>
                            </div>
                        </Dialog>
                    )}
                </div>
            )}
        </NarrowScreen>
    );
}

function TerminalList({
    terminals,
    pending,
    onSelect,
    onOpenChat,
    onRename,
    onClose,
    onStopAgent,
    onNew,
}: {
    readonly terminals: ManagementState["terminals"];
    readonly pending: boolean;
    /** Where the pane has no header, the list itself offers a new terminal. */
    readonly onNew: (() => void) | null;
    readonly onSelect: (id: string) => void;
    readonly onOpenChat: (id: string) => void;
    readonly onRename: (id: string) => void;
    readonly onClose: (id: string) => void;
    readonly onStopAgent: (id: string) => void;
}) {
    const shellTerminals = terminals.filter((terminal) => terminal.agentSession === undefined);
    const agentTerminals = terminals.filter((terminal) => terminal.agentSession !== undefined);
    return (
        <div className="h-full overflow-auto px-2 py-2">
            {onNew === null ? null : (
                <div className="flex items-center justify-between gap-2 px-1 pb-1">
                    <h2 className="pl-2 text-13 font-semibold text-foreground">Terminals</h2>
                    <Button variant="secondary" onClick={onNew} disabled={pending}>
                        <Plus aria-hidden="true" className="size-4" />
                        New terminal
                    </Button>
                </div>
            )}
            {terminals.length === 0 ? <p className="px-3 py-4 text-13 text-text-3">No terminals yet.</p> : null}
            <nav aria-label="Terminals" className="space-y-3">
                {agentTerminals.length > 0 && (
                    <div className="space-y-0.5">
                        <div className="px-3 pb-0.5 text-12 font-medium text-text-3">Agent sessions</div>
                        {agentTerminals.map(({ id, label }) => (
                            <div
                                key={id}
                                className="group/row flex min-w-0 items-center gap-0.5 rounded-[16px] pr-1 transition-colors duration-150 hover:bg-fill-2"
                            >
                                <button
                                    type="button"
                                    className="flex min-h-10 min-w-0 flex-1 items-center gap-2.5 rounded-[16px] px-3 text-left text-14 font-medium text-text-2 outline-none group-hover/row:text-foreground disabled:opacity-50 pointer-coarse:min-h-11"
                                    disabled={pending}
                                    title={label}
                                    onClick={() => onSelect(id)}
                                >
                                    <Bot aria-hidden="true" className="size-4 shrink-0 text-success" />
                                    <span className="truncate">{label}</span>
                                    <span className="shrink-0 rounded-full bg-fill-2 px-2 py-0.5 text-11 font-medium text-text-3">
                                        Agent
                                    </span>
                                </button>
                                <TerminalAction
                                    label={`Open chat for ${label}`}
                                    icon={MessageSquare}
                                    disabled={pending}
                                    onClick={() => onOpenChat(id)}
                                />
                                <TerminalAction
                                    label={`Stop ${label}`}
                                    icon={Square}
                                    disabled={pending}
                                    onClick={() => onStopAgent(id)}
                                />
                            </div>
                        ))}
                    </div>
                )}
                {shellTerminals.length > 0 && (
                    <div className="space-y-0.5">
                        {agentTerminals.length > 0 && (
                            <div className="px-3 pb-0.5 text-12 font-medium text-text-3">Shells</div>
                        )}
                        {shellTerminals.map(({ id, label }) => (
                            <div
                                key={id}
                                className="group/row flex min-w-0 items-center gap-0.5 rounded-[16px] pr-1 transition-colors duration-150 hover:bg-fill-2"
                            >
                                <button
                                    type="button"
                                    className="flex min-h-10 min-w-0 flex-1 items-center gap-2.5 rounded-[16px] px-3 text-left text-14 font-medium text-text-2 outline-none group-hover/row:text-foreground disabled:opacity-50 pointer-coarse:min-h-11"
                                    disabled={pending}
                                    title={label}
                                    onClick={() => onSelect(id)}
                                >
                                    <SquareTerminal aria-hidden="true" className="size-4 shrink-0 text-text-3" />
                                    <span className="truncate">{label}</span>
                                </button>
                                <TerminalAction label={`Rename ${label}`} icon={Pencil} onClick={() => onRename(id)} />
                                <TerminalAction
                                    label={`Close ${label}`}
                                    icon={X}
                                    disabled={pending}
                                    onClick={() => onClose(id)}
                                />
                            </div>
                        ))}
                    </div>
                )}
            </nav>
        </div>
    );
}

function TerminalAction({
    label,
    icon: Icon,
    onClick,
    disabled,
}: {
    readonly label: string;
    readonly icon: LucideIcon;
    readonly onClick: () => void;
    readonly disabled?: boolean;
}) {
    return (
        <button
            type="button"
            aria-label={label}
            title={label}
            className={iconButtonClassName}
            disabled={disabled}
            onClick={onClick}
        >
            <Icon aria-hidden="true" />
        </button>
    );
}

function paneLabel(id: WorkspacePaneId): string {
    return id === "first" ? "First pane" : "Second pane";
}
