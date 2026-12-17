import { Send } from "lucide-react";
import { useState } from "react";
import { buttonClassName } from "../ui/button.tsx";

export function AgentPromptComposer({
    label,
    placeholder,
    submitLabel,
    pending,
    onSend,
}: {
    readonly label: string;
    readonly placeholder: string;
    readonly submitLabel: string;
    readonly pending: boolean;
    readonly onSend: (prompt: string) => void;
}) {
    const [text, setText] = useState("");
    const canSend = !pending && text.trim().length > 0;

    const submit = () => {
        const trimmed = text.trim();
        if (pending || trimmed.length === 0) {
            return;
        }
        onSend(trimmed);
        setText("");
    };

    return (
        <form
            className="flex shrink-0 items-end gap-2 border-t border-black/[0.06] bg-background px-3 py-2"
            onSubmit={(event) => {
                event.preventDefault();
                submit();
            }}
        >
            <textarea
                aria-label={label}
                rows={1}
                value={text}
                disabled={pending}
                placeholder={placeholder}
                onChange={(event) => setText(event.currentTarget.value)}
                onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault();
                        submit();
                    }
                }}
                className="max-h-32 min-h-10 flex-1 resize-none rounded-[14px] border border-black/[0.1] bg-fill-1 px-3 py-2 text-13 text-foreground outline-none focus:border-foreground"
            />
            <button type="submit" disabled={!canSend} className={buttonClassName("primary")}>
                <Send aria-hidden="true" className="size-4" />
                {submitLabel}
            </button>
        </form>
    );
}
