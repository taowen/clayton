import { useStore } from "zustand";
import { ComposeBar } from "../../components/terminal/compose-bar.tsx";
import { KeyBar } from "../../components/terminal/key-bar.tsx";
import { TerminalSurface, type TerminalSurfaceProps } from "../../components/terminal/terminal-surface.tsx";
import { Alert, alertSurfaceClassName } from "../../components/ui/alert.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Notice } from "../../components/ui/notice.tsx";
import { cn } from "../../components/utils/class-names.ts";
import { formatMoment } from "../../components/utils/time.ts";
import type {
    DeviceAccessView,
    TerminalPanel,
    TerminalPhase,
    TerminalStore,
} from "../../view-models/terminal/terminal-store.ts";
import { DevicesDialog } from "./devices-dialog.tsx";
import { FileExplorer } from "./file-explorer.tsx";
import { ProgramWaiting } from "./terminal-status.tsx";
import { type TerminalPresentation, TerminalToolbar } from "./terminal-toolbar.tsx";

export function TerminalPage({
    store,
    presentation,
}: {
    readonly store: TerminalStore;
    readonly presentation: TerminalPresentation;
}) {
    const phase = useStore(store, (state) => state.phase);
    const access = useStore(store, (state) => state.access);
    const panel = useStore(store, (state) => state.panel);
    // Actions are stable for the store's lifetime; only state drives rendering.
    const { input, retry, bindSink, viewportSize, openDevices, openFiles, closePanel } = store.getState();
    const typing = phase.kind === "live" && phase.exitCode === null;
    return (
        <div
            className={
                presentation.kind === "standalone"
                    ? "flex h-dvh flex-col bg-background text-foreground"
                    : "flex h-full flex-col bg-background"
            }
        >
            {presentation.kind === "standalone" ? (
                <>
                    <TerminalToolbar
                        presentation={presentation}
                        phase={phase}
                        access={access}
                        onDevices={openDevices}
                        onFiles={openFiles}
                    />
                    <AccessReminder access={access} />
                </>
            ) : null}
            <main
                className={
                    presentation.kind === "standalone"
                        ? "min-h-0 flex-1 px-2 max-sm:px-1 sm:px-3"
                        : "min-h-0 flex-1 p-2 max-sm:p-1"
                }
            >
                <PhaseContent
                    phase={phase}
                    onRetry={retry}
                    reopen={presentation.kind === "embedded" ? presentation.onReconnect : null}
                    surface={{ bindSink, onInput: input, onViewportSize: viewportSize }}
                />
            </main>
            {typing && phase.programStatus.state === "blocked" ? <ProgramWaiting status={phase.programStatus} /> : null}
            {presentation.kind === "embedded" && presentation.inputInSheet ? null : <TerminalInput store={store} />}
            <PanelDialog panel={panel} onClose={closePanel} />
        </div>
    );
}

/**
 * What a person types with: the key bar, the compose box and the confirmation for programs that refuse pasted lines.
 * In a phone's workspace it lives in the input sheet instead, always ready to write.
 */
export function TerminalInput({ store, sheet = false }: { readonly store: TerminalStore; readonly sheet?: boolean }) {
    const phase = useStore(store, (state) => state.phase);
    const composer = useStore(store, (state) => state.composer);
    const { input, toggleComposer, sendComposed, confirmComposed, cancelComposed } = store.getState();
    const typing = phase.kind === "live" && phase.exitCode === null;
    if (!typing && phase.kind !== "reconnecting") {
        return null;
    }
    return (
        <>
            {typing && composer.confirmation.kind === "lines" ? (
                <LinesConfirmation
                    lines={composer.confirmation.lines}
                    onConfirm={confirmComposed}
                    onCancel={cancelComposed}
                />
            ) : null}
            <div className="shrink-0" inert={!typing}>
                {sheet || composer.open ? <ComposeBar onSend={sendComposed} /> : null}
                {sheet ? (
                    <KeyBar onKey={input} />
                ) : (
                    <KeyBar onKey={input} composer={{ open: composer.open, toggle: toggleComposer }} />
                )}
            </div>
        </>
    );
}

