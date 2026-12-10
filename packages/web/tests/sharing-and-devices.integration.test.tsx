import {
    ACCESS_TERMS,
    type AccessTerm,
    type ClaytonApi,
    createClaytonApi,
    generateEncryptionSecret,
    parseSharingGrant,
    sharingLink,
} from "@clayton/client";
import {
    type LocalRelay,
    runClayton,
    type StateDirectory,
    startLocalRelay,
    temporaryStateDirectory,
} from "@clayton/test-support";
import { cleanup, screen, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { renderApplication, visit } from "./infra/test-app.tsx";

let relay: LocalRelay;
let managerDirectory: StateDirectory;

beforeAll(async () => {
    relay = await startLocalRelay();
    managerDirectory = await temporaryStateDirectory();
});

afterAll(async () => {
    await runClayton(["stop"], managerDirectory.path);
    await managerDirectory[Symbol.asyncDispose]();
    await relay.close();
});

afterEach(() => {
    cleanup();
    window.localStorage.clear();
});

const signal = () => AbortSignal.timeout(10_000);

interface SharedComputer {
    readonly api: ClaytonApi;
    readonly computerId: string;
    readonly computerCredential: string;
    readonly encryptionSecret: string;
    /** A fresh link from the computer, as `clayton share` prints it. */
    readonly link: (term?: "1h" | "1d") => Promise<URL>;
}

/** A computer whose terminal is not running right now; access and devices work without it. */
async function sharedComputer(): Promise<SharedComputer> {
    visit(relay.origin);
    const api = createClaytonApi(relay.origin, (request) => fetch(request));
    const { computerId, computerCredential } = await api.createComputer(signal());
    const encryptionSecret = generateEncryptionSecret();
    return {
        api,
        computerId,
        computerCredential,
        encryptionSecret,
        link: async (term = "1d") => {
            const { ticket } = await api.createSharingLink(computerId, computerCredential, { term }, signal());
            return new URL(sharingLink(relay.origin, computerId, { ticket, encryptionSecret }));
        },
    };
}

async function openTerminalPage(computer: SharedComputer, term: "1h" | "1d" = "1d") {
    const app = renderApplication((await computer.link(term)).href);
    await screen.findByRole("heading", { name: "The terminal is not shared right now" });
    return app;
}

async function openComputerPage(term: AccessTerm = "1d") {
    const started = await runClayton(["start", "--relay", relay.origin, "--term", term], managerDirectory.path);
    expect(started.code).toBe(0);
    const link = new URL(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
    const computer = {
        api: createClaytonApi(relay.origin, fetch),
        computerId: link.pathname.split("/").at(-1) ?? "",
        encryptionSecret: parseSharingGrant(link.hash)?.encryptionSecret,
    };
    const { user } = renderApplication(link.href);
    await screen.findByRole("button", { name: "Share computer" }, { timeout: 5000 });
    return { computer, user };
}

test("Given a device with access, When the person shares the computer from the browser, Then another person can join with the link it shows", async () => {
    const { computer, user } = await openComputerPage();

    await user.click(screen.getByRole("button", { name: "Share computer" }));
    const dialog = await screen.findByRole("dialog", { name: "Share computer" });
    const field = await within(dialog).findByRole("textbox", { name: "Sharing link" });

    expect(within(dialog).getByRole("img", { name: "QR code for the sharing link" })).toBeTruthy();
    expect(within(dialog).getByText(/Anyone who opens this link can open, create, and close terminals/u)).toBeTruthy();
    const shared = new URL(field.getAttribute("value") ?? "");
    const grant = parseSharingGrant(shared.hash);
    expect(grant?.encryptionSecret).toBe(computer.encryptionSecret);
    await expect(
        computer.api.joinDevice(
            computer.computerId,
            { ticket: grant?.ticket ?? "", label: "iPhone · Safari" },
            signal(),
        ),
    ).resolves.toMatchObject({ deviceId: expect.any(String) });
});

test("Given a sharing dialog, When the person chooses another term, Then only the new link works", async () => {
    const { computer, user } = await openComputerPage();
    await user.click(screen.getByRole("button", { name: "Share computer" }));
    const dialog = await screen.findByRole("dialog", { name: "Share computer" });
    const first = (await within(dialog).findByRole("textbox", { name: "Sharing link" })).getAttribute("value") ?? "";

    await user.click(within(dialog).getByRole("radio", { name: "1 hour" }));

    await within(dialog).findByText(/The previous link no longer works/u);
    const second = within(dialog).getByRole("textbox", { name: "Sharing link" }).getAttribute("value") ?? "";
    const ticketOf = (url: string) => parseSharingGrant(new URL(url).hash)?.ticket ?? "";
    await expect(
        computer.api.joinDevice(computer.computerId, { ticket: ticketOf(first) }, signal()),
    ).rejects.toMatchObject({ code: "sharing_link_invalid" });
    await expect(
        computer.api.joinDevice(computer.computerId, { ticket: ticketOf(second) }, signal()),
    ).resolves.toMatchObject({ deviceId: expect.any(String) });
});

test("Given a browser with 30-day access, When it shares the computer for seven days, Then the new device receives seven days", async () => {
    const { computer, user } = await openComputerPage("30d");
    await user.click(screen.getByRole("button", { name: "Share computer" }));
    const dialog = await screen.findByRole("dialog", { name: "Share computer" });
    await within(dialog).findByRole("textbox", { name: "Sharing link" });
    await user.click(within(dialog).getByRole("radio", { name: "7 days" }));
    await within(dialog).findByText(/The previous link no longer works/u);

    const url = within(dialog).getByRole("textbox", { name: "Sharing link" }).getAttribute("value") ?? "";
    const grant = parseSharingGrant(new URL(url).hash);
    const joined = await computer.api.joinDevice(computer.computerId, { ticket: grant?.ticket ?? "" }, signal());
    const devices = await computer.api.listDevices(computer.computerId, joined.deviceCredential, signal());
    const device = devices.find(({ current }) => current);
    if (device === undefined) {
        throw new Error("The relay did not list the newly joined device.");
    }
    // The invitation can only be redeemed within ten minutes of issuance.
    const accessDays = Math.ceil((joined.accessExpiresAt - device.joinedAt) / (ACCESS_TERMS["1d"] * 1000));
    expect(accessDays).toBe(7);
});

test("Given another device with access, When the person disconnects it from Devices, Then it loses access", async () => {
    const computer = await sharedComputer();
    const other = await computer.api.joinDevice(
        computer.computerId,
        { ticket: parseSharingGrant((await computer.link()).hash)?.ticket ?? "", label: "iPhone · Safari" },
        signal(),
    );
    const { user } = await openTerminalPage(computer);

    await user.click(screen.getByRole("button", { name: /Switch computer/u }));
    await user.click(screen.getByRole("menuitem", { name: "Devices with access" }));
    const dialog = await screen.findByRole("dialog", { name: "Devices with access" });
    const row = await within(dialog).findByRole("listitem", { name: "iPhone · Safari" });
    expect(within(row).getByText("Added from the computer")).toBeTruthy();
    expect(within(dialog).getByText("This device")).toBeTruthy();
    await user.click(within(row).getByRole("button", { name: "Disconnect" }));
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));

    expect(await within(dialog).findByText("iPhone · Safari can no longer use this terminal.")).toBeTruthy();
    await expect(
        computer.api.createConnectionTicket(computer.computerId, other.deviceCredential, signal()),
    ).rejects.toMatchObject({ code: "access_ended" });
});

