import { type AccessTerm, ClaytonError, DEFAULT_ACCESS_TERM, managementLink } from "@clayton/client";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { ClaytonApplication } from "../clayton-application.ts";

/** The link this dialog offers. Only the latest link works; choosing another term replaces it. */
export type SharingLink =
    | { readonly kind: "creating" }
    | {
          readonly kind: "ready";
          readonly url: string;
          /** The same link, wrapped in what to paste into an AI agent's chat. */
          readonly agentInstructions: string;
          /** The link works for one device until then. */
          readonly expiresAt: number;
          /** The device that opens it keeps access until then, when the relay says so. */
          readonly accessExpiresAt: number | null;
          /** This device's own access ends first, so the new device's ends then too. */
          readonly limitedBySharer: boolean;
          readonly replacedPrevious: boolean;
      }
    | { readonly kind: "failed"; readonly message: string };

type CopyState = { readonly kind: "idle" } | { readonly kind: "copied" } | { readonly kind: "failed" };

/** Who the link is for. It changes only how the same link is presented, never the link itself. */
export type SharingRecipient = "person" | "agent";

/** What a person pastes into an AI agent's chat: where to learn the protocol, then the one-time link. */
function agentInstructions(origin: string, url: string): string {
    return [
        "Use Clayton to work on my computer.",
        `Read ${new URL("/doc/agent.md", origin).href} first. It provides the encrypted helper that opens the computer and lets you manage its terminals.`,
        "If you already saved access for this computer, load it and reconnect. Otherwise, redeem the link once with joinComputer and immediately save the returned device access with saveComputerAccess in a private directory.",
        "Reuse the saved access with loadComputerAccess and openComputer in later commands and sessions. Ask for a new invitation only if you have no usable saved access. Keep the invitation and saved access secret.",
        url,
    ].join("\n");
}

interface SharingState {
    readonly recipient: SharingRecipient;
    readonly chooseRecipient: (recipient: SharingRecipient) => void;
    readonly term: AccessTerm;
    readonly link: SharingLink;
    readonly copy: CopyState;
    /** Issues the first link. */
    readonly start: () => void;
    readonly chooseTerm: (term: AccessTerm) => void;
    readonly retry: () => void;
    readonly copyLink: () => void;
    readonly close: () => void;
}

export type SharingStore = StoreApi<SharingState>;

/**
 * Shares this computer with another device from this browser. The link carries the encryption secret in its fragment,
 * as the link this device opened did; the relay never sees it. Construction is pure; `start` issues the first link.
 */
export function createSharingStore(
    application: ClaytonApplication,
    computerId: string,
    onAccessEnded: () => void,
): SharingStore {
    const lifetime = new AbortController();
    let issuing = false;
    // The link the relay issued last, so the next one can replace it.
    let issued: { readonly linkId: string | null; readonly term: AccessTerm } | null = null;

    return createStore<SharingState>()((set, get) => {
        const issue = async () => {
            const access = application.deviceAccess.readManagement(computerId);
            if (access === null) {
                set({ link: { kind: "failed", message: "This device no longer has access, so it cannot share." } });
                return;
            }
            issuing = true;
            const term = get().term;
            const replaces = issued?.linkId ?? undefined;
            try {
                const link = await application.api.createSharingLink(
                    computerId,
                    access.deviceCredential,
                    { term, ...(replaces === undefined ? {} : { replaces }) },
                    lifetime.signal,
                );
                if (lifetime.signal.aborted) {
                    return;
                }
                const replacedPrevious = issued !== null;
                const url = managementLink(application.origin, computerId, {
                    ticket: link.ticket,
                    encryptionSecret: access.encryptionSecret,
                });
                issued = { linkId: link.linkId ?? null, term };
                set({
                    link: {
                        kind: "ready",
                        url,
                        agentInstructions: agentInstructions(application.origin, url),
                        expiresAt: link.expiresAt,
                        accessExpiresAt: link.accessExpiresAt ?? null,
                        limitedBySharer: link.accessLimitedBySharer ?? false,
                        replacedPrevious,
                    },
                    copy: { kind: "idle" },
                });
            } catch (error) {
                if (lifetime.signal.aborted) {
                    return;
                }
                if (error instanceof ClaytonError && (error.code === "access_ended" || error.code === "unauthorized")) {
                    onAccessEnded();
                    return;
                }
                set({ link: { kind: "failed", message: "Clayton could not create a sharing link." } });
                return;
            } finally {
                issuing = false;
            }
            // The person chose another term while this link was being issued.
            if (get().term !== issued?.term) {
                set({ link: { kind: "creating" } });
                await issue();
            }
        };

        return {
            recipient: "person",
            chooseRecipient: (recipient) => set({ recipient, copy: { kind: "idle" } }),
            term: DEFAULT_ACCESS_TERM,
            link: { kind: "creating" },
            copy: { kind: "idle" },
            start: () => {
                if (issued === null && !issuing) {
                    void issue();
                }
            },
            chooseTerm: (term) => {
                if (term === get().term) {
                    return;
                }
                set({ term });
                if (!issuing) {
                    set({ link: { kind: "creating" } });
                    void issue();
                }
            },
            retry: () => {
                if (!issuing) {
                    set({ link: { kind: "creating" } });
                    void issue();
                }
            },
            copyLink: () => {
                const link = get().link;
                if (link.kind !== "ready") {
                    return;
                }
                const text = get().recipient === "agent" ? link.agentInstructions : link.url;
                application.clipboard.writeText(text).then(
                    () => {
                        if (!lifetime.signal.aborted) {
                            set({ copy: { kind: "copied" } });
                        }
                    },
                    () => {
                        if (!lifetime.signal.aborted) {
                            set({ copy: { kind: "failed" } });
                        }
                    },
                );
            },
            close: () => lifetime.abort(),
        };
    });
}
