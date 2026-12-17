import { appendFile, mkdir, symlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { zstdCompressSync } from "node:zlib";
import { FILE_CHUNK_BYTES } from "@clayton/client";
import { type LocalRelay, runClayton, startLocalRelay, temporaryStateDirectory } from "@clayton/test-support";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterAll, beforeAll, expect, test } from "vitest";
import { renderApplication } from "./infra/test-app.tsx";

let relay: LocalRelay;

beforeAll(async () => {
    relay = await startLocalRelay();
});

afterAll(async () => {});

async function openAgent(app: ReturnType<typeof renderApplication>, label: string) {
    const pane = await screen.findByRole("combobox", { name: "Second pane" });
    await app.user.selectOptions(pane, "agents");
    const catalog = within(await screen.findByRole("region", { name: "Agent histories" }));
    await app.user.click(await catalog.findByRole("button", { name: label }, { timeout: 15000 }));
}

test.each([
    { label: "Claude Code", config: ".claude" },
    { label: "OpenClaude", config: ".openclaude" },
])(
    "Given $label session files, When I choose a session, Then I see its saved conversation",
    async ({ label, config }) => {
        await using directory = await temporaryStateDirectory();
        const home = join(directory.path, "home");
        const alias = join(directory.path, "home-alias");
        const root = join(home, config, "projects");
        const project = join(root, "sample-project");
        const state = join(directory.path, "state");
        try {
            await mkdir(project, { recursive: true });
            await symlink(home, alias, "junction");
            await writeFile(
                join(project, "test-session.jsonl"),
                `${[
                    { type: "user", cwd: "C:\\dev\\sample-project", message: { content: "An older question." } },
                    { type: "progress", padding: "a".repeat(160_000) },
                    { type: "progress", padding: "b".repeat(160_000) },
                    { type: "user", message: { content: "Explain this project." } },
                    {
                        type: "attachment",
                        attachment: { type: "queued_command", commandMode: "prompt", prompt: "Queued follow-up." },
                    },
                    {
                        type: "user",
                        message: { content: "<pasted_content>\nPasted project notes.\n</pasted_content>" },
                    },
                    {
                        type: "assistant",
                        message: {
                            content: [
                                { type: "thinking", thinking: "Think through the fixture." },
                                { type: "tool_use", id: "call-1", name: "Read", input: { file_path: "example.txt" } },
                                { type: "text", text: "It is a disk-backed test." },
                            ],
                        },
                    },
                    {
                        type: "user",
                        message: {
                            content: [
                                {
                                    type: "tool_result",
                                    tool_use_id: "call-1",
                                    content: { type: "file_error", content: "File is absent." },
                                },
                            ],
                        },
                    },
                    { type: "summary", summary: "Earlier context." },
                    { type: "api-request-blob", content: "a".repeat(220_000) },
                ]
                    .map((row) => JSON.stringify(row))
                    .join("\n")}\n`,
            );
            await writeFile(
                join(project, "same-project.jsonl"),
                JSON.stringify({
                    type: "user",
                    cwd: "C:\\dev\\sample-project",
                    message: { content: "A second conversation." },
                }).concat("\n"),
            );
            const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
                ...process.env,
                HOME: alias,
                USERPROFILE: alias,
            });
            expect(started.code).toBe(0);
            const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
            await openAgent(app, label);
            const dialog = await screen.findByRole("region", { name: `${label} history` });
            const second = await within(dialog).findByRole("button", { name: /A second conversation/u });
            const first = await within(dialog).findByRole("button", { name: /An older question/u });
            expect(second.closest("fieldset")).toBe(first.closest("fieldset"));
            await app.user.click(first);
            const savedConversation = within(
                await within(dialog).findByRole("list", { name: "Saved conversation" }, { timeout: 15_000 }),
            );
            expect(savedConversation.getByText("Explain this project.")).toBeTruthy();
            expect(await within(dialog).findByText("Queued follow-up.")).toBeTruthy();
            expect(within(dialog).getByText("Pasted project notes.", { exact: true })).toBeTruthy();
            expect(await within(dialog).findByText("It is a disk-backed test.")).toBeTruthy();
            const reasoning = within(dialog).getByRole("button", { name: "Reasoning" });
            expect(reasoning.getAttribute("aria-expanded")).toBe("false");
            await app.user.click(reasoning);
            expect(await within(dialog).findByText("Think through the fixture.")).toBeTruthy();
            expect(within(dialog).getByText("Context summary").closest("details")?.open).toBe(false);
            expect(within(dialog).queryByText("api-request-blob")).toBeNull();
            const read = within(dialog).getByRole("button", { name: /^Read.*example\.txt/u });
            expect(read.getAttribute("aria-expanded")).toBe("false");
            expect(within(dialog).getByText("Failed")).toBeTruthy();
            await app.user.click(read);
            expect(read.getAttribute("aria-expanded")).toBe("true");
            expect(within(dialog).getByText("File is absent.")).toBeTruthy();
            expect(savedConversation.queryByText("An older question.")).toBeNull();
            await app.user.click(within(dialog).getByRole("button", { name: "Load earlier messages" }));
            expect(await savedConversation.findByText("An older question.")).toBeTruthy();
            expect(within(dialog).getAllByText("Explain this project.")).toHaveLength(1);
            await appendFile(
                join(project, "test-session.jsonl"),
                JSON.stringify({ type: "assistant", message: { content: "This arrived after opening the page." } }),
            );
            await appendFile(join(project, "test-session.jsonl"), "\n");
            expect(await within(dialog).findByText("This arrived after opening the page.")).toBeTruthy();
            expect(within(dialog).getAllByText("Explain this project.")).toHaveLength(1);
            expect(savedConversation.getByText("An older question.")).toBeTruthy();
            await writeFile(
                join(project, "test-session.jsonl"),
                JSON.stringify({ type: "assistant", message: { content: "The file was rewritten." } }).concat("\n"),
            );
            expect(await within(dialog).findByText("The file was rewritten.")).toBeTruthy();
            const rewrittenConversation = within(within(dialog).getByRole("list", { name: "Saved conversation" }));
            expect(rewrittenConversation.queryByText("An older question.")).toBeNull();
        } finally {
            cleanup();
            window.localStorage.clear();
            await runClayton(["stop"], state);
        }
    },
    30_000,
);