test("Given a device with access, When the person leaves from Devices, Then the page says its access has ended", async () => {
    const computer = await sharedComputer();
    const { user } = await openTerminalPage(computer);

    await user.click(screen.getByRole("button", { name: /Switch computer/u }));
    await user.click(screen.getByRole("menuitem", { name: "Devices with access" }));
    const dialog = await screen.findByRole("dialog", { name: "Devices with access" });
    await user.click(await within(dialog).findByRole("button", { name: "Leave" }));
    await user.click(within(dialog).getByRole("button", { name: "Leave" }));

    expect(await screen.findByRole("heading", { name: "This device's access has ended" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Share" })).toBeNull();
});

test("Given a device whose access ends within the hour, When it opens the terminal, Then the page says when access ends", async () => {
    const computer = await sharedComputer();

    await openTerminalPage(computer, "1h");

    expect(screen.getByText(/Access on this device ends .+ ask for a new link/u).getAttribute("role")).toBe("status");
});

test("Given a device with a day of access, When it opens the terminal, Then the page does not warn about access ending", async () => {
    const computer = await sharedComputer();

    await openTerminalPage(computer, "1d");

    expect(screen.queryByText(/Access on this device ends/u)).toBeNull();
});

test("Given a sharing dialog, When the person shares with an AI agent, Then it shows instructions with the agent guide and the same one-time link", async () => {
    const { user } = await openComputerPage();
    await user.click(screen.getByRole("button", { name: "Share computer" }));
    const dialog = await screen.findByRole("dialog", { name: "Share computer" });
    const link = (await within(dialog).findByRole("textbox", { name: "Sharing link" })).getAttribute("value") ?? "";

    await user.click(within(dialog).getByRole("radio", { name: "An AI agent" }));

    const instructions = within(dialog).getByRole("textbox", { name: /Instructions for the agent/u });
    const text = instructions.textContent ?? "";
    expect(text).toContain(`${relay.origin}/doc/agent.md`);
    expect(text).toContain("saveComputerAccess");
    expect(text).toContain("loadComputerAccess and openComputer in later commands and sessions");
    expect(text.split("\n").at(-1)).toBe(link);
    expect(within(dialog).queryByRole("img", { name: "QR code for the sharing link" })).toBeNull();
    await user.click(within(dialog).getByRole("radio", { name: "A person" }));
    expect(within(dialog).getByRole("textbox", { name: "Sharing link" }).getAttribute("value")).toBe(link);
});

test("Given a shared workspace without terminals, When a device is disconnected from the computer menu, Then its computer access ends", async () => {
    const { computer, user } = await openComputerPage();
    await user.click(screen.getByRole("button", { name: "Share computer" }));
    const sharing = screen.getByRole("dialog", { name: "Share computer" });
    const field = await within(sharing).findByRole("textbox", { name: "Sharing link" });
    const grant = parseSharingGrant(new URL(field.getAttribute("value") ?? "").hash);
    const guest = await computer.api.joinDevice(
        computer.computerId,
        { ticket: grant?.ticket ?? "", label: "Guest browser" },
        signal(),
    );
    await user.keyboard("{Escape}");

    await user.click(screen.getByRole("button", { name: /Switch computer/u }));
    await user.click(screen.getByRole("menuitem", { name: "Devices with access" }));
    const dialog = await screen.findByRole("dialog", { name: "Devices with access" });
    const row = await within(dialog).findByRole("listitem", { name: "Guest browser" });
    await user.click(within(row).getByRole("button", { name: "Disconnect" }));
    await user.click(within(dialog).getByRole("button", { name: "Disconnect" }));
    expect(await within(dialog).findByText("Guest browser can no longer access this computer workspace.")).toBeTruthy();
    await expect(
        computer.api.createConnectionTicket(computer.computerId, guest.deviceCredential, signal()),
    ).rejects.toMatchObject({ code: "access_ended" });

    const own = await within(dialog).findByText("This device");
    expect(own).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Leave" }));
    await user.click(within(dialog).getByRole("button", { name: "Leave" }));
    expect(await screen.findByText("Computer access has ended. Open a new link from the host.")).toBeTruthy();
});

test("Given two connected computers, When the person names and switches workspaces, Then the menu opens each computer by its saved name", async () => {
    const { user } = await openComputerPage();
    await user.click(screen.getByRole("button", { name: /Switch computer/u }));
    await user.click(screen.getByRole("menuitem", { name: "Rename this computer" }));
    const rename = screen.getByRole("dialog", { name: "Name this computer" });
    const field = within(rename).getByRole("textbox");
    await user.clear(field);
    await user.type(field, "Office computer");
    await user.click(within(rename).getByRole("button", { name: "Save name" }));
    expect(screen.getByRole("button", { name: "Switch computer, Office computer" })).toBeTruthy();
    cleanup();

    await using secondDirectory = await temporaryStateDirectory();
    try {
        const started = await runClayton(["start", "--relay", relay.origin], secondDirectory.path);
        expect(started.code).toBe(0);
        const second = renderApplication(started.stdout.match(/https?:\/\/\S+\/computer\/\S+#\S+/u)?.[0] ?? "");
        const secondComputer = await screen.findByRole("button", { name: /Switch computer/u });
        const secondName = secondComputer.textContent?.trim() ?? "";
        await second.user.click(secondComputer);
        expect(screen.getByRole("menuitem", { name: "Connect another computer" })).toBeTruthy();
        await second.user.click(screen.getByRole("menuitem", { name: "Office computer" }));
        const office = await screen.findByRole("button", { name: "Switch computer, Office computer" });
        await second.user.click(office);
        await second.user.click(screen.getByRole("menuitem", { name: secondName }));
        expect(await screen.findByRole("button", { name: `Switch computer, ${secondName}` })).toBeTruthy();
    } finally {
        cleanup();
        await runClayton(["stop"], secondDirectory.path);
    }
});
