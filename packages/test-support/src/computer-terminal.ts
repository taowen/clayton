import {
    connectViewer,
    createClaytonApi,
    importTerminalKey,
    parseSharingGrant,
    sharingLink,
    type ViewerConnection,
} from "@clayton/client";

/** Opens the initial program through the real computer protocol. Returns an internal terminal grant for terminal protocol tests. */
export async function openPrimaryTerminal(invitation: URL): Promise<URL> {
    if (invitation.pathname.startsWith("/terminal/")) {
        return invitation;
    }
    const grant = parseSharingGrant(invitation.hash);
    if (grant === null) {
        throw new Error("The computer invitation is missing its grant");
    }
    const computerId = invitation.pathname.split("/").at(-1) ?? "";
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
    const api = createClaytonApi(invitation.origin, fetch);
    const device = await api.joinDevice(computerId, { ticket: grant.ticket, label: "Integration test" }, signal);
    const key = await importTerminalKey(grant.encryptionSecret, computerId);
    const opened = Promise.withResolvers<URL>();
    const abort = () => opened.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    let viewer: ViewerConnection | null = null;
    let target: string | null = null;
    let asked = false;
    const ask = () => {
        if (viewer !== null && target !== null && !asked) {
            asked = true;
            viewer.manage({ action: "open", terminalId: target });
        }
    };
    try {
        const connecting = connectViewer({
            api,
            origin: invitation.origin,
            computerId,
            key,
            deviceCredential: device.deviceCredential,
            size: { cols: 80, rows: 24 },
            passive: true,
            followProgramStatus: false,
            signal,
            onManagement: (reply) => {
                switch (reply.kind) {
                    case "management.state":
                        target = reply.state.terminals[0]?.id ?? null;
                        ask();
                        return;
                    case "management.prompt-sent":
                        return;
                    case "management.opened":
                        opened.resolve(new URL(sharingLink(invitation.origin, reply.terminalId, reply)));
                        return;
                    case "management.error":
                        opened.reject(new Error(`The computer could not open the initial terminal: ${reply.code}`));
                        return;
                    default:
                        return reply satisfies never;
                }
            },
            events: {
                onHostOffline: () => undefined,
                onSnapshot: () => undefined,
                onOutput: () => undefined,
                onResized: () => undefined,
                onExited: () => undefined,
                onProgramStatus: () => undefined,
                onClosed: (closure) => opened.reject(new Error(`Computer connection closed: ${closure.kind}`)),
            },
        }).then((connection) => {
            viewer = connection;
            ask();
        });
        const [, result] = await Promise.all([connecting, opened.promise]);
        return result;
    } finally {
        signal.removeEventListener("abort", abort);
        lifetime.abort();
    }
}