test("Given active and archived Codex rollouts, When I open Codex history, Then only active sessions are available", async () => {
    await using directory = await temporaryStateDirectory();
    const root = join(directory.path, ".codex");
    const project = join(root, "sessions", "2026", "11", "18");
    const archived = join(root, "archived_sessions");
    const state = join(directory.path, "state");
    const item = (payload: object) => ({ type: "response_item", payload });
    try {
        await mkdir(project, { recursive: true });
        await mkdir(archived, { recursive: true });
        await writeFile(join(root, "auth.jsonl"), "not a session");
        await Promise.all(
            Array.from({ length: 18 }, (_, index) =>
                writeFile(
                    join(project, `rollout-background-${index}.jsonl`),
                    JSON.stringify(item({ type: "metadata", padding: "x".repeat(194_000) })).concat("\n"),
                ),
            ),
        );
        const rows = [
            { type: "session_meta", payload: { id: "fixture", cwd: "/dev/codex-project" } },
            { type: "event_msg", payload: { type: "user_message", message: "Explain the rollout." } },
            item({ type: "message", role: "user", content: [{ type: "input_text", text: "Explain the rollout." }] }),
            item({
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "This is the earlier Codex reply." }],
            }),
            { type: "compacted", payload: { message: "", replacement_history: ["x".repeat(2_300_000)] } },
            item({ type: "reasoning", summary: [{ type: "summary_text", text: "Inspect the fixture." }] }),
            item({ type: "function_call", name: "read_file", call_id: "call-1", arguments: '{"path":"sample.txt"}' }),
            item({
                type: "function_call_output",
                call_id: "call-1",
                output: `Example output\n${"x".repeat(4200)}\nEnd of saved output.`,
            }),
            {
                type: "event_msg",
                payload: {
                    type: "item_completed",
                    item: {
                        type: "AgentMessage",
                        content: [{ type: "Text", text: "Reply from a completed Codex turn." }],
                    },
                },
            },
            item({
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: "This is a Codex response." }],
            }),
        ];
        await writeFile(
            join(project, "rollout-active.jsonl"),
            rows
                .map((row) => JSON.stringify(row))
                .join("\n")
                .concat("\n"),
        );
        const archiveFixture = JSON.stringify({
            type: "event_msg",
            payload: { type: "user_message", message: "Archived Codex fixture" },
        }).concat("\n");
        await writeFile(join(archived, "rollout-archived.jsonl"), archiveFixture);
        await writeFile(join(project, "rollout-compressed.jsonl.zst"), zstdCompressSync(archiveFixture));
        await writeFile(
            join(project, "rollout-markdown.jsonl"),
            JSON.stringify({
                type: "event_msg",
                payload: { type: "user_message", message: "Saved Codex Markdown" },
            }).concat("\n") +
                JSON.stringify(
                    item({
                        type: "message",
                        role: "assistant",
                        content: [
                            {
                                type: "output_text",
                                text: [
                                    "A saved response.",
                                    "## Build steps",
                                    "- Run the test",
                                    "[Release notes](https://example.com/release)",
                                    "| Status |\n| --- |\n| Passed |",
                                    "`pnpm test`",
                                    "```ts\nconst answer = 42;\n```",
                                    "```diff\n--- a/example.txt\n+++ b/example.txt\n@@ -1 +1 @@\n-before\n+after\n```",
                                    "![Remote pixel](https://example.com/pixel.png)",
                                    '<picture><source srcset="https://example.com/variant.png"><img src="https://example.com/pixel.png" alt="Picture variant"></picture>',
                                    "[Unsafe link](javascript:alert%281%29)",
                                ].join("\n\n"),
                            },
                        ],
                    }),
                ).concat("\n"),
        );
        const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: directory.path,
            USERPROFILE: directory.path,
        });
        expect(started.code).toBe(0);
        const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        await openAgent(app, "Codex");
        const dialog = within(await screen.findByRole("region", { name: "Codex history" }));
        expect(await dialog.findByText("Reading session titles...")).toBeTruthy();
        expect(dialog.getAllByRole("button", { name: /Untitled session/u }).length).toBeGreaterThan(0);
        const group = await dialog.findByRole("group", { name: "codex-project" });
        await app.user.click(within(group).getByRole("button", { name: /Explain the rollout/u }));
        const messages = within(await dialog.findByRole("list", { name: "Saved conversation" }, { timeout: 15_000 }));
        expect(messages.getByText("This is a Codex response.")).toBeTruthy();
        expect(messages.getByText("Reply from a completed Codex turn.")).toBeTruthy();
        expect(messages.queryByText("This is the earlier Codex reply.")).toBeNull();
        await app.user.click(dialog.getByRole("button", { name: "Load earlier messages" }));
        expect(await messages.findByText("This is the earlier Codex reply.", {}, { timeout: 5_000 })).toBeTruthy();
        expect(messages.getAllByText("Explain the rollout.")).toHaveLength(1);
        expect(dialog.queryByRole("button", { name: "Load earlier messages" })).toBeNull();
        expect(dialog.queryByRole("button", { name: "Reasoning" })).toBeNull();
        const activity = dialog.getByText("Used 1 tool");
        expect(activity.closest("button")?.getAttribute("aria-expanded")).toBe("false");
        await app.user.click(activity);
        const reasoning = await dialog.findByRole("button", { name: "Reasoning" });
        expect(reasoning.getAttribute("aria-expanded")).toBe("false");
        await app.user.click(reasoning);
        expect(dialog.getByText("Inspect the fixture.")).toBeTruthy();
        await app.user.click(dialog.getByRole("button", { name: /read_file.*sample\.txt/iu }));
        const fullOutput = dialog.getByRole("button", { name: "Show full output" });
        expect(dialog.queryByText(/End of saved output/u)).toBeNull();
        await app.user.click(fullOutput);
        expect(dialog.getByText(/End of saved output/u)).toBeTruthy();
        await app.user.click(dialog.getByRole("button", { name: "Back to sessions" }));
        expect(dialog.queryByRole("button", { name: /auth/u })).toBeNull();
        const markdown = await dialog.findByRole("button", { name: /Saved Codex Markdown/u });
        await waitFor(() => expect(dialog.queryByText("Reading session titles...")).toBeNull());
        expect(dialog.queryAllByRole("button", { name: /Archived Codex fixture/u })).toHaveLength(0);
        await app.user.click(markdown);
        expect(await dialog.findByRole("heading", { name: "Build steps" })).toBeTruthy();
        expect(dialog.getByText("Run the test").closest("li")).toBeTruthy();
        expect(dialog.getByRole("link", { name: "Release notes" }).getAttribute("href")).toBe(
            "https://example.com/release",
        );
        expect(dialog.getByRole("table")).toBeTruthy();
        expect(dialog.getByText("pnpm test").tagName).toBe("CODE");
        const code = dialog.getByRole("group", { name: "TypeScript code" });
        expect((await within(code).findByText("const")).style.color).not.toBe("");
        const wrap = within(code).getByRole("button", { name: "Wrap lines" });
        await app.user.click(wrap);
        expect(within(code).getByRole("button", { name: "Disable line wrap", pressed: true })).toBeTruthy();
        await app.user.click(within(code).getByRole("button", { name: "Copy code" }));
        expect(await navigator.clipboard.readText()).toBe("const answer = 42;\n");
        const diff = within(dialog.getByRole("region", { name: "Diff" }));
        expect(diff.getByText("-before").classList.contains("text-chat-diff-removed")).toBe(true);
        expect(diff.getByText("+after").classList.contains("text-chat-diff-added")).toBe(true);
        expect(diff.getByText("+++ b/example.txt").classList.contains("text-chat-diff-added")).toBe(false);
        expect(dialog.queryByRole("img", { name: "Remote pixel" })).toBeNull();
        expect(dialog.getByText("Picture variant")).toBeTruthy();
        expect(dialog.getByRole("list", { name: "Saved conversation" }).querySelector("source")).toBeNull();
        expect(dialog.queryByRole("link", { name: "Unsafe link" })).toBeNull();
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], state);
    }
}, 30_000);

