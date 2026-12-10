import { readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import {
    runClayton,
    startLocalRelay,
    startSharedTerminal,
    temporaryStateDirectory,
    testShell,
} from "@clayton/test-support";
import { cleanup, screen, within } from "@testing-library/react";
import { expect, test } from "vitest";
import { renderApplication } from "./infra/test-app.tsx";

test("Given a new Clayton host, When its owner opens two shells, Then both can be selected and a remembered owner can return from an old link", async () => {
    const relay = await startLocalRelay();
    await using directory = await temporaryStateDirectory();
    try {
        const started = await runClayton(["start", "--relay", relay.origin], directory.path);
        expect(started.code).toBe(0);
        const manager = new URL(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        const { user } = renderApplication(manager.href);
        await screen.findByText("No terminals yet.");
        const firstPane = within(screen.getByRole("region", { name: "First pane" }));
        const secondPane = within(screen.getByRole("region", { name: "Second pane" }));
        const files = within(secondPane.getByRole("region", { name: "Files" }));
        expect(await files.findByLabelText("Upload files")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "New terminal" }));
        const profiles = screen.getByRole("dialog", { name: "New terminal" });
        const shell =
            process.platform === "linux"
                ? await within(profiles).findByRole("button", { name: "Dash" })
                : await within(profiles).findByRole("button", {
                      name: process.platform === "win32" ? "Command Prompt" : "Bash",
                  });
        if (shell === undefined || shell.textContent === null) {
            throw new Error("Expected an installed shell profile");
        }
        const label = shell.textContent;
        await user.click(shell);
        const inputBar = await firstPane.findByRole("toolbar", { name: "Terminal keys" });
        expect(within(inputBar).getByRole("button", { name: "Compose" })).toBeTruthy();
        expect(firstPane.queryByText("Live")).toBeNull();
        await user.click(within(inputBar).getByRole("button", { name: "Compose" }));
        expect(firstPane.getByRole("button", { name: "Compose", pressed: true })).toBeTruthy();
        await user.click(within(inputBar).getByRole("button", { name: "Compose" }));
        const logs = await runClayton(["logs"], directory.path);
        expect(logs.code).toBe(0);
        expect(logs.stdout).toMatch(/Executable probe completed: [1-9]\d* of [1-9]\d* candidates found in \d+ ms\./u);
        expect(logs.stdout).toMatch(/Terminal launch completed in \d+ ms\./u);
        const firstMode = firstPane.getByRole("combobox", { name: "First pane" });
        const secondMode = secondPane.getByRole("combobox", { name: "Second pane" });
        expect(
            within(secondMode).getByRole("option", { name: /^(Windows|Linux|macOS) Files$/u, selected: true }),
        ).toBeTruthy();
        for (const name of ["New terminal", "Devices", "Files"]) {
            expect(firstPane.queryByRole("button", { name })).toBeNull();
        }

        const renameButton = firstPane.getByRole("button", { name: "Rename terminal" });
        expect(firstMode.nextElementSibling).toBe(renameButton);
        await user.click(renameButton);
        const rename = screen.getByRole("dialog", { name: "Rename terminal" });
        const name = within(rename).getByRole("textbox", { name: "Terminal name" });
        await user.clear(name);
        await user.type(name, "Build logs");
        await user.click(within(rename).getByRole("button", { name: "Save name" }));
        expect(within(firstMode).getByRole("option", { name: "Build logs", selected: true })).toBeTruthy();

        await user.selectOptions(firstMode, "terminals");
        await user.click(firstPane.getByRole("button", { name: "New terminal" }));
        await user.click(
            await within(screen.getByRole("dialog", { name: "New terminal" })).findByRole("button", { name: label }),
        );
        const other = `${label} (2)`;
        await firstPane.findByRole("toolbar", { name: "Terminal keys" });
        expect(within(firstMode).getByRole("option", { name: other, selected: true })).toBeTruthy();
        await user.selectOptions(firstMode, "agents");
        expect(within(firstMode).queryByRole("group")).toBeNull();
        await user.selectOptions(firstMode, within(firstMode).getByRole("option", { name: "Build logs" }));
        await firstPane.findByRole("toolbar", { name: "Terminal keys" });
        expect(secondPane.getByRole("region", { name: "Files" })).toBeTruthy();

        await user.selectOptions(secondMode, within(secondMode).getByRole("option", { name: other }));
        await secondPane.findByRole("toolbar", { name: "Terminal keys" });
        expect(within(firstMode).getByRole("option", { name: "Build logs", selected: true })).toBeTruthy();
        expect(within(secondMode).getByRole("option", { name: other, selected: true })).toBeTruthy();
        await user.selectOptions(secondMode, "agents");
        expect(secondPane.getByRole("region", { name: "Agent histories" })).toBeTruthy();
        await user.selectOptions(secondMode, "files");
        expect(await secondPane.findByRole("region", { name: "Files" })).toBeTruthy();
        expect(firstPane.getByRole("toolbar", { name: "Terminal keys" })).toBeTruthy();

        await using legacy = await startSharedTerminal(relay.origin, testShell.command);
        cleanup();
        const owner = renderApplication(legacy.link.href);
        const back = await screen.findByRole("link", { name: "Your terminals" });
        expect(screen.queryByRole("button", { name: "Share computer" })).toBeNull();
        await owner.user.click(back);
        await screen.findByRole("navigation", { name: "Terminals" });
        expect(await screen.findByRole("button", { name: "Build logs" })).toBeTruthy();
    } finally {
        cleanup();
        window.localStorage.clear();
        await runClayton(["stop"], directory.path);
        await relay.close();
    }
}, 30_000);

