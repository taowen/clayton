import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import {
    type LocalRelay,
    startLocalRelay,
    startSharedTerminal,
    statusReportingTuiCommand,
    testShell,
} from "@clayton/test-support";
import { expect, type Page, test } from "@playwright/test";

let relay: LocalRelay;

test.beforeEach(async () => {
    relay = await startLocalRelay({ built: true });
});

test.afterEach(async () => {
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
    // The terminal follows this screen, so it fits without scrolling in either direction.
    await expect
        .poll(() =>
            page.getByTestId("terminal-surface").evaluate((surface) => ({
                horizontal: surface.scrollWidth > surface.clientWidth,
                vertical: surface.scrollHeight > surface.clientHeight,
            })),
        )
        .toEqual({ horizontal: false, vertical: false });
});

test("Given a terminal with long output, When a person scrolls and refreshes, Then older rows are still available", async ({
    page,
    hasTouch,
}) => {
    await using shared = await startSharedTerminal(relay.origin, [
        process.execPath,
        "-e",
        'for (let i = 0; i < 3000; i++) console.log("history-row-" + i); process.stdin.resume()',
    ]);
    await page.goto(shared.link.href);
    const surface = page.getByTestId("terminal-surface");
    const latest = page.getByRole("button", { name: "Back to latest output" });

    if (!hasTouch) {
        await expect(surface).toContainText("history-row-2999");
        await surface.hover();
        await page.mouse.wheel(0, -700);
        await expect(latest).toBeVisible();
        await expect(surface).not.toContainText("history-row-2999");
        await latest.click();
    }
    for (const refresh of [false, true]) {
        if (refresh) {
            await page.reload();
        }
        await expect(surface).toContainText("history-row-2999");
        await dragTerminalScrollback(page, 0);
        await expect(latest).toBeVisible();
        await expect(surface).toContainText("history-row-0");
        await latest.click();
        await expect(latest).toBeHidden();
        await expect(surface).toContainText("history-row-2999");
    }
});

test("Given a terminal being read, When a large output burst arrives, Then the terminal stays connected and can return to the bottom", async ({
    page,
}) => {
    await using shared = await startSharedTerminal(relay.origin, [
        process.execPath,
        "-e",
        `for (let i = 0; i < 3000; i++) console.log("history-row-" + i + " history replay test");
         process.stdin.once("data", () => { process.stdout.write("\\x1b[0m".repeat(600000)); console.log("burst-complete"); });`,
    ]);
    let connections = 0;
    let received = 0;
    page.on("websocket", (socket) => {
        connections += 1;
        socket.on("framereceived", ({ payload }) => {
            received += payload.length;
        });
    });
    await page.goto(shared.link.href);
    const surface = page.getByTestId("terminal-surface");
    const latest = page.getByRole("button", { name: "Back to latest output" });
    await expect(surface).toContainText("history-row-2999");
    const socketCount = connections;
    received = 0;
    await dragTerminalScrollback(page, 0.5);
    await expect(latest).toBeVisible();
    await page
        .getByRole("toolbar", { name: "Terminal keys" })
        .getByRole("button", { name: "Enter", exact: true })
        .click();
    await expect.poll(() => received).toBeGreaterThan(2_400_000);
    await expect(latest).toBeVisible();
    await latest.click();
    await expect(surface).toContainText("burst-complete");
    expect(connections).toBe(socketCount);
});

for (const side of ["browser", "computer"] as const) {
    test(`Given a reader in scrollback, When the ${side} connection drops, Then reconnect restores their viewport`, async ({
        page,
    }) => {
        const target = new URL(relay.origin);
        const downstreams = new Set<Socket>();
        // Cut actual TCP connections without restarting the original terminal process.
        await using proxy = createServer((downstream) => {
            const upstream = createConnection(Number(target.port), target.hostname);
            downstreams.add(downstream);
            downstream.pipe(upstream).pipe(downstream);
            downstream.on("error", () => upstream.destroy());
            upstream.on("error", () => downstream.destroy());
            downstream.on("close", () => {
                downstreams.delete(downstream);
                upstream.destroy();
            });
            upstream.on("close", () => downstream.destroy());
        });
        proxy.listen(0, "127.0.0.1");
        await once(proxy, "listening");
        const address = proxy.address();
        if (address === null || typeof address === "string") {
            throw new Error("Expected a loopback address");
        }
        const proxyOrigin = `http://${address.address}:${address.port}`;
        await using shared = await startSharedTerminal(side === "computer" ? proxyOrigin : relay.origin, [
            process.execPath,
            "-e",
            'for (let i = 0; i < 3000; i++) console.log("reconnect-row-" + i + " across snapshot chunks"); process.stdin.resume()',
        ]);
        const link = new URL(shared.link.pathname + shared.link.hash, side === "browser" ? proxyOrigin : relay.origin);
        try {
            await page.goto(link.href);
            const surface = page.getByTestId("terminal-surface");
            const latest = page.getByRole("button", { name: "Back to latest output" });
            await expect(surface).toContainText("reconnect-row-2999");
            await dragTerminalScrollback(page, 0.5);
            await expect(latest).toBeVisible();
            const before = (await surface.textContent()) ?? "";
            const anchor = /reconnect-row-\d+ across snapshot chunks/u.exec(before)?.[0];
            if (anchor === undefined) {
                throw new Error("Expected a visible history row before disconnect");
            }

            const reconnected = page.waitForEvent("websocket");
            for (const downstream of downstreams) {
                downstream.destroy();
            }
            await reconnected;
            await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
            await expect(latest).toBeVisible();
            await expect(surface).toContainText(anchor);
            await latest.click();
            await expect(latest).toBeHidden();
            await expect(surface).toContainText("reconnect-row-2999");
        } finally {
            for (const downstream of downstreams) {
                downstream.destroy();
            }
        }
    });
}