test("Given a saved CodeBuddy transcript, When I open its project and session, Then I can read the saved messages", async () => {
    await using directory = await temporaryStateDirectory();
    const project = join(directory.path, ".codebuddy", "projects", "encoded-project");
    const state = join(directory.path, "state");
    const workspace = join(directory.path, "real-workspace");
    try {
        await mkdir(project, { recursive: true });
        await mkdir(workspace);
        await writeFile(join(workspace, "README.md"), "# Fixture");
        await writeFile(
            join(workspace, "sample.png"),
            Buffer.from(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP0QAAAAASUVORK5CYII=",
                "base64",
            ),
        );
        const rows = [
            { type: "ai-title", aiTitle: "Review CodeBuddy", cwd: workspace },
            {
                type: "message",
                role: "user",
                content: [{ type: "input_text", text: "How is this project organized?" }],
            },
            {
                type: "message",
                role: "assistant",
                content: [
                    {
                        type: "output_text",
                        text: "The source lives in **src**. [Read the guide](README.md#L4)\n\n![Sample screenshot](sample.png)",
                    },
                ],
            },
            {
                type: "function_call",
                name: "apply_patch",
                callId: "fixture-edit",
                arguments: "*** Begin Patch\n*** Add File: new.txt\n+Created by CodeBuddy\n*** End Patch",
            },
            { type: "function_call_result", callId: "fixture-edit", output: "Applied" },
            {
                type: "function_call",
                name: "apply_patch",
                callId: "failed-edit",
                arguments: "*** Begin Patch\n*** Add File: rejected.txt\n+Rejected edit\n*** End Patch",
            },
            { type: "function_call_result", callId: "failed-edit", output: "Patch failed", status: "failed" },
            { type: "message", role: "user", content: "Thanks. What is next?" },
            { type: "message", role: "assistant", content: "Run the checks." },
        ];
        await writeFile(
            join(project, "session.jsonl"),
            rows
                .map((row) => JSON.stringify(row))
                .join("\n")
                .concat("\n"),
        );
        const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: directory.path,
            USERPROFILE: directory.path,
        });
        expect(started.code).toBe(0);
        const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        await openAgent(app, "CodeBuddy");
        const dialog = within(await screen.findByRole("region", { name: "CodeBuddy history" }));
        const group = await dialog.findByRole("group", { name: "real-workspace" });
        await app.user.click(within(group).getByRole("button", { name: /Review CodeBuddy/u }));
        expect(await dialog.findByText("How is this project organized?", {}, { timeout: 15_000 })).toBeTruthy();
        expect((await dialog.findByText("src")).tagName).toBe("STRONG");
        const turns = dialog.getAllByRole("region", { name: "Conversation turn" });
        expect(turns).toHaveLength(2);
        const firstTurn = within(turns[0] ?? dialog.getByText("How is this project organized?"));
        expect(firstTurn.getByText("1 changed file")).toBeTruthy();
        expect(firstTurn.queryByRole("button", { name: /^rejected\.txt/u })).toBeNull();
        const file = firstTurn.getByRole("button", { name: "new.txt +1 -0" });
        expect(file.getAttribute("aria-expanded")).toBe("false");
        await app.user.click(file);
        expect(file.getAttribute("aria-expanded")).toBe("true");
        expect(firstTurn.getByText("Created by CodeBuddy", { exact: true })).toBeTruthy();
        await app.user.click(firstTurn.getByRole("button", { name: "Copy diff" }));
        expect(await navigator.clipboard.readText()).toContain("+Created by CodeBuddy");
        await app.user.click(firstTurn.getByRole("button", { name: "Preview Sample screenshot" }));
        expect(await firstTurn.findByRole("img", { name: "Sample screenshot" })).toBeTruthy();
        await app.user.click(firstTurn.getByRole("button", { name: "Read the guide" }));
        const files = within(await screen.findByRole("region", { name: "Files" }));
        expect(await files.findByText("README.md")).toBeTruthy();
        expect(files.getByText("README.md").closest("li")?.getAttribute("aria-current")).toBe("true");
        const activity = firstTurn.getByText("Edited 2 files");
        expect(activity.closest("button")?.getAttribute("aria-expanded")).toBe("false");
        expect(within(activity.closest("button") ?? activity).getByLabelText(/failed/iu)).toBeTruthy();
        await app.user.click(activity);
        const details = within(firstTurn.getByRole("region", { name: "Tool activity" }));
        const inlineEdit = details.getByRole("button", { name: "Added new.txt +1" });
        expect(inlineEdit.getAttribute("aria-expanded")).toBe("false");
        await app.user.click(file);
        await app.user.click(inlineEdit);
        expect(inlineEdit.getAttribute("aria-expanded")).toBe("true");
        expect(details.getByText("Created by CodeBuddy", { exact: true })).toBeTruthy();
        expect(details.queryByText("Raw tool data")).toBeNull();
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], state);
    }
}, 30_000);

