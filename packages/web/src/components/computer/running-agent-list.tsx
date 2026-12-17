import { Bot, Square, SquareTerminal } from "lucide-react";
import { iconButtonClassName } from "../ui/button.tsx";

export interface RunningAgentSummary {
    readonly id: string;
    readonly label: string;
}

export function RunningAgentList({
    sessions,
    pending,
    onOpenSession,
    onOpenTerminal,
    onStopSession,
}: {
    readonly sessions: readonly RunningAgentSummary[];
    readonly pending: boolean;
    readonly onOpenSession?: (terminalId: string) => void;
    readonly onOpenTerminal?: (terminalId: string) => void;
    readonly onStopSession?: (terminalId: string) => void;
}) {
    return (
        <ul className="space-y-0.5">
            {sessions.map((terminal) => (
                <li
                    key={terminal.id}
                    className="flex min-w-0 items-center gap-1 rounded-[16px] pr-1 transition-colors duration-150 hover:bg-fill-2"
                >
                    <button
                        type="button"
                        className="flex min-h-10 min-w-0 flex-1 items-center gap-2.5 rounded-[16px] px-3 text-left text-14 font-medium text-foreground outline-none"
                        onClick={() => onOpenSession?.(terminal.id)}
                    >
                        <Bot aria-hidden="true" className="size-4 shrink-0 text-success" />
                        <span className="truncate">{terminal.label}</span>
                    </button>
                    {onOpenTerminal !== undefined && (
                        <button
                            type="button"
                            aria-label={`Open terminal for ${terminal.label}`}
                            title="Open terminal"
                            disabled={pending}
                            onClick={() => onOpenTerminal(terminal.id)}
                            className={iconButtonClassName}
                        >
                            <SquareTerminal aria-hidden="true" className="size-4" />
                        </button>
                    )}
                    {onStopSession !== undefined && (
                        <button
                            type="button"
                            aria-label={`Stop ${terminal.label}`}
                            title="Stop session"
                            disabled={pending}
                            onClick={() => onStopSession(terminal.id)}
                            className={iconButtonClassName}
                        >
                            <Square aria-hidden="true" className="size-4" />
                        </button>
                    )}
                </li>
            ))}
        </ul>
    );
}