test.runIf(process.platform !== "win32")(
    "Given two authorized ADB devices, When the owner creates Android terminals, Then each device has its own entry and opens its own shell",
    async () => {
        const relay = await startLocalRelay();
        await using directory = await temporaryStateDirectory();
        const adb = join(directory.path, "adb");
        const launched = join(directory.path, "adb-launches");
        const environment = {
            ...process.env,
            PATH: [directory.path, process.env["PATH"]].join(delimiter),
            CLAYTON_TEST_ADB_LAUNCHES: launched,
        };
        try {
            await writeFile(
                adb,
                `#!/bin/sh
case "$*" in
    'devices -l')
        printf 'List of devices attached\nemulator-5554 device model:Test_Phone\n192.0.2.1:5555 device model:Test_Phone\noffline-phone offline\nlocked-phone unauthorized\n'
        ;;
    '-s emulator-5554 shell -tt'|'-s 192.0.2.1:5555 shell -tt')
        printf '%s\n' "$2" >> "$CLAYTON_TEST_ADB_LAUNCHES"
        exec sh
        ;;
    *) exit 1 ;;
esac
`,
                { mode: 0o700 },
            );
            const started = await runClayton(
                ["start", "--relay", relay.origin],
                directory.path,
                undefined,
                environment,
            );
            expect(started.code).toBe(0);
            const url = new URL(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
            const { user } = renderApplication(url.href);
            await screen.findByText("No terminals yet.");
            const pane = within(screen.getByRole("region", { name: "First pane" }));
            const mode = pane.getByRole("combobox", { name: "First pane" });
            const localShell = process.platform === "linux" ? "Dash" : "Bash";
            for (const device of ["emulator-5554", "192.0.2.1:5555"]) {
                await user.click(screen.getByRole("button", { name: "New terminal" }));
                const dialog = within(screen.getByRole("dialog", { name: "New terminal" }));
                const choice = await dialog.findByRole("button", { name: `ADB · Test Phone (${device})` });
                expect(dialog.getByRole("button", { name: localShell })).toBeTruthy();
                expect(dialog.queryByRole("button", { name: /offline-phone|locked-phone/u })).toBeNull();
                await user.click(choice);
                await pane.findByRole("toolbar", { name: "Terminal keys" });
                expect(
                    within(mode).getByRole("option", { name: `ADB · Test Phone (${device})`, selected: true }),
                ).toBeTruthy();
                await user.selectOptions(mode, "terminals");
            }
            expect(await readFile(launched, "utf8")).toBe("emulator-5554\n192.0.2.1:5555\n");
        } finally {
            cleanup();
            window.localStorage.clear();
            await runClayton(["stop"], directory.path);
            await relay.close();
        }
    },
    45_000,
);