test("Given Grok Build chat histories, When I open a project session, Then I see actual prompts and new replies", async () => {
    await using directory = await temporaryStateDirectory();
    const project = join(directory.path, ".grok", "sessions", encodeURIComponent("C:\\dev\\sample-grok"), "session-1");
    const state = join(directory.path, "state");
    const transcript = join(project, "chat_history.jsonl");
    const rows = [
        { type: "user", content: "<user_info>bootstrap information</user_info><rules>internal</rules>" },
        { type: "user", synthetic_reason: "context", content: "Injected setup prompt" },
        { type: "user", content: "<user_query>Explain Grok history.</user_query>" },
        { type: "reasoning", summary: [{ text: "Check the source file." }] },
        { type: "assistant", content: "Grok saved **this answer**." },
    ];
    try {
        await mkdir(project, { recursive: true });
        await writeFile(
            transcript,
            rows
                .map((row) => JSON.stringify(row))
                .join("\n")
                .concat("\n"),
        );
        await writeFile(
            join(project, "chat_history.jsonl.backup.jsonl"),
            '{"type":"user","content":"A non-chat file"}\n',
        );
        const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: directory.path,
            USERPROFILE: directory.path,
        });
        expect(started.code).toBe(0);
        const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        await openAgent(app, "Grok Build");
        const history = within(await screen.findByRole("region", { name: "Grok Build history" }));
        const group = await history.findByRole("group", { name: "sample-grok" });
        const session = await within(group).findByRole("button", { name: /Explain Grok history/u });
        expect(within(group).getAllByRole("button")).toHaveLength(1);
        await app.user.click(session);
        const conversation = within(await history.findByRole("region", { name: "Conversation history" }));
        expect(await conversation.findByText("Explain Grok history.")).toBeTruthy();
        expect((await conversation.findByText("this answer")).tagName).toBe("STRONG");
        expect(conversation.queryByText(/bootstrap information|Injected setup prompt|A non-chat file/u)).toBeNull();
        expect(history.getByRole("button", { name: "Reasoning" }).getAttribute("aria-expanded")).toBe("false");
        await history.findByText("Live");
        await appendFile(transcript, '{"type":"assistant","content":"Grok appended another reply."}\n');
        expect(await history.findByText("Grok appended another reply.")).toBeTruthy();
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], state);
    }
}, 30_000);

test("Given Oh My Pi sessions in its default and profile folders, When I open history, Then both conversations are available", async () => {
    await using directory = await temporaryStateDirectory();
    const state = join(directory.path, "state");
    const roots = [
        join(directory.path, ".omp", "agent", "sessions", "project-one"),
        join(directory.path, ".omp", "profiles", "work", "agent", "sessions", "project-two"),
    ];
    try {
        for (const [index, root] of roots.entries()) {
            await mkdir(root, { recursive: true });
            const rows = [
                { type: "session", version: 3, cwd: `/dev/project-${index + 1}` },
                { type: "title", v: 1, title: `Saved workspace ${index}`, source: "user" },
                { type: "message", id: "user", parentId: null, message: { role: "user", content: "What was saved?" } },
                {
                    type: "message",
                    id: "answer",
                    parentId: "user",
                    message: { role: "assistant", content: `OMP reply **${index}**.` },
                },
            ];
            await writeFile(
                join(root, "session.jsonl"),
                rows
                    .map((row) => JSON.stringify(row))
                    .join("\n")
                    .concat("\n"),
            );
        }
        const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: directory.path,
            USERPROFILE: directory.path,
        });
        expect(started.code).toBe(0);
        const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        await openAgent(app, "Oh My Pi");
        const history = within(await screen.findByRole("region", { name: "Oh My Pi history" }));
        const defaultProject = await history.findByRole("group", { name: "project-1" });
        expect(await within(defaultProject).findByRole("button", { name: /Saved workspace 0/u })).toBeTruthy();
        const profileProject = await history.findByRole("group", { name: "project-2" });
        await app.user.click(await within(profileProject).findByRole("button", { name: /Saved workspace 1/u }));
        const conversation = within(await history.findByRole("region", { name: "Conversation history" }));
        expect(await conversation.findByText("What was saved?")).toBeTruthy();
        expect((await conversation.findByText("1")).tagName).toBe("STRONG");
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], state);
    }
}, 30_000);

