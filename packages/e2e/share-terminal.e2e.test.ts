import {
    type LocalRelay,
    startLocalRelay,
    startSharedTerminal,
    statusReportingTuiCommand,
    testShell,
} from "@clayton/test-support";
import { expect, type Page, test } from "@playwright/test";

let relay: LocalRelay;

test.beforeAll(async () => {
    relay = await startLocalRelay({ built: true });
});

test.afterAll(async () => {
    await relay.close();
});

test("Given a shared shell, When a person opens the link in a browser and types a command, Then they see its output", async ({
    page,
}) => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    await page.goto(shared.link.href);

    await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
    await expect(page).toHaveURL(/\/terminal\/[^#]+$/u);
    await page.getByTestId("terminal-surface").click();
    await page.keyboard.type(testShell.printSum("browser", 35, 7));
    await page.keyboard.press("Enter");

    await expect(page.getByTestId("terminal-surface")).toContainText("browser-42");
});

test("Given a shared shell, When its program exits, Then the page keeps the final screen and shows the exit code", async ({
    page,
}) => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    // The relay announces that the host went away after the exit notice; wait for it so the page has handled it.
    const hostOffline = new Promise<void>((resolve) => {
        page.on("websocket", (socket) =>
            socket.on("framereceived", ({ payload }) => {
                if (payload === JSON.stringify({ type: "host.offline" })) {
                    resolve();
                }
            }),
        );
    });
    await page.goto(shared.link.href);
    await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
    await page.getByTestId("terminal-surface").click();
    await page.keyboard.type(testShell.printSum("final", 3, 4));
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("terminal-surface")).toContainText("final-7");

    await page.keyboard.type("exit 7");
    await page.keyboard.press("Enter");
    await shared.exited();
    await hostOffline;

    await expect(page.getByText("The program exited with code 7.")).toBeVisible();
    await expect(page.getByTestId("terminal-surface")).toContainText("final-7");
});

/** The compose box opens from the key bar and is closed until a person asks to write. */
async function openComposer(page: Page) {
    const composer = page.getByRole("textbox", { name: "Message to the terminal" });
    if (!(await composer.isVisible())) {
        await page.getByRole("button", { name: "Compose" }).click();
    }
    return composer;
}

test("Given a shared shell, When a person writes a command in the compose box and presses Enter, Then the terminal runs it", async ({
    page,
}) => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    await page.goto(shared.link.href);
    await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
    const composer = await openComposer(page);

    await composer.fill(testShell.printSum("composed", 40, 2));
    await composer.press("Enter");

    await expect(page.getByTestId("terminal-surface")).toContainText("composed-42");
    await expect(composer).toHaveValue("");
});

test("Given a program that reports its status like Claude Code, When it asks for permission, Then the page says so and clears it once granted", async ({
    page,
}) => {
    await using shared = await startSharedTerminal(relay.origin, statusReportingTuiCommand);
    await page.goto(shared.link.href);
    const status = page.getByRole("status").filter({ hasText: /Ready|Live/u });
    await expect(status).toHaveText("Ready");
    const composer = await openComposer(page);

    await composer.fill("g");
    await page.getByRole("button", { name: "Send without Enter" }).click();

    const waiting = page.getByRole("region", { name: "The program is waiting for you" });
    await expect(waiting).toContainText("Needs permission");
    await expect(waiting).toContainText("Allow writing notes.txt?");
    await composer.fill("y");
    await page.getByRole("button", { name: "Send without Enter" }).click();
    await expect(waiting).toBeHidden();
    await expect(page.getByTestId("terminal-surface")).toContainText("Task done.");
});
