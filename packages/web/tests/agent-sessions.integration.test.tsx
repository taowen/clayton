import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
    type LocalRelay,
    runClayton,
    startLocalRelay,
    temporaryStateDirectory,
    writeFakeCodexHarness,
} from "@clayton/test-support";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterAll, beforeAll, expect, test } from "vitest";
import { renderApplication } from "./infra/test-app.tsx";

let relay: LocalRelay;

beforeAll(async () => {
    relay = await startLocalRelay();
});

afterAll(async () => {
    await relay.close();
});

test("Given a computer with the Codex harness, When I start, prompt, inspect terminal, stop, and resume a session, Then agent sessions stay distinct from shells and support the full lifecycle", async () => {
    await using directory = await temporaryStateDirectory();
    const home = join(directory.path, "home");
    const project = join(directory.path, "demo-project");
    const state = join(directory.path, "state");
    const codexHome = join(home, ".codex");
    await mkdir(home, { recursive: true });
    await mkdir(project, { recursive: true });
    const fakeCodex = await writeFakeCodexHarness(directory.path);
    const shellProfile = process.platform === "win32" ? "Command Prompt" : "sh";

    try {
        const started = await runClayton(["start", "--relay", relay.origin], state, undefined, {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            CODEX_HOME: codexHome,
            CLAYTON_TEST_CODEX_EXECUTABLE: fakeCodex,
        });
        expect(started.code).toBe(0);
        const app = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");

        // Open a normal shell terminal in the first pane so we can verify shell vs agent distinction.
        await app.user.click(await screen.findByRole("button", { name: "New terminal" }, { timeout: 15_000 }));
        const newDialog = await screen.findByRole("dialog", { name: "New terminal" });
        const [shellChoice] = await within(newDialog).findAllByRole("button", { name: new RegExp(shellProfile, "iu") });
        if (shellChoice === undefined) {
            throw new Error("Expected a shell option");
        }
        await app.user.click(shellChoice);

        // Switch second pane to Agents and start a Codex session.
        const secondPane = await screen.findByRole("combobox", { name: "Second pane" });
        await app.user.selectOptions(secondPane, "agents");
        const catalog = within(await screen.findByRole("region", { name: "Agent histories" }));
        const newCodexButton = await catalog.findByRole("button", { name: "New Codex session" }, { timeout: 15_000 });
        await waitFor(() => expect(newCodexButton.hasAttribute("disabled")).toBe(false), { timeout: 15_000 });
        await app.user.click(newCodexButton);

        const startDialog = await screen.findByRole("dialog", { name: "New Codex session" });
        const startButton = within(startDialog).getByRole("button", { name: "Start session" });
        expect(startButton.hasAttribute("disabled")).toBe(true);

        const cwdInput = within(startDialog).getByLabelText("Working directory");
        fireEvent.change(cwdInput, { target: { value: project } });
        const promptInput = within(startDialog).getByLabelText("Initial prompt");
        await app.user.type(promptInput, "Start a web task");
        expect(startButton.hasAttribute("disabled")).toBe(false);
        await app.user.click(startButton);

        // Wait for Codex pane to bind and render the live rollout conversation.
        const codexRegion = await screen.findByRole("region", { name: "Codex history" }, { timeout: 15_000 });
        const conversation = within(
            await within(codexRegion).findByRole("list", { name: "Saved conversation" }, { timeout: 15_000 }),
        );
        expect(
            await conversation.findByText("Fake Codex reply: Start a web task", {}, { timeout: 15_000 }),
        ).toBeTruthy();
        expect(within(codexRegion).getByText("Running")).toBeTruthy();

        // Send a follow-up prompt from the conversation composer.
        const composer = within(codexRegion).getByLabelText("Prompt for Codex");
        await app.user.type(composer, "Follow up from web");
        await app.user.click(within(codexRegion).getByRole("button", { name: "Send" }));
        expect(
            await conversation.findByText("Follow-up reply: Follow up from web", {}, { timeout: 15_000 }),
        ).toBeTruthy();

        // Inspect the Terminals list in the first pane: Agent sessions and Shells are separated.
        const firstPane = screen.getByRole("combobox", { name: "First pane" });
        await app.user.selectOptions(firstPane, "terminals");
        const terminalNav = await screen.findByRole("navigation", { name: "Terminals" }, { timeout: 15_000 });
        expect(within(terminalNav).getByText("Agent sessions")).toBeTruthy();
        expect(within(terminalNav).getByText("Shells")).toBeTruthy();
        expect(within(terminalNav).getByRole("button", { name: /Open chat for Codex/u })).toBeTruthy();

        // Jump to the agent terminal (for approvals/ask-user) and back to Chat.
        await app.user.click(within(codexRegion).getByRole("button", { name: "Terminal" }));
        expect(await screen.findByText(/Agent session · Codex/u, {}, { timeout: 15_000 })).toBeTruthy();
        await app.user.click(screen.getByRole("button", { name: "Chat" }));

        // Stop (kill) the agent session from the conversation view.
        const resumedRegion = await screen.findByRole("region", { name: "Codex history" }, { timeout: 15_000 });
        await app.user.click(await within(resumedRegion).findByRole("button", { name: "Stop" }, { timeout: 15_000 }));
        await waitFor(
            () => {
                expect(within(resumedRegion).queryByText("Running")).toBeNull();
                expect(within(resumedRegion).getByRole("button", { name: "Resume" })).toBeTruthy();
            },
            { timeout: 15_000 },
        );

        // Resume the stopped session with a new prompt.
        const resumeComposer = within(resumedRegion).getByLabelText("Resume Codex prompt");
        await app.user.type(resumeComposer, "Resume from web");
        await app.user.click(within(resumedRegion).getByRole("button", { name: "Resume" }));
        const liveAgain = within(
            await within(resumedRegion).findByRole("list", { name: "Saved conversation" }, { timeout: 15_000 }),
        );
        expect(await liveAgain.findByText("Resumed reply: Resume from web", {}, { timeout: 15_000 })).toBeTruthy();
        expect(await within(resumedRegion).findByText("Running", {}, { timeout: 15_000 })).toBeTruthy();
    } finally {
        cleanup();
        await runClayton(["stop"], state);
    }
}, 30_000);