test("Given Orca AI Vault JSONL formats, When I switch Agent panes, Then each shows its saved conversation", async () => {
    await using directory = await temporaryStateDirectory();
    const state = join(directory.path, "state");
    function graph(role: string, text: string) {
        return { type: "message", message: { role, content: [{ type: "text", text }] } };
    }
    const shared = [graph("user", "What did we save?"), graph("assistant", "A **saved reply**.")];
    const fixtures = [
        { id: "pi", label: "Pi", path: ".pi/agent/sessions/project/test.jsonl", rows: shared },
        { id: "prime-agent", label: "Prime Agent", path: ".prime/agent/sessions/project/test.jsonl", rows: shared },
        { id: "openclaw", label: "OpenClaw", path: ".openclaw/agents/main/sessions/archive/test.jsonl", rows: shared },
        {
            id: "qoder",
            label: "Qoder",
            path: ".qoder/projects/sample/test.jsonl",
            rows: shared.map((row) => ({ ...row, type: row.message.role })),
        },
        { id: "droid", label: "Droid", path: ".factory/sessions/project/test.jsonl", rows: shared },
        {
            id: "cursor",
            label: "Cursor",
            path: ".cursor/projects/project/agent-transcripts/test/test.jsonl",
            rows: shared.map((row) => ({ ...row, role: row.message.role })),
        },
        {
            id: "copilot",
            label: "GitHub Copilot",
            path: ".copilot/session-state/project/events.jsonl",
            rows: [
                {
                    type: "session.info",
                    data: { message: "Folder /workspace/trusted-project has been added to trusted folders." },
                },
                { type: "user.message", data: { transformedContent: "What did we save?" } },
                ...Array.from({ length: 4 }, () => ({
                    type: "session.heartbeat",
                    data: { padding: "x".repeat(FILE_CHUNK_BYTES / 2) },
                })),
                { type: "assistant.message", data: { content: "A **saved reply**." } },
            ],
        },
    ];
    try {
        for (const fixture of fixtures) {
            const file = join(directory.path, fixture.path);
            await mkdir(join(file, ".."), { recursive: true });
            await writeFile(
                file,
                fixture.rows
                    .map((row) => JSON.stringify(row))
                    .join("\n")
                    .concat("\n"),
            );
        }
        const openClawToolHistory = join(directory.path, ".openclaw/agents/main/tools/sessions");
        await mkdir(openClawToolHistory, { recursive: true });
        await writeFile(
            join(openClawToolHistory, "not-a-session.jsonl"),
            `${JSON.stringify(graph("user", "Tool-only transcript"))}\n`,
        );
        const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: directory.path,
            USERPROFILE: directory.path,
        });
        expect(started.code).toBe(0);
        const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        for (const fixture of fixtures) {
            await openAgent(app, fixture.label);
            const history = within(await screen.findByRole("region", { name: `${fixture.label} history` }));
            const sessions =
                fixture.id === "copilot"
                    ? within(await history.findByRole("group", { name: "trusted-project" }))
                    : history;
            const savedSession = await sessions.findByRole("button", { name: /What did we save/u });
            if (fixture.id === "openclaw") {
                expect(history.getAllByRole("button")).toEqual([savedSession]);
            }
            await app.user.click(savedSession);
            const conversation = within(
                await history.findByRole("region", { name: "Conversation history" }, { timeout: 15_000 }),
            );
            expect((await conversation.findByText("saved reply")).tagName).toBe("STRONG");
            if (fixture.id === "copilot") {
                expect(conversation.queryByText("What did we save?")).toBeNull();
                await app.user.click(history.getByRole("button", { name: "Load earlier messages" }));
                expect(await conversation.findByText("What did we save?")).toBeTruthy();
                await appendFile(
                    join(directory.path, fixture.path),
                    `${JSON.stringify({ type: "assistant.message", data: { content: "Copilot live reply" } })}\n`,
                );
                expect(await conversation.findByText("Copilot live reply", {}, { timeout: 15_000 })).toBeTruthy();
            }
        }
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], state);
    }
}, 30_000);

test("Given an OpenCode WAL transcript, When I load older messages, Then the rowid cursor includes earlier replies once", async () => {
    await using directory = await temporaryStateDirectory();
    const root = join(directory.path, ".local", "share", "opencode");
    const state = join(directory.path, "state");
    try {
        await mkdir(root, { recursive: true });
        using db = new DatabaseSync(join(root, "opencode.db"));
        db.exec(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE session(id,title,directory,time_updated); CREATE TABLE message(id,session_id,data); CREATE TABLE part(id,message_id,session_id,data);",
        );
        db.prepare("INSERT INTO session VALUES (?,?,?,?)").run(
            "fixture",
            "Saved OpenCode chat",
            "/dev/opencode-fixture",
            42,
        );
        const addMessage = db.prepare("INSERT INTO message VALUES (?,?,?)");
        const addPart = db.prepare("INSERT INTO part VALUES (?,?,?,?)");
        for (let index = 0; index < 22; index++) {
            const id = `message-${index}`;
            addMessage.run(id, "fixture", JSON.stringify({ role: index % 2 ? "assistant" : "user" }));
            addPart.run(id, id, "fixture", JSON.stringify({ type: "text", text: `Saved message ${index}` }));
        }
        addPart.run("oversized", "message-20", "fixture", JSON.stringify({ type: "text", text: "x".repeat(120_000) }));
        const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: directory.path,
            USERPROFILE: directory.path,
        });
        expect(started.code).toBe(0);
        const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        await openAgent(app, "OpenCode");
        const history = within(await screen.findByRole("region", { name: "OpenCode history" }));
        await app.user.click(await history.findByRole("button", { name: /Saved OpenCode chat/u }));
        const newest = await history.findByText("Saved message 21", {}, { timeout: 8000 });
        expect(newest).toBeTruthy();
        expect(history.getByText("This part of the chat was too large to show.")).toBeTruthy();
        expect(history.queryByText("Saved message 0")).toBeNull();
        await app.user.click(history.getByRole("button", { name: "Load earlier messages" }));
        expect(await history.findByText("Saved message 0", {}, { timeout: 15_000 })).toBeTruthy();
        expect(history.getAllByText("Saved message 21")).toHaveLength(1);
        expect(history.queryByRole("button", { name: "Load earlier messages" })).toBeNull();
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], state);
    }
}, 30_000);

