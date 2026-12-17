import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { runClayton, startLocalRelay, temporaryStateDirectory } from "@clayton/test-support";
import { expect, type Page, test } from "@playwright/test";

const powershellVersion = "Write-Output ('windows-ps-' + $PSVersionTable.PSVersion.Major)";
const wslDistribution = process.env["CLAYTON_E2E_WSL_PROFILE"];
const profiles =
    process.platform === "win32"
        ? [
              {
                  label: "Command Prompt",
                  prompt: /[A-Z]:[^>]+>/u,
                  input: "echo native-%OS%",
                  result: "native-Windows_NT",
              },
              {
                  label: "Windows PowerShell 5.1",
                  prompt: /PS [A-Z]:[^>]+>/u,
                  input: powershellVersion,
                  result: "windows-ps-5",
              },
              { label: "PowerShell 7", prompt: /PS [A-Z]:[^>]+>/u, input: powershellVersion, result: "windows-ps-7" },
              { label: "Git Bash", prompt: /[$#]\s*$/u, input: "printf 'git-%s\\n' \"$OSTYPE\"", result: "git-msys" },
              ...(wslDistribution === undefined
                  ? []
                  : [
                        {
                            label: `WSL · ${wslDistribution}`,
                            prompt: /[$#]\s*$/u,
                            input: "printf 'wsl-%s\\n' \"$(uname -s)\"",
                            result: "wsl-Linux",
                        },
                    ]),
          ]
        : [
              { label: "Bash", prompt: /[$#]\s*$/u, input: "printf 'first-%s\\n' \"$((7 + 8))\"", result: "first-15" },
              { label: "sh", prompt: /[$#]\s*$/u, input: "printf 'second-%s\\n' \"$((17 + 8))\"", result: "second-25" },
          ];

test("Given a host with no terminals, When I open installed shells, Then they run independently and a computer invitation opens the same workspace", async ({
    page,
    browser,
}) => {
    const relay = await startLocalRelay({ built: true });
    await using state = await temporaryStateDirectory();
    const guest = await browser.newContext();
    try {
        const started = await runClayton(["start", "--relay", relay.origin], state.path);
        expect(started.code, started.stderr).toBe(0);
        const link = new URL(started.stdout.match(/https?:\/\/[^\s]+\/computer\/[^\s]+#[^\s]+/u)?.[0] ?? "");
        await page.goto(link.href);
        await expect(page.getByText("No terminals yet.")).toBeVisible();
        const paneMode = page.getByRole("combobox", { name: "First pane" });
        for (const [index, profile] of profiles.entries()) {
            await paneMode.selectOption("terminals");
            await page.getByRole("button", { name: "New terminal" }).click();
            await page
                .getByRole("dialog", { name: "New terminal" })
                .getByRole("button", { name: profile.label, exact: true })
                .click();
            await expect(paneMode.locator("option:checked")).toHaveText(profile.label);
            await sendCommand(page, remember(profile.label, index + 1), profile.prompt);
            await sendCommand(page, profile.input, profile.prompt);
            await expect(page.getByTestId("terminal-surface")).toContainText(profile.result);
        }

        const [first, second] = profiles;
        if (first === undefined || second === undefined) {
            throw new Error("Expected two shell profiles");
        }
        await page.goto(relay.origin);
        await expect(page).toHaveURL(/\/computer\/[^#]+$/u);
        const select = (label: string) =>
            page.getByRole("navigation", { name: "Terminals" }).getByRole("button", { name: label, exact: true });
        await paneMode.selectOption({ label: first.label });
        await expectRemembered(page, first, 1);
        await page.getByRole("button", { name: "Share computer", exact: true }).click();
        const shared = await page.getByRole("textbox", { name: "Sharing link" }).inputValue();
        expect(new URL(shared).pathname).toBe(link.pathname);

        const recipient = await guest.newPage();
        await recipient.goto(shared);
        await expect(recipient.getByRole("button", { name: "New terminal", exact: true })).toBeVisible();
        await recipient
            .getByRole("navigation", { name: "Terminals" })
            .getByRole("button", { name: first.label, exact: true })
            .click();
        await expectRemembered(recipient, first, 1);

        await page.keyboard.press("Escape");
        await paneMode.selectOption("terminals");
        await page.getByRole("button", { name: `Close ${first.label}` }).click();
        await page.getByRole("dialog").getByRole("button", { name: "Close terminal", exact: true }).click();
        await expect(select(first.label)).toHaveCount(0);
        await select(second.label).click();
        await expectRemembered(page, second, 2);
    } finally {
        await guest.close();
        await runClayton(["stop"], state.path);
        await relay.close();
    }
});

function remember(label: string, value: number): string {
    if (label === "Command Prompt") {
        return `set CLAYTON_TEST_MARKER=${value}`;
    }
    return (label.includes("PowerShell") ? "$env:CLAYTON_TEST_MARKER=" : "CLAYTON_TEST_MARKER=") + value;
}

async function expectRemembered(page: Page, profile: (typeof profiles)[number], value: number) {
    const command =
        profile.label === "Command Prompt"
            ? "echo remembered-%CLAYTON_TEST_MARKER%"
            : profile.label.includes("PowerShell")
              ? "Write-Output ('remembered-' + $env:CLAYTON_TEST_MARKER)"
              : "printf 'remembered-%s\\n' \"$CLAYTON_TEST_MARKER\"";
    await sendCommand(page, command, profile.prompt);
    await expect(page.getByTestId("terminal-surface")).toContainText(`remembered-${value}`);
}

async function sendCommand(page: Page, input: string, prompt: RegExp) {
    const terminal = page.getByTestId("terminal-surface");
    await expect(terminal).toContainText(prompt);
    await terminal.click();
    await page.keyboard.type(input);
    await page.keyboard.press("Enter");
}

test("Given a host with a display, When I choose it, Then I can view the live video", async ({ page }) => {
    test.skip(process.env["CLAYTON_E2E_SCREEN"] !== "1", "Requires FFmpeg with an interactive display");
    const relay = await startLocalRelay({ built: true });
    await using state = await temporaryStateDirectory();
    try {
        const started = await runClayton(["start", "--relay", relay.origin], state.path);
        expect(started.code, started.stderr).toBe(0);
        await page.goto(started.stdout.match(/https?:\/\/[^\s]+\/computer\/[^\s]+#[^\s]+/u)?.[0] ?? "");
        const picker = page.getByRole("combobox", { name: "First pane" });
        const label = process.env["CLAYTON_E2E_WAYLAND"] === "1" ? "Screen (choose on host)" : "Screen 1";
        await picker.selectOption({ label });
        const preview = page.getByRole("region", { name: `${label} preview` });
        await expect(preview).toBeVisible();
        await expect(preview.getByRole("status", { name: "Screen is playing" })).toBeAttached();
        if (process.platform !== "win32") {
            await expect(preview.getByRole("button", { name: "Start interaction" })).toHaveCount(0);
        }
        const video = preview.locator("video");
        await video.evaluate(async (element) => {
            if (!(element instanceof HTMLVideoElement)) {
                throw new Error("Missing video");
            }
            await new Promise<void>((resolve) => {
                const onFrame: VideoFrameRequestCallback = (_now, frame) => {
                    if (frame.mediaTime >= 10) {
                        resolve();
                    } else {
                        element.requestVideoFrameCallback(onFrame);
                    }
                };
                element.requestVideoFrameCallback(onFrame);
            });
        });
        await picker.selectOption("terminals");
        await expect(preview).toHaveCount(0);
        for (let attempt = 0; attempt < 2; attempt++) {
            await picker.selectOption({ label });
            await expect(preview.getByRole("status", { name: "Screen is playing" })).toBeAttached();
            await picker.selectOption("terminals");
            await expect(preview).toHaveCount(0);
        }
    } finally {
        await runClayton(["stop"], state.path);
        await relay.close();
    }
});

async function startWindowsOverlayFixture() {
    const script = fileURLToPath(new URL("./fixtures/windows-overlay.ps1", import.meta.url));
    const fixture = spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
        {
            stdio: ["ignore", "pipe", "inherit"],
            windowsHide: true,
        },
    );
    const timeout = AbortSignal.timeout(15_000);
    try {
        await once(fixture.stdout, "data", { signal: timeout });
        return fixture;
    } catch (error) {
        fixture.kill();
        throw error;
    }
}

test("Given a read-only Windows screen, When I start a touch preview, Then the immersive overlay updates the host controls", async ({
    page,
    isMobile,
}) => {
    test.skip(
        !isMobile || process.platform !== "win32" || process.env["CLAYTON_E2E_SCREEN"] !== "1",
        "Requires a Windows interactive desktop and FFmpeg with DXGI",
    );
    const relay = await startLocalRelay({ built: true });
    await using state = await temporaryStateDirectory();
    try {
        const fixture = await startWindowsOverlayFixture();
        try {
            const started = await runClayton(["start", "--relay", relay.origin], state.path);
            expect(started.code, started.stderr).toBe(0);
            await page.goto(started.stdout.match(/https?:\/\/[^\s]+\/computer\/[^\s]+#[^\s]+/u)?.[0] ?? "");
            await page.getByRole("combobox", { name: "First pane" }).selectOption({ label: "Screen 1" });
            await expect(page.getByRole("status", { name: "Screen is playing" })).toBeAttached();
            await expect(page.getByRole("textbox", { name: "Draft title" })).toHaveCount(0);
            await page.getByRole("button", { name: "Start interaction" }).tap();
            const fullscreen = page.getByRole("dialog", { name: "Screen 1 preview" });
            await expect(fullscreen).toBeVisible();
            await expect(page.locator(":fullscreen")).toBeVisible();
            await expect(page.locator(":fullscreen dialog:modal")).toHaveCount(0);
            await expect(fullscreen.locator("video")).toBeVisible();
            expect(
                await fullscreen.locator("video").evaluate((video) => {
                    const rect = video.getBoundingClientRect();
                    const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
                    return video.closest(":fullscreen")?.contains(top) ?? false;
                }),
            ).toBe(true);
            await expect(fullscreen).toHaveJSProperty("clientWidth", page.viewportSize()?.width);
            const surface = fullscreen.getByRole("button", { name: "Interact with the screen" });
            await expect(surface).toBeVisible();
            expect(
                await surface.evaluate((element) => {
                    const rect = element.getBoundingClientRect();
                    const fittedHeight = Math.min(innerHeight, (innerWidth * rect.height) / rect.width);
                    return rect.height / fittedHeight;
                }),
            ).toBeGreaterThanOrEqual(0.99);
            await expect(fullscreen.getByRole("button", { name: /^(Done|Zoom in|Reload controls)$/u })).toHaveCount(0);
            const input = await page.context().newCDPSession(page);
            try {
                const pinch = (type: "touchStart" | "touchMove" | "touchEnd", points: { x: number; y: number }[]) =>
                    input.send("Input.dispatchTouchEvent", {
                        type,
                        touchPoints: points,
                    });
                await pinch("touchStart", [
                    { x: 100, y: 150 },
                    { x: 175, y: 150 },
                ]);
                await pinch("touchMove", [
                    { x: 45, y: 150 },
                    { x: 230, y: 150 },
                ]);
                await pinch("touchEnd", []);
                const viewport = fullscreen.locator("video").locator("../..");
                expect(await viewport.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
            } finally {
                await input.detach();
            }
            const markReady = fullscreen.getByRole("button", { name: "Mark ready" });
            await markReady.scrollIntoViewIfNeeded();
            const point = await markReady.boundingBox();
            if (point === null) {
                throw new Error("Missing touch target");
            }
            const pressInput = await page.context().newCDPSession(page);
            try {
                await pressInput.send("Input.dispatchTouchEvent", {
                    type: "touchStart",
                    touchPoints: [{ x: point.x + point.width / 2, y: point.y + point.height / 2 }],
                });
                await expect(fullscreen.getByTestId("screen-touch-feedback")).toBeVisible();
                await expect(markReady).toBeVisible();
                await pressInput.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
            } finally {
                await pressInput.detach();
            }
            await expect(fullscreen.getByRole("button", { name: "Marked ready" })).toBeVisible();

            const draft = fullscreen.getByRole("textbox", { name: "Draft title" });
            await expect(draft).toHaveCount(0);
            const editDraft = fullscreen.getByRole("button", { name: "Edit Draft title" });
            await expect(editDraft).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
            await editDraft.tap();
            await draft.fill("Clayton");
            await draft.press("Backspace");
            await fullscreen.getByRole("button", { name: "Apply" }).tap();
            await expect(fullscreen.getByRole("button", { name: "Apply" })).toHaveCount(0);
            const selected = fullscreen.getByRole("checkbox", { name: "Keep draft" });
            await selected.tap();
            await expect(selected).toBeChecked();

            await fullscreen.getByRole("button", { name: "Review", exact: true }).tap();
            await expect(fullscreen.getByRole("button", { name: "Approve draft" })).toBeVisible();
            const priority = fullscreen.getByRole("button", { name: "Draft priority" });
            await priority.tap();
            await expect(priority).toHaveAttribute("aria-expanded", "true");
            await priority.tap();
            await expect(priority).toHaveAttribute("aria-expanded", "false");

            const workspaceUrl = page.url();
            const historyLength = await page.evaluate(() => history.length);
            await page.keyboard.press("Escape");
            await expect(fullscreen).toHaveCount(0);
            await expect(page).toHaveURL(workspaceUrl);
            expect(await page.evaluate(() => history.length)).toBe(historyLength);
            await expect(page.getByRole("status", { name: "Screen is playing" })).toBeAttached();
            await page.getByRole("button", { name: "Start interaction" }).tap();
            await editDraft.tap();
            await expect(draft).toHaveValue("Clayto");
            await expect(selected).toBeChecked();
            await expect(fullscreen.getByRole("button", { name: "Marked ready" })).toBeVisible();
        } finally {
            fixture.kill();
        }
    } finally {
        await runClayton(["stop"], state.path);
        await relay.close();
    }
});