function LinesConfirmation({
    lines,
    onConfirm,
    onCancel,
}: {
    readonly lines: readonly string[];
    readonly onConfirm: () => void;
    readonly onCancel: () => void;
}) {
    return (
        <section
            aria-label="Confirm sending lines"
            className={cn(alertSurfaceClassName("warning"), "mx-2 mt-2 space-y-3 px-4 py-3")}
        >
            <p>
                This program does not accept pasted text, so each of these {lines.length} lines runs on its own, as if
                typed and entered one after another.
            </p>
            <div className="flex justify-end gap-2">
                <Button variant="secondary" onClick={onCancel}>
                    Keep editing
                </Button>
                <Button onClick={onConfirm}>Send {lines.length} lines</Button>
            </div>
        </section>
    );
}

function AccessReminder({ access }: { readonly access: DeviceAccessView }) {
    if (access.kind !== "held" || !access.ending) {
        return null;
    }
    return (
        <Alert tone="warning" role="status" className="mx-2 mb-2 sm:mx-3">
            Access on this device ends {formatMoment(access.until)}. To keep using this terminal, ask for a new link.
        </Alert>
    );
}

function PanelDialog({ panel, onClose }: { readonly panel: TerminalPanel; readonly onClose: () => void }) {
    switch (panel.kind) {
        case "none":
            return null;
        case "files":
            return <FileExplorer store={panel.store} onClose={onClose} />;
        case "devices":
            return <DevicesDialog store={panel.store} onClose={onClose} />;
        default:
            return panel satisfies never;
    }
}

function PhaseContent({
    phase,
    surface,
    onRetry,
    reopen,
}: {
    readonly phase: TerminalPhase;
    readonly surface: TerminalSurfaceProps;
    readonly onRetry: () => void;
    readonly reopen: (() => void) | null;
}) {
    if (reopen !== null && (phase.kind === "access-ended" || phase.kind === "no-access")) {
        return <Notice title="The terminal connection ended" action={<Button onClick={reopen}>Reconnect</Button>} />;
    }
    switch (phase.kind) {
        case "opening":
        case "connecting":
            return <Notice title="Connecting to the terminal…" pending />;
        case "host-offline":
            return (
                <Notice title="The terminal is not shared right now">
                    Run <code className="font-mono text-13 text-foreground">npx @portalcrew/clayton@latest share</code>{" "}
                    on the computer again. This page connects as soon as it is back.
                </Notice>
            );
        case "live":
        case "reconnecting":
            return (
                <div className="relative h-full">
                    <TerminalSurface {...surface} />
                    {phase.kind === "reconnecting" ? (
                        <p
                            role="status"
                            className="pointer-events-none absolute top-3 right-3 rounded-full border-[1px] border-white bg-white/90 px-3 py-1.5 text-13 font-medium text-text-2 shadow-floating backdrop-blur-[80px] motion-safe:animate-delayed-reveal"
                        >
                            Reconnecting…
                        </p>
                    ) : phase.exitCode === null ? null : (
                        <div className="absolute inset-x-3 bottom-3 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 rounded-md border-[1px] border-white bg-white/95 px-4 py-3 text-13 text-foreground shadow-floating backdrop-blur-[80px]">
                            <span>The program exited with code {phase.exitCode}.</span>
                            <Button onClick={onRetry}>Reconnect</Button>
                        </div>
                    )}
                </div>
            );
        case "no-access":
            return (
                <Notice title="This browser has no access to this terminal">
                    Open the computer workspace, or ask its owner for a computer invitation.
                </Notice>
            );
        case "link-invalid":
            return (
                <Notice title="This sharing link no longer works">
                    It was already used, has expired, or was revoked. Ask the owner for a computer invitation.
                </Notice>
            );
        case "access-ended":
            return (
                <Notice title="This device's access has ended">
                    The access expired or the owner revoked it. Ask for a computer invitation.
                </Notice>
            );
        case "failed":
            return <Notice title={phase.message} action={<Button onClick={onRetry}>Try again</Button>} />;
        default:
            return phase satisfies never;
    }
}