test("Given an OpenCode 2 WAL transcript, When I load older messages, Then the sequence cursor retains the answer and reasoning", async () => {
    await using directory = await temporaryStateDirectory();
    const root = join(directory.path, ".local", "share", "opencode");
    const state = join(directory.path, "state");
    try {
        await mkdir(root, { recursive: true });
        using db = new DatabaseSync(join(root, "opencode.db"));
        db.exec(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE session_v2(id,title,directory,time_created,time_updated); CREATE TABLE session_message(id,session_id,type,seq,time_created,time_updated,data);",
        );
        db.prepare("INSERT INTO session_v2 VALUES (?,?,?,?,?)").run("v2", "Saved OpenCode 2 chat", "/dev/v2", 42, 43);
        const add = db.prepare("INSERT INTO session_message VALUES (?,?,?,?,?,?,?)");
        for (let index = 1; index <= 22; index++) {
            const role = index % 2 === 0 ? "assistant" : "user";
            add.run(
                `row-${index}`,
                "v2",
                role,
                index,
                index,
                index,
                JSON.stringify({
                    content: [
                        ...(index === 22 ? [{ type: "reasoning", text: "Saved reasoning from OpenCode 2." }] : []),
                        { type: "text", text: `OpenCode 2 message ${index}` },
                    ],
                }),
            );
        }
        const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: directory.path,
            USERPROFILE: directory.path,
        });
        expect(started.code).toBe(0);
        const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        const picker = await screen.findByRole("combobox", { name: "Second pane" });
        await app.user.selectOptions(picker, "agents");
        const catalog = within(await screen.findByRole("region", { name: "Agent histories" }));
        await catalog.findByRole("button", { name: "Scan again" }, { timeout: 15000 });
        expect(catalog.queryByRole("button", { name: "OpenCode" })).toBeNull();
        await app.user.click(catalog.getByRole("button", { name: "OpenCode 2" }));
        const history = within(await screen.findByRole("region", { name: "OpenCode 2 history" }));
        await app.user.click(await history.findByRole("button", { name: /Saved OpenCode 2 chat/u }));
        expect(await history.findByText("OpenCode 2 message 22", {}, { timeout: 8000 })).toBeTruthy();
        const reasoning = history.getByRole("button", { name: "Reasoning" });
        await app.user.click(reasoning);
        expect(history.getByText("Saved reasoning from OpenCode 2.")).toBeTruthy();
        expect(history.queryByText("OpenCode 2 message 1")).toBeNull();
        await app.user.click(history.getByRole("button", { name: "Load earlier messages" }));
        expect(await history.findByText("OpenCode 2 message 1", {}, { timeout: 15_000 })).toBeTruthy();
        expect(history.getAllByText("OpenCode 2 message 22")).toHaveLength(1);
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], state);
    }
}, 30_000);

test("Given Gemini has JSON and JSONL sessions, When I browse them, Then the saved conversations open from both formats", async () => {
    await using directory = await temporaryStateDirectory();
    const root = join(directory.path, ".gemini", "tmp", "sample", "chats");
    const state = join(directory.path, "state");
    try {
        await mkdir(root, { recursive: true });
        await writeFile(
            join(root, "session-legacy.json"),
            JSON.stringify({
                sessionId: "legacy",
                messages: [
                    { type: "user", content: "Gemini JSON prompt" },
                    { type: "gemini", content: "Gemini JSON reply" },
                ],
            }),
        );
        await writeFile(
            join(root, "session-stream.jsonl"),
            `${[
                { sessionId: "stream" },
                { type: "user", content: "Gemini JSONL prompt" },
                { type: "gemini", content: "Gemini JSONL reply" },
            ]
                .map((row) => JSON.stringify(row))
                .join("\n")}\n`,
        );
        const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: directory.path,
            USERPROFILE: directory.path,
        });
        expect(started.code).toBe(0);
        const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        await openAgent(app, "Gemini");
        const history = within(await screen.findByRole("region", { name: "Gemini history" }));
        await app.user.click(await history.findByRole("button", { name: /session-legacy/u }));
        expect(await history.findByText("Gemini JSON reply", {}, { timeout: 15_000 })).toBeTruthy();
        await app.user.click(history.getByRole("button", { name: "Back to sessions" }));
        await app.user.click(await history.findByRole("button", { name: /session-stream/u }));
        expect(await history.findByText("Gemini JSONL reply", {}, { timeout: 15_000 })).toBeTruthy();
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], state);
    }
}, 30_000);

test("Given a Jcode session, When I open it, Then I see its title and saved chat without injected context", async () => {
    await using directory = await temporaryStateDirectory();
    const root = join(directory.path, ".jcode", "sessions");
    const state = join(directory.path, "state");
    try {
        await mkdir(root, { recursive: true });
        await writeFile(
            join(root, "session_example.json"),
            JSON.stringify({
                id: "session_example",
                custom_title: "Saved Jcode work",
                working_dir: join(directory.path, "workspace"),
                messages: [
                    { role: "user", display_role: "system", content: "Injected context" },
                    { role: "user", content: "What changed?" },
                    { role: "assistant", content: "The **tests** passed." },
                ],
            }),
        );
        const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: directory.path,
            USERPROFILE: directory.path,
        });
        expect(started.code).toBe(0);
        const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        await openAgent(app, "Jcode");
        const history = within(await screen.findByRole("region", { name: "Jcode history" }));
        await app.user.click(await history.findByRole("button", { name: /session_example/u }));
        expect(await history.findByText("Saved Jcode work")).toBeTruthy();
        const conversation = within(await history.findByRole("region", { name: "Conversation history" }));
        expect((await conversation.findByText("tests")).tagName).toBe("STRONG");
        expect(conversation.queryByText("Injected context")).toBeNull();
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], state);
    }
}, 30_000);