async function dragTerminalScrollback(page: Page, position: number): Promise<void> {
    const surface = page.getByTestId("terminal-surface");
    await surface.hover();
    const track = surface.locator(".xterm-scrollable-element .scrollbar.vertical");
    const start = await track.locator(".slider").boundingBox();
    const end = await track.boundingBox();
    if (start === null || end === null) {
        throw new Error("Expected terminal scrollback to have a scrollbar");
    }
    const x = start.x + start.width / 2;
    await page.mouse.move(x, start.y + start.height / 2);
    await page.mouse.down();
    await page.mouse.move(x, end.y + position * end.height);
    await page.mouse.up();
}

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

test("Given an existing terminal-only link, When a person opens it, Then it remains usable without computer sharing controls", async ({
    page,
}) => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    await page.goto(shared.link.href);
    await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
    // A phone spends its rows on the terminal, so the label shows only where there is room for it.
    const label = page.getByText("Shared terminal", { exact: true });
    if ((page.viewportSize()?.width ?? 0) < 640) {
        await expect(label).toBeHidden();
    } else {
        await expect(label).toBeVisible();
    }
    await expect(page.getByRole("button", { name: "Share computer" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "Your terminals" })).toHaveCount(0);
    await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
});

/** The compose box opens from the key bar and is closed until a person asks to write. */
async function openComposer(page: import("@playwright/test").Page) {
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

test("Given a shell that does not accept pasted text, When a person sends several lines from the compose box, Then each line runs only after they confirm", async ({
    page,
}) => {
    test.skip(process.platform === "win32", "sh, without bracketed paste, is the subject");
    await using shared = await startSharedTerminal(relay.origin, ["sh"]);
    await page.goto(shared.link.href);
    await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
    const composer = await openComposer(page);

    await composer.fill("echo one-$((0 + 1))\necho two-$((1 + 1))");
    await composer.press("Enter");
    const confirmation = page.getByRole("region", { name: "Confirm sending lines" });
    await expect(confirmation).toBeVisible();
    await confirmation.getByRole("button", { name: "Send 2 lines" }).click();

    await expect(page.getByTestId("terminal-surface")).toContainText("one-1");
    await expect(page.getByTestId("terminal-surface")).toContainText("two-2");
    await expect(confirmation).toBeHidden();
});

test("Given a browser that joined a terminal, When it returns home, Then it reopens the terminal and can request setup separately", async ({
    page,
}) => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    await page.goto(shared.link.href);
    await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
    await page.goto(relay.origin);
    await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
    await expect(page).toHaveURL(new URL(shared.link.pathname, relay.origin).href);
    await expect(page.getByRole("button", { name: "Copy setup prompt" })).toHaveCount(0);
    await page.getByRole("button", { name: /Switch computer/u }).click();
    await page.getByRole("menuitem", { name: "Connect another computer" }).click();
    await expect(page.getByRole("button", { name: "Copy setup prompt" })).toBeVisible();
    await page.getByRole("link", { name: "Back to your terminal" }).click();
    await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
});

test("Given a terminal at a narrow viewport, When the person names its computer and returns, Then the toolbar stays usable and remembers the name", async ({
    page,
}) => {
    await using shared = await startSharedTerminal(relay.origin, testShell.command);
    await page.setViewportSize({ width: 320, height: 760 });
    await page.goto(shared.link.href);
    await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Connect another computer" })).toHaveCount(0);
    await page.getByRole("button", { name: /Switch computer/u }).click();
    await page.getByRole("menuitem", { name: "Rename this computer" }).click();
    await page.getByRole("textbox", { name: "Computer name" }).fill("My Windows computer");
    await page.getByRole("button", { name: "Save name" }).click();
    await page.reload();
    await expect(page.getByRole("button", { name: "Switch computer, My Windows computer" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Compose", exact: true })).toBeVisible();
    const toolbar = page.getByRole("banner");
    expect(await toolbar.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    const switcher = page.getByRole("button", { name: "Switch computer, My Windows computer" });
    await switcher.focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByRole("menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(switcher).toBeFocused();
    for (const button of [switcher, page.getByRole("button", { name: "Compose", exact: true })]) {
        const bounds = await button.boundingBox();
        expect(bounds?.height).toBeGreaterThanOrEqual(44);
    }
});

test("Given two shared computers, When a person switches away and back, Then input still reaches the selected terminal", async ({
    page,
}) => {
    await using first = await startSharedTerminal(relay.origin, testShell.command);
    await using second = await startSharedTerminal(relay.origin, testShell.command);
    await page.goto(first.link.href);
    await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
    await page.goto(second.link.href);
    await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
    const firstId = first.link.pathname.split("/").at(-1);
    const secondId = second.link.pathname.split("/").at(-1);
    if (firstId === undefined || secondId === undefined) {
        throw new Error("Missing Computer address");
    }
    for (const id of [firstId, secondId, firstId]) {
        await page.getByRole("button", { name: /Switch computer/u }).click();
        await page.getByRole("menuitem", { name: `Computer ${id.slice(0, 6)}`, exact: true }).click();
        await expect(page.getByRole("toolbar", { name: "Terminal keys" })).toBeVisible();
        await expect(page).toHaveURL(new URL(`/terminal/${id}`, relay.origin).href);
        const inactive = id === firstId ? second : first;
        await inactive.waitForStatus((status) => status.viewers === 0);
    }
    const composer = await openComposer(page);
    await composer.fill(testShell.printSum("switched", 20, 22));
    await composer.press("Enter");
    await expect(page.getByTestId("terminal-surface")).toContainText("switched-42");
});
