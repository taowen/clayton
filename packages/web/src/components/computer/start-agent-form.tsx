import { useId, useState } from "react";
import { Button, buttonClassName } from "../ui/button.tsx";

export function StartAgentForm({
    harnessLabel,
    defaultCwd,
    pending,
    onStart,
    onCancel,
}: {
    readonly harnessLabel: string;
    readonly defaultCwd: string;
    readonly pending: boolean;
    readonly onStart: (options: { readonly cwd: string; readonly prompt: string }) => void;
    readonly onCancel: () => void;
}) {
    const cwdId = useId();
    const promptId = useId();
    const [cwd, setCwd] = useState(defaultCwd);
    const [prompt, setPrompt] = useState("");
    const canSubmit = !pending && cwd.trim().length > 0 && prompt.trim().length > 0;

    const submit = () => {
        const trimmedCwd = cwd.trim();
        const trimmedPrompt = prompt.trim();
        if (pending || trimmedCwd.length === 0 || trimmedPrompt.length === 0) {
            return;
        }
        onStart({ cwd: trimmedCwd, prompt: trimmedPrompt });
    };

    return (
        <form
            className="space-y-3"
            onSubmit={(event) => {
                event.preventDefault();
                submit();
            }}
        >
            <div className="space-y-1">
                <label htmlFor={cwdId} className="block text-12 font-medium text-text-2">
                    Working directory
                </label>
                <input
                    id={cwdId}
                    type="text"
                    value={cwd}
                    disabled={pending}
                    onChange={(event) => setCwd(event.currentTarget.value)}
                    placeholder="C:\path\to\project"
                    className="min-h-10 w-full rounded-[12px] border border-black/[0.1] bg-background px-3 text-13 text-foreground outline-none focus:border-foreground"
                />
            </div>
            <div className="space-y-1">
                <label htmlFor={promptId} className="block text-12 font-medium text-text-2">
                    Initial prompt
                </label>
                <textarea
                    id={promptId}
                    rows={4}
                    value={prompt}
                    disabled={pending}
                    onChange={(event) => setPrompt(event.currentTarget.value)}
                    onKeyDown={(event) => {
                        if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                            event.preventDefault();
                            submit();
                        }
                    }}
                    placeholder={`What should ${harnessLabel} work on?`}
                    className="w-full resize-y rounded-[12px] border border-black/[0.1] bg-background p-3 text-13 text-foreground outline-none focus:border-foreground"
                />
            </div>
            <div className="flex justify-end gap-2">
                <Button variant="secondary" onClick={onCancel} disabled={pending}>
                    Cancel
                </Button>
                <button type="submit" disabled={!canSubmit} className={buttonClassName("primary")}>
                    Start session
                </button>
            </div>
        </form>
    );
}