test("Given Orca document histories and their companion files, When I open each agent, Then Clayton renders the saved replies", async () => {
    await using directory = await temporaryStateDirectory();
    const state = join(directory.path, "state");
    const metadata = ".kiro/sessions/cli/11223344-1122-3344-5566-112233445566.json";
    const child = ".kiro/sessions/cli/11223344-1122-3344-5566-112233445577.json";
    const fixtures = [
        {
            id: "rovo",
            label: "Rovo Dev",
            title: "metadata.json",
            files: [
                [".rovodev/sessions/session/metadata.json", { title: "Rovo session" }],
                [
                    ".rovodev/sessions/session/session_context.json",
                    { messages: [{ role: "assistant", content: "Rovo saved reply" }] },
                ],
            ],
        },
        {
            id: "cline",
            label: "Cline",
            title: "sample.json",
            files: [
                [".cline/data/sessions/sample/sample.json", { session_id: "sample" }],
                [
                    ".cline/data/sessions/sample/sample.messages.json",
                    { messages: [{ role: "assistant", content: "Cline saved reply" }] },
                ],
            ],
        },
        {
            id: "muse",
            label: "Muse",
            title: "session.jsonl",
            files: [
                [
                    ".local/share/muse/sessions/2026/05/01/sample/session.jsonl",
                    {
                        record_type: "event",
                        payload_type: "runtime.session",
                        recorded_at: 1780000002000000,
                        payload: {
                            kind: "run",
                            run_id: "sample",
                            event: { kind: "assistant_message_committed", text: "Muse saved reply" },
                        },
                    },
                ],
            ],
        },
        {
            id: "kiro",
            label: "Kiro",
            title: "Kiro session",
            files: [
                [metadata, { title: "Kiro session", cwd: "/dev/kiro-project" }],
                [
                    metadata.concat("l"),
                    {
                        kind: "AssistantMessage",
                        data: { content: [{ kind: "text", data: "Kiro saved reply" }] },
                    },
                ],
                [child, { title: "Hidden child", parent_session_id: "parent" }],
                [".kiro/sessions/cli/11223344-1122-3344-5566-112233445588.json", { title: "Metadata only" }],
            ],
        },
    ] as const;
    try {
        for (const fixture of fixtures) {
            for (const [relative, content] of fixture.files) {
                const path = join(directory.path, relative);
                await mkdir(join(path, ".."), { recursive: true });
                await writeFile(path, JSON.stringify(content).concat("\n"));
            }
        }
        const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: directory.path,
            USERPROFILE: directory.path,
        });
        expect(started.code).toBe(0);
        const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        for (const fixture of fixtures) {
            await openAgent(app, fixture.label);
            const history = within(await screen.findByRole("region", { name: fixture.label.concat(" history") }));
            await history.findByRole("button", { name: new RegExp(fixture.title, "u") }, { timeout: 15_000 });
            if (fixture.id === "kiro") {
                expect(history.queryByRole("button", { name: /Hidden child/u })).toBeNull();
                await app.user.click(history.getByRole("button", { name: /Metadata only/u }));
                expect(await history.findByText("No messages saved in this session yet.")).toBeTruthy();
                await app.user.click(history.getByRole("button", { name: "Back to sessions" }));
            }
            await app.user.click(history.getByRole("button", { name: new RegExp(fixture.title, "u") }));
            const reply = (fixture.id === "rovo" ? "Rovo" : fixture.label).concat(" saved reply");
            expect(await history.findByText(reply, {}, { timeout: 15_000 })).toBeTruthy();
        }
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], state);
    }
}, 30_000);

test("Given Kimi session state, When I open a saved session, Then Orca reads its indexed workspace and only its own wire", async () => {
    await using directory = await temporaryStateDirectory();
    const state = join(directory.path, "state");
    const root = join(directory.path, ".kimi-code");
    const good = join(root, "sessions", "workspace", "session_good");
    const outside = join(root, "sessions", "workspace", "session_outside");
    const rejected = join(root, "sessions", "workspace", "session_rejected");
    const linked = join(root, "sessions", "workspace", "session_linked");
    try {
        await mkdir(join(good, "agents", "custom"), { recursive: true });
        await mkdir(join(rejected, "agents"), { recursive: true });
        await mkdir(outside, { recursive: true });
        await writeFile(
            join(good, "state.json"),
            JSON.stringify({ title: "Kimi history", agents: { custom: { type: "main" } } }),
        );
        await writeFile(
            join(rejected, "state.json"),
            JSON.stringify({
                title: "Mismatched wire",
                agents: { "../../session_outside": { type: "main" } },
            }),
        );
        await writeFile(
            join(root, "session_index.jsonl"),
            JSON.stringify({ sessionId: "session_good", workDir: "/dev/kimi-workspace" }).concat("\n"),
        );
        function delta(text: string) {
            return JSON.stringify({
                type: "context.append_loop_event",
                event: { type: "content.part", part: { type: "text", text } },
            }).concat("\n");
        }
        await writeFile(join(good, "agents", "custom", "wire.jsonl"), delta("Saved ") + delta("Kimi reply."));
        await writeFile(join(outside, "wire.jsonl"), delta("Reply from another session."));
        if (process.platform !== "win32") {
            await mkdir(join(linked, "agents", "main"), { recursive: true });
            await writeFile(join(linked, "state.json"), JSON.stringify({ title: "Linked wire" }));
            await symlink(join(outside, "wire.jsonl"), join(linked, "agents", "main", "wire.jsonl"));
        }
        const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: directory.path,
            USERPROFILE: directory.path,
        });
        expect(started.code).toBe(0);
        const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        await openAgent(app, "Kimi");
        const history = within(await screen.findByRole("region", { name: "Kimi history" }));
        const goodSession = await history.findByRole("button", { name: /Kimi history/u }, { timeout: 15_000 });
        await app.user.click(goodSession);
        expect(await history.findByText("Saved Kimi reply.", {}, { timeout: 15_000 })).toBeTruthy();
        expect(history.getByText("kimi-workspace")).toBeTruthy();
        await app.user.click(history.getByRole("button", { name: "Back to sessions" }));
        await app.user.click(await history.findByRole("button", { name: /Mismatched wire/u }));
        expect(await history.findByText("No messages saved in this session yet.")).toBeTruthy();
        expect(history.queryByText("Reply from another session.")).toBeNull();
        if (process.platform !== "win32") {
            await app.user.click(history.getByRole("button", { name: "Back to sessions" }));
            await app.user.click(await history.findByRole("button", { name: /Linked wire/u }));
            expect(await history.findByText("No messages saved in this session yet.")).toBeTruthy();
            expect(history.queryByText("Reply from another session.")).toBeNull();
        }
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], state);
    }
}, 30_000);

