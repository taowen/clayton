import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
    type LocalRelay,
    runClayton,
    startLocalRelay,
    startSharedTerminal,
    temporaryStateDirectory,
    testShell,
} from "@clayton/test-support";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { renderApplication, visit } from "./infra/test-app.tsx";

let relay: LocalRelay;
beforeAll(async () => {
    relay = await startLocalRelay();
});
afterAll(async () => {
    await relay.close();
});
afterEach(() => {
    cleanup();
    window.localStorage.clear();
});

test("Given a shared terminal, When a person browses files and uploads a PDF, Then it is saved in the selected folder and its path can be copied without typing into the terminal", async () => {
    await using workspace = await temporaryStateDirectory();
    await mkdir(join(workspace.path, "documents"));
    await writeFile(join(workspace.path, "existing.txt"), "existing");
    visit(relay.origin);
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const app = renderApplication(shared.link.href);
    await app.user.click(await screen.findByRole("button", { name: "Files" }));
    const panel = await screen.findByRole("dialog", { name: "Files" });
    const location = within(panel).getByRole("textbox", { name: "Folder path" });
    await app.user.clear(location);
    await app.user.type(location, workspace.path);
    await app.user.click(within(panel).getByRole("button", { name: "Go" }));
    await app.user.click(await within(panel).findByRole("button", { name: "Open documents" }));
    await app.user.upload(
        await within(panel).findByLabelText("Upload files"),
        new File(["%PDF-1.7\nexample"], "example.pdf", { type: "application/pdf" }),
    );
    await within(panel).findByText("Uploaded example.pdf");
    expect(await readFile(join(workspace.path, "documents", "example.pdf"), "utf8")).toBe("%PDF-1.7\nexample");
    await app.user.click(await within(panel).findByRole("button", { name: "Copy path for example.pdf" }));
    expect(await navigator.clipboard.readText()).toBe(await realpath(join(workspace.path, "documents", "example.pdf")));
    await app.user.upload(
        await within(panel).findByLabelText("Upload files"),
        new File(["replacement"], "example.pdf"),
    );
    await within(panel).findByRole("alert");
    expect(await readFile(join(workspace.path, "documents", "example.pdf"), "utf8")).toBe("%PDF-1.7\nexample");
});

test("Given a folder with more than one page of files, When a person loads more, Then every file becomes available without replacing the first page", async () => {
    await using workspace = await temporaryStateDirectory();
    await Promise.all(
        Array.from({ length: 501 }, (_, index) => writeFile(join(workspace.path, `item-${index}.txt`), "item")),
    );
    visit(relay.origin);
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const app = renderApplication(shared.link.href);
    await app.user.click(await screen.findByRole("button", { name: "Files" }));
    const panel = await screen.findByRole("dialog", { name: "Files" });
    const location = within(panel).getByRole("textbox", { name: "Folder path" });
    await app.user.clear(location);
    await app.user.type(location, workspace.path);
    await app.user.click(within(panel).getByRole("button", { name: "Go" }));
    await app.user.click(await within(panel).findByRole("button", { name: "Load more" }, { timeout: 10_000 }));
    await within(panel).findByText("501 items", {}, { timeout: 10_000 });
    expect(within(panel).getAllByRole("button", { name: /^Download item-/u })).toHaveLength(501);
});

test("Given a computer running the published 0.1.0 CLI, When a person opens Files, Then the panel explains the update and leaves the terminal usable", async () => {
    const cliEntry = resolve(import.meta.dirname, "../../cli/node_modules/@clayton/legacy-cli/dist/cli.js");
    visit(relay.origin);
    await using shared = await startSharedTerminal(relay.origin, testShell.command, { cliEntry });
    const app = renderApplication(shared.link.href);
    await app.user.click(await screen.findByRole("button", { name: "Files" }));
    const panel = await screen.findByRole("dialog", { name: "Files" });
    expect(within(panel).getByText(/does not support the file explorer yet/u)).toBeTruthy();
    expect(within(panel).queryByLabelText("Upload files")).toBeNull();
    await app.user.click(within(panel).getByRole("button", { name: "Close files" }));
    expect(screen.getByRole("button", { name: "Compose" })).toBeTruthy();
});

test("Given an open file explorer, When a person presses Escape, Then focus returns to the Files button", async () => {
    visit(relay.origin);
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    const app = renderApplication(shared.link.href);
    await app.user.click(await screen.findByRole("button", { name: "Files" }));
    await screen.findByRole("dialog", { name: "Files" });
    await app.user.keyboard("{Escape}");
    await waitFor(() => {
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Files" }));
    });
});

const deviceFiles = [
    { kind: "wsl", name: process.env["CLAYTON_TEST_WSL_DISTRIBUTION"], folder: "/tmp", option: /^WSL · .+ Files$/u },
    {
        kind: "android",
        name: process.env["CLAYTON_TEST_ANDROID_SERIAL"],
        folder: "/sdcard/Download",
        option: /^Android · .+ Files$/u,
    },
] as const;
const runDevice = promisify(execFile);

for (const { kind, name, folder, option } of deviceFiles) {
    if (name === undefined) {
        continue;
    }
    test(`Given a computer with an available ${kind} filesystem, When a person switches Files panes, Then they can upload and find a file in the selected device`, async () => {
        await using state = await temporaryStateDirectory();
        const testFolder = `${folder}/clayton-browser-${crypto.randomUUID()}`;
        const filename = "test.txt";
        const path = `${testFolder}/${filename}`;
        const device = (...args: readonly string[]) =>
            kind === "wsl"
                ? runDevice("wsl.exe", ["--distribution", name, "--exec", ...args], { timeout: 30_000 })
                : runDevice("adb", ["-s", name, "shell", "-T", ...args], { timeout: 30_000 });
        await device("mkdir", testFolder);
        try {
            const started = await runClayton(["start", "--relay", relay.origin], state.path);
            expect(started.code).toBe(0);
            const manager = new URL(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
            const { user } = renderApplication(manager.href);
            const pane = within(await screen.findByRole("region", { name: "Second pane" }));
            const picker = pane.getByRole("combobox", { name: "Second pane" });
            const native = within(picker).getByRole("option", {
                name: /^(Windows|Linux|macOS) Files$/u,
                selected: true,
            });
            const target = within(picker)
                .getAllByRole("option", { name: option })
                .find((entry) => entry.textContent?.includes(name));
            if (target === undefined) {
                throw new Error("The selected device does not have its own Files entry");
            }
            await user.selectOptions(picker, target);
            const location = await pane.findByRole("textbox", { name: "Folder path" });
            await user.clear(location);
            await user.type(location, testFolder);
            await user.click(pane.getByRole("button", { name: "Go" }));
            await user.upload(await pane.findByLabelText("Upload files"), new File(["Clayton browser"], filename));
            await pane.findByText(`Uploaded ${filename}`);
            expect((await device("cat", path)).stdout).toBe("Clayton browser");
            await user.click(await pane.findByRole("button", { name: `Download ${filename}` }));
            await pane.findByText(`Downloaded ${filename}`);
            await user.selectOptions(picker, native);
            await pane.findByLabelText("Upload files");
            expect(pane.queryByRole("button", { name: `Download ${filename}` })).toBeNull();
        } finally {
            cleanup();
            try {
                await runClayton(["stop"], state.path);
            } finally {
                await device("rm", "-f", path);
                await device("rmdir", testFolder);
            }
        }
    }, 90_000);
}
