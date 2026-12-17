import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runClayton, startLocalRelay, temporaryStateDirectory } from "@clayton/test-support";
import { expect, type Page, test } from "@playwright/test";

async function openAgent(page: Page, label: string) {
    await page.getByRole("combobox", { name: "Second pane" }).selectOption({ label: "Agents" });
    const catalog = page.getByRole("region", { name: "Agent histories" });
    await catalog.getByRole("button", { name: label, exact: true }).click();
}

test("Given a saved message with an image and Mermaid source, When I preview them, Then both load in the browser", async ({
    page,
}) => {
    const relay = await startLocalRelay({ built: true });
    await using home = await temporaryStateDirectory();
    const state = join(home.path, "state");
    const workspace = join(home.path, "workspace");
    try {
        const log = join(home.path, ".claude", "projects", "workspace");
        await mkdir(log, { recursive: true });
        await mkdir(workspace);
        await writeFile(
            join(workspace, "pixel.png"),
            Buffer.from(
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP0QAAAAASUVORK5CYII=",
                "base64",
            ),
        );
        const fence = String.fromCharCode(96).repeat(3);
        const rows = [
            {
                type: "user",
                cwd: workspace,
                message: {
                    content: [
                        { type: "text", text: "Show the image and diagram." },
                        { type: "image", source: { type: "base64", media_type: "image/png", data: "fixture" } },
                        {
                            type: "document",
                            source: { type: "base64", media_type: "application/pdf", data: "fixture" },
                        },
                    ],
                },
            },
            {
                type: "assistant",
                message: {
                    content: [
                        "$$",
                        "x^2 + y^2 = z^2",
                        "$$",
                        "",
                        "![Saved screenshot](pixel.png)",
                        "",
                        fence.concat("mermaid"),
                        "flowchart LR",
                        "    A[Start] --> B[Done]",
                        fence,
                    ].join("\n"),
                },
            },
            {
                type: "assistant",
                message: {
                    content: [
                        {
                            type: "tool_use",
                            id: "edit-1",
                            name: "Write",
                            input: { file_path: "saved.txt", content: "Saved edit from Claude." },
                        },
                    ],
                },
            },
            {
                type: "user",
                message: { content: [{ type: "tool_result", tool_use_id: "edit-1", content: "Wrote saved.txt" }] },
            },
            {
                type: "assistant",
                message: {
                    content: [
                        {
                            type: "tool_use",
                            id: "read-1",
                            name: "Read",
                            input: { file_path: join(workspace, "pixel.png") },
                        },
                    ],
                },
            },
            {
                type: "user",
                message: { content: [{ type: "tool_result", tool_use_id: "read-1", content: "Read result fixture." }] },
            },
            { type: "assistant", message: { content: "The first turn is complete." } },
            {
                type: "user",
                message: {
                    content: [{ type: "tool_result", tool_use_id: "missing-call", content: "Saved orphan output." }],
                },
            },
            {
                type: "user",
                cwd: workspace,
                message: {
                    content: Array.from({ length: 28 }, (_, index) => `Line of the saved prompt ${index}`).join("\n"),
                },
            },
            {
                type: "assistant",
                message: {
                    content: [
                        {
                            type: "tool_use",
                            id: "edit-1",
                            name: "Write",
                            input: { file_path: "second.txt", content: "Attempted edit in the second turn." },
                        },
                    ],
                },
            },
            {
                type: "user",
                message: {
                    content: [
                        { type: "tool_result", tool_use_id: "edit-1", is_error: true, content: "Second write failed." },
                    ],
                },
            },
            { type: "assistant", message: { content: "End of the history fixture." } },
        ];
        await writeFile(
            join(log, "example.jsonl"),
            rows
                .map((row) => JSON.stringify(row))
                .join("\n")
                .concat("\n"),
        );
        const run = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: home.path,
            USERPROFILE: home.path,
        });
        expect(run.code, run.stderr).toBe(0);
        await page.goto(run.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        await openAgent(page, "Claude Code");
        const history = page.getByRole("region", { name: "Claude Code history" });
        await history.getByRole("button", { name: /Show the image and diagram/u }).click();
        const prompt = history.getByRole("article", { name: "Your message" }).first();
        await expect(prompt.getByText("Image attachment", { exact: true })).toBeVisible();
        await expect(prompt.getByText("Document attachment", { exact: true })).toBeVisible();
        await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
        await prompt.getByRole("button", { name: "Copy message" }).click();
        await expect(prompt.getByRole("button", { name: "Copied" })).toBeVisible();
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("Show the image and diagram.");
        await expect(history.getByRole("group", { name: "Scroll display equation" })).toBeVisible();
        await history.getByRole("button", { name: "Preview Saved screenshot" }).click();
        await expect(history.getByRole("img", { name: "Saved screenshot" })).toHaveJSProperty("naturalWidth", 1);
        await history.getByRole("button", { name: "Preview diagram" }).click();
        const diagram = history.getByRole("img", { name: "Mermaid diagram" });
        await expect(diagram).toBeVisible();
        await expect(diagram).not.toHaveJSProperty("naturalWidth", 0);
        const activity = history.getByText("Edited 1 file and read 1 file", { exact: true });
        await expect(activity).toBeVisible();
        await history.getByRole("button", { name: "Preview pixel.png" }).click();
        await expect(history.getByRole("img", { name: "pixel.png" })).toHaveJSProperty("naturalWidth", 1);
        await activity.click();
        const turns = history.getByRole("region", { name: "Conversation turn" });
        await expect(turns.first().getByText("Failed", { exact: true })).toHaveCount(0);
        await expect(turns.first().getByText("The first turn is complete.", { exact: true })).toBeVisible();
        const closingDetails = turns.first().getByRole("button", {
            name: /Result.*Saved orphan output|saved\.txt \+1 -0/u,
        });
        await expect(closingDetails).toHaveCount(2);
        await expect(closingDetails.first()).toHaveAccessibleName(/Result.*Saved orphan output/u);
        await expect(closingDetails.last()).toHaveAccessibleName("saved.txt +1 -0");
        await expect(turns.first().getByRole("button", { name: "Scroll this message to top" })).toHaveCount(1);
        await expect(turns.last().getByText("Failed", { exact: true })).toBeVisible();
        await expect(history.getByRole("button", { name: /read.*pixel\.png/iu })).toBeVisible();
        const activityDetails = history.getByRole("region", { name: "Tool activity" });
        const inlineDiff = activityDetails.getByRole("button", { name: "Edited saved.txt +1" });
        await inlineDiff.click();
        await expect(activityDetails.getByText("Saved edit from Claude.", { exact: true })).toBeVisible();
        const changedFile = history.getByRole("button", { name: "saved.txt +1 -0" });
        await expect(changedFile).toHaveAttribute("aria-expanded", "false");
        await changedFile.click();
        await expect(changedFile).toHaveAttribute("aria-expanded", "true");
        await expect(history.getByText("Saved edit from Claude.", { exact: true })).toHaveCount(2);
        const fold = history.getByRole("button", { name: "Show full message" });
        await fold.click();
        await expect(history.getByRole("button", { name: "Show less", expanded: true })).toBeVisible();
        const transcript = history.getByRole("region", { name: "Conversation history" });
        await transcript.focus();
        await expect(transcript).toBeFocused();
        await page.keyboard.press("Home");
        const jump = history.getByRole("button", { name: "Jump to latest" });
        await expect(jump).toBeVisible();
        const appendReply = (content: string) =>
            appendFile(
                join(log, "example.jsonl"),
                JSON.stringify({
                    type: "assistant",
                    message: { content },
                }).concat("\n"),
            );
        await appendReply("Reply saved while reading older messages.");
        const later = history.getByText("Reply saved while reading older messages.");
        await expect(later).toBeAttached();
        await expect(later).not.toBeInViewport();
        await jump.click();
        await expect(later).toBeInViewport();
        await appendReply("Reply saved while following.");
        await expect(history.getByText("Reply saved while following.")).toBeInViewport();
    } finally {
        await runClayton(["stop"], state);
        await relay.close();
    }
});