test("Given Devin exports and a read-only index, When I browse history, Then I see unique visible sessions with their saved project", async () => {
    await using directory = await temporaryStateDirectory();
    const home = directory.path;
    const state = join(home, "state");
    const root =
        process.platform === "win32"
            ? join(home, "AppData", "Roaming", "devin", "cli")
            : join(home, ".local", "share", "devin", "cli");
    try {
        const legacy = join(root, "transcripts");
        const current = join(root, "agent_logs");
        await mkdir(legacy, { recursive: true });
        await mkdir(current, { recursive: true });
        await writeFile(
            join(legacy, "old-export.json"),
            JSON.stringify({
                session_id: "shared",
                steps: [{ source: "agent", message: "Older copy." }],
            }),
        );
        await writeFile(
            join(legacy, "legacy-only.json"),
            JSON.stringify({
                session_id: "legacy-only",
                steps: [{ source: "user", message: "Legacy question" }],
            }),
        );
        await writeFile(
            join(current, "new-export.json"),
            JSON.stringify({
                session_id: "shared",
                steps: [
                    { source: "system", message: "System template." },
                    { source: "agent", message: "Newest Devin reply." },
                ],
            }),
        );
        await writeFile(
            join(current, "hidden-export.json"),
            JSON.stringify({
                session_id: "hidden",
                steps: [{ source: "user", message: "Hidden session prompt" }],
            }),
        );
        const exportTime = new Date("2026-03-01T00:00:00Z");
        await utimes(join(legacy, "old-export.json"), exportTime, exportTime);
        await utimes(join(current, "new-export.json"), exportTime, exportTime);
        using db = new DatabaseSync(join(root, "sessions.db"));
        db.exec(
            "PRAGMA journal_mode=WAL; CREATE TABLE sessions (id TEXT PRIMARY KEY, working_directory TEXT, title TEXT, hidden INTEGER)",
        );
        const insert = db.prepare("INSERT INTO sessions VALUES (?,?,?,?)");
        insert.run("shared", "/projects/indexed-devin", "Indexed title", 0);
        insert.run("hidden", null, null, 1);
        const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
        });
        expect(started.code).toBe(0);
        const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        await openAgent(app, "Devin");
        const history = within(await screen.findByRole("region", { name: "Devin history" }));
        const visible = await history.findByRole("button", { name: /Indexed title/u }, { timeout: 15_000 });
        expect(history.getAllByRole("button", { name: /Indexed title/u })).toHaveLength(1);
        expect(history.getByRole("button", { name: /Legacy question/u })).toBeTruthy();
        expect(history.queryByRole("button", { name: /Hidden session prompt/u })).toBeNull();
        await app.user.click(visible);
        expect(await history.findByText("Newest Devin reply.", {}, { timeout: 15_000 })).toBeTruthy();
        expect(history.getByText("indexed-devin", { exact: true })).toBeTruthy();
        expect(history.queryByText("Older copy.")).toBeNull();
        expect(history.queryByText("System template.")).toBeNull();
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], state);
    }
}, 30_000);

test("Given Antigravity CLI, IDE, and ACP histories, When I open them, Then Orca resolves projects and prefers the full transcript", async () => {
    await using directory = await temporaryStateDirectory();
    const home = join(directory.path, "home");
    const alias = join(directory.path, "home-alias");
    const state = join(directory.path, "state");
    const timestamp = "2026-03-01T00:00:00.000Z";
    try {
        await mkdir(home);
        await symlink(home, alias, "junction");
        for (const origin of ["antigravity-cli", "antigravity-ide", "antigravity-acp"]) {
            const root = join(home, ".gemini", origin);
            const logs = join(root, "brain", "session", ".system_generated", "logs");
            await mkdir(logs, { recursive: true });
            const rows = [
                {
                    source: "USER_EXPLICIT",
                    type: "USER_INPUT",
                    content: ["<USER_REQUEST>", origin, " request</USER_REQUEST>"].join(""),
                    created_at: timestamp,
                },
                {
                    source: "MODEL",
                    type: "PLANNER_RESPONSE",
                    content: [origin, " **full reply**."].join(""),
                    created_at: timestamp,
                },
                { source: "MODEL", type: "TOOL_CALL", content: "Internal record.", created_at: timestamp },
            ];
            await writeFile(join(logs, "transcript_full.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n"));
            await writeFile(
                join(logs, "transcript.jsonl"),
                JSON.stringify({ ...rows[0], content: "Short transcript." }),
            );
            if (origin === "antigravity-acp") {
                await mkdir(join(root, "conversations"));
                await writeFile(
                    join(root, "conversations", "session.meta"),
                    JSON.stringify({ cwd: "/projects/acp-project" }),
                );
            } else {
                await writeFile(
                    join(root, "history.jsonl"),
                    JSON.stringify({
                        conversationId: "session",
                        workspace: ["/projects/", origin].join(""),
                        timestamp,
                    }),
                );
            }
        }
        const run = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: alias,
            USERPROFILE: alias,
        });
        expect(run.code).toBe(0);
        const app = renderApplication(run.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        await openAgent(app, "Antigravity");
        const history = within(await screen.findByRole("region", { name: "Antigravity history" }));
        expect(await history.findByRole("group", { name: "antigravity-cli" }, { timeout: 15_000 })).toBeTruthy();
        expect(history.getByRole("group", { name: "antigravity-ide" })).toBeTruthy();
        expect(history.getByRole("group", { name: "acp-project" })).toBeTruthy();
        expect(history.queryByRole("button", { name: /Short transcript/u })).toBeNull();
        await app.user.click(history.getByRole("button", { name: /antigravity-acp request/u }));
        expect((await history.findByText("full reply", { exact: true }, { timeout: 15_000 })).tagName).toBe("STRONG");
        expect(history.queryByText("Internal record.")).toBeNull();
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], state);
    }
}, 30_000);
