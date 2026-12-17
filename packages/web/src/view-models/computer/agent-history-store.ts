import type { NativeChatOlderPageResult } from "virtual:clayton-orca-markdown";
import type { FileClient, FileSearchEntry } from "@clayton/client";
import { createStore } from "zustand/vanilla";
import { type AgentCatalog, readAgentCatalog } from "./agent-catalog-store.ts";
import { type HistoryAgent, type HistoryAgentId, historyAgents, selectHistoryReader } from "./history-agents.ts";
import { readHistoryImage } from "./history-image.ts";
import { previousHistoryOffset, readHistoryWindow } from "./history-pagination.ts";
import { groupSessions, type HistorySession, sameTranscriptPath, sessionDetails } from "./history-session.ts";
import { lastDialogueId, type TranscriptRow } from "./transcript.ts";

const sessionBatch = 24;

type OlderHistory =
    | { readonly kind: "idle" }
    | { readonly kind: "loading" }
    | { readonly kind: "failed"; readonly message: string };

interface HistoryCursor {
    readonly offset: number;
    readonly identity: string;
    readonly modified: number;
}

interface SessionList {
    readonly kind: "sessions";
    readonly entries: readonly FileSearchEntry[];
    readonly sessions: readonly HistorySession[];
    readonly groups: ReturnType<typeof groupSessions>;
    readonly truncated: boolean;
    readonly pendingTitles: ReadonlySet<string>;
}

type HistoryPhase =
    | { readonly kind: "unsupported" }
    | { readonly kind: "loading" }
    | SessionList
    | {
          readonly kind: "conversation";
          readonly session: HistorySession;
          readonly rows: readonly TranscriptRow[];
          readonly offset: number;
          readonly older: OlderHistory;
          readonly generation: number;
          readonly following: boolean;
          readonly problem: string | null;
      }
    | { readonly kind: "failed"; readonly message: string };

interface State {
    readonly readImage: (path: string, signal: AbortSignal) => Promise<Blob>;
    readonly copyText: (text: string) => Promise<void>;
    readonly agentLabel: string;
    readonly phase: HistoryPhase;
    readonly replaceFiles: (files: FileClient) => void;
    readonly back: () => void;
    readonly open: () => void;
    readonly openSession: (session: HistorySession) => void;
    readonly openTranscript: (options: {
        readonly path: string;
        readonly project: string | null;
        readonly title: string;
        readonly sessionId?: string;
    }) => void;
    readonly loadMoreSessions: () => void;
    readonly loadOlder: () => Promise<NativeChatOlderPageResult>;
    readonly close: () => void;
}

export type AgentHistoryStore = ReturnType<typeof createAgentHistoryStore>;

export function createAgentHistoryStore(
    files: FileClient,
    agentId: HistoryAgentId,
    copyText: State["copyText"],
    initial?: AgentCatalog,
) {
    const agent: HistoryAgent = historyAgents[agentId];
    let pending: AbortController | null = null;
    let watching: AbortController | null = null;
    let titles: AbortController | null = null;
    let generation = 0;
    let liveCursor: HistoryCursor | null = null;
    let listing: SessionList | null = null;
    let initialCatalog = initial;
    return createStore<State>()((set, get) => {
        const stopFollowing = () => {
            watching?.abort();
            watching = null;
        };
        const stopRequest = () => {
            pending?.abort();
            pending = null;
        };
        const stopConversation = () => {
            liveCursor = null;
            stopRequest();
            stopFollowing();
        };
        const stopTitles = () => {
            titles?.abort();
            titles = null;
        };
        const close = () => {
            stopConversation();
            stopTitles();
        };
        const begin = () => {
            stopRequest();
            pending = new AbortController();
            return pending.signal;
        };
        const publishTitle = (session: HistorySession) => {
            if (listing === null || !listing.pendingTitles.has(session.path)) {
                return;
            }
            const sessions = listing.sessions.map((item) => (item.path === session.path ? session : item));
            const pendingTitles = new Set(listing.pendingTitles);
            pendingTitles.delete(session.path);
            listing = { ...listing, sessions, groups: groupSessions(sessions), pendingTitles };
            const phase = get().phase;
            if (phase.kind === "sessions") {
                set({ phase: listing });
            } else if (phase.kind === "conversation" && phase.session.path === session.path) {
                set({ phase: { ...phase, session } });
            }
        };
        const readSessionTitles = async (list: SessionList, signal: AbortSignal) => {
            if ("paged" in agent) {
                return;
            }
            const { metadata, enrichTitle } = agent;
            const entries = list.sessions.filter((session) => list.pendingTitles.has(session.path));
            for (let index = 0; index < entries.length && !signal.aborted; index += 3) {
                await Promise.all(
                    entries.slice(index, index + 3).map(async (entry) => {
                        const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
                        const head = await files
                            .readRange(entry.path, 0, deadline)
                            .then(({ bytes }) => new TextDecoder().decode(bytes))
                            .catch(() => "");
                        if (signal.aborted) {
                            return;
                        }
                        const session =
                            enrichTitle === undefined
                                ? sessionDetails(metadata, entry, head)
                                : await enrichTitle(entry, head, signal).catch(() => entry);
                        if (!signal.aborted) {
                            publishTitle(session);
                        }
                    }),
                );
            }
        };
        const showSessionBatch = (list: SessionList) => {
            if ("paged" in agent) {
                return;
            }
            const { metadata } = agent;
            stopTitles();
            const entries = list.entries.slice(list.sessions.length, list.sessions.length + sessionBatch);
            const sessions = [...list.sessions, ...entries.map((entry) => sessionDetails(metadata, entry, ""))];
            const pendingTitles = new Set([...list.pendingTitles, ...entries.map(({ path }) => path)]);
            listing = { ...list, sessions, groups: groupSessions(sessions), pendingTitles };
            set({ phase: listing });
            if (pendingTitles.size > 0) {
                titles = new AbortController();
                void readSessionTitles(listing, titles.signal);
            }
        };
        const open = () => {
            close();
            const home = files.home();
            if (home === null) {
                set({ phase: { kind: "unsupported" } });
                return;
            }
            listing = null;
            const signal = begin();
            set({ phase: { kind: "loading" } });
            const catalog = initialCatalog;
            initialCatalog = undefined;
            void (catalog === undefined ? readAgentCatalog(files, home, agent, signal) : Promise.resolve(catalog)).then(
                (result) => {
                    if (signal.aborted) {
                        return;
                    }
                    if (result === null) {
                        set({ phase: { kind: "unsupported" } });
                    } else if (result.kind === "paged") {
                        listing = {
                            kind: "sessions",
                            entries: result.sessions,
                            sessions: result.sessions,
                            groups: groupSessions(result.sessions),
                            truncated: result.truncated,
                            pendingTitles: new Set(),
                        };
                        set({ phase: listing });
                    } else {
                        showSessionBatch({
                            kind: "sessions",
                            entries: result.entries,
                            sessions: [],
                            groups: [],
                            truncated: result.truncated,
                            pendingTitles: new Set(),
                        });
                    }
                },
                () => {
                    if (!signal.aborted) {
                        set({ phase: { kind: "failed", message: "Could not list saved sessions." } });
                    }
                },
            );
        };
        const loadMoreSessions = () => {
            const phase = get().phase;
            if (phase.kind === "sessions" && phase.sessions.length < phase.entries.length) {
                showSessionBatch(phase);
            }
        };
        const openSession = async (session: HistorySession, resume: HistoryCursor | null = null) => {
            stopRequest();
            stopConversation();
            liveCursor = resume;
            const controller = new AbortController();
            watching = controller;
            const { signal } = controller;
            const reader = selectHistoryReader(agent);
            if (reader.kind === "page") {
                set({ phase: { kind: "loading" } });
                try {
                    const {
                        rows,
                        offset,
                        session: parsedSession,
                    } = await reader.readPage(files, session, Number.MAX_SAFE_INTEGER, signal);
                    if (!signal.aborted) {
                        set({
                            phase: {
                                kind: "conversation",
                                session: parsedSession ?? session,
                                rows,
                                offset,
                                older: { kind: "idle" },
                                generation: ++generation,
                                following: false,
                                problem: null,
                            },
                        });
                    }
                } catch {
                    if (!signal.aborted) {
                        set({ phase: { kind: "failed", message: "Could not read the saved conversation." } });
                    }
                }
                return;
            }
            const { decode } = reader;
            let dirty = false;
            let draining = false;
            let following = false;
            const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
            const snapshot = async () => {
                const page = await files.readTail(session.path, undefined, true, signal);
                const count = following ? page.bytes.lastIndexOf(10) + 1 : page.bytes.length;
                let rows = await decode(text(page.bytes.subarray(0, count)), page.offset, signal);
                let offset = previousHistoryOffset(page);
                if (lastDialogueId(rows) === undefined && offset > 0) {
                    const earlier = await readHistoryWindow(files, decode, session.path, offset, signal, true);
                    offset = earlier.offset;
                    rows = [...earlier.rows, ...rows];
                }
                if (!signal.aborted) {
                    stopRequest();
                    liveCursor = { offset: page.offset + count, identity: page.identity, modified: page.modified };
                    set({
                        phase: {
                            kind: "conversation",
                            session:
                                listing?.sessions.find(({ path }) => sameTranscriptPath(path, session.path)) ?? session,
                            rows,
                            offset,
                            older: { kind: "idle" },
                            generation: ++generation,
                            following,
                            problem: null,
                        },
                    });
                }
            };
            const drain = async () => {
                if (draining || liveCursor === null || signal.aborted) {
                    return;
                }
                draining = true;
                try {
                    while (dirty && liveCursor !== null && !signal.aborted) {
                        dirty = false;
                        const before: HistoryCursor = liveCursor;
                        const page = await files.readRange(session.path, before.offset, signal);
                        if (signal.aborted) {
                            return;
                        }
                        if (
                            page.identity === before.identity &&
                            page.size === before.offset &&
                            page.modified === before.modified
                        ) {
                            continue;
                        }
                        if (
                            page.identity !== before.identity ||
                            page.size <= before.offset ||
                            (page.bytes.lastIndexOf(10) < 0 && page.size > page.offset + page.bytes.length)
                        ) {
                            await snapshot();
                            continue;
                        }
                        const count = page.bytes.lastIndexOf(10) + 1;
                        const rows = await decode(text(page.bytes.subarray(0, count)), page.offset, signal);
                        if (signal.aborted) {
                            return;
                        }
                        liveCursor = { offset: page.offset + count, identity: page.identity, modified: page.modified };
                        const phase = get().phase;
                        if (phase.kind === "conversation") {
                            set({ phase: { ...phase, rows: [...phase.rows, ...rows], problem: null } });
                        }
                        dirty ||= page.size > page.offset + page.bytes.length;
                    }
                } catch {
                    const phase = get().phase;
                    if (!signal.aborted && phase.kind === "conversation") {
                        set({ phase: { ...phase, problem: "Waiting for the saved conversation file." } });
                    }
                } finally {
                    draining = false;
                }
            };
            if (resume === null) {
                set({ phase: { kind: "loading" } });
            }
            try {
                if (files.canWatch()) {
                    await files
                        .watch(session.path, signal, (state) => {
                            if (state === "ended") {
                                following = false;
                                const phase = get().phase;
                                if (phase.kind === "conversation") {
                                    set({
                                        phase: {
                                            ...phase,
                                            following,
                                            problem: "Live updates stopped. Reopen this session to retry.",
                                        },
                                    });
                                }
                                return;
                            }
                            dirty = true;
                            void drain();
                        })
                        .then(
                            () => {
                                following = true;
                            },
                            () => undefined,
                        );
                }
                if (!signal.aborted) {
                    const phase = get().phase;
                    if (resume !== null && following && phase.kind === "conversation") {
                        set({
                            phase: {
                                ...phase,
                                older: phase.older.kind === "loading" ? { kind: "idle" } : phase.older,
                                following,
                                problem: null,
                            },
                        });
                        dirty = true;
                    } else {
                        await snapshot();
                    }
                    void drain();
                }
            } catch {
                if (!signal.aborted) {
                    stopFollowing();
                    set({ phase: { kind: "failed", message: "Could not read the saved conversation." } });
                }
            }
        };
        const loadOlder = async (): Promise<NativeChatOlderPageResult> => {
            const phase = get().phase;
            if (phase.kind !== "conversation" || phase.older.kind === "loading") {
                return "superseded";
            }
            if (phase.offset === 0) {
                return "exhausted";
            }
            const signal = begin();
            set({ phase: { ...phase, older: { kind: "loading" } } });
            const reader = selectHistoryReader(agent);
            let before = phase.offset;
            const seen = new Set([before]);
            try {
                while (!signal.aborted) {
                    const { rows, offset } =
                        reader.kind === "page"
                            ? await reader.readPage(files, phase.session, before, signal)
                            : await readHistoryWindow(files, reader.decode, phase.session.path, before, signal);
                    const current = get().phase;
                    if (signal.aborted || current.kind !== "conversation") {
                        return "superseded";
                    }
                    if (seen.has(offset) || (reader.kind === "window" && offset > before)) {
                        set({
                            phase: {
                                ...current,
                                older: { kind: "failed", message: "Could not find more messages. Try again." },
                            },
                        });
                        return "unchanged";
                    }
                    const foundDialogue = lastDialogueId(rows) !== undefined;
                    const finished = foundDialogue || offset === 0;
                    set({
                        phase: {
                            ...current,
                            rows: rows.length === 0 ? current.rows : [...rows, ...current.rows],
                            offset,
                            older: { kind: finished ? "idle" : "loading" },
                        },
                    });
                    if (finished) {
                        return offset === 0 ? "exhausted" : "applied";
                    }
                    seen.add(offset);
                    before = offset;
                }
            } catch {
                const current = get().phase;
                if (!signal.aborted && current.kind === "conversation") {
                    set({
                        phase: {
                            ...current,
                            older: { kind: "failed", message: "Could not read older messages. Try again." },
                        },
                    });
                    return "failed";
                }
            } finally {
                if (pending?.signal === signal) {
                    pending = null;
                }
            }
            return "superseded";
        };
        return {
            replaceFiles: (current) => {
                if (files === current) {
                    return;
                }
                files = current;
                const phase = get().phase;
                if (phase.kind === "conversation") {
                    if (liveCursor !== null) {
                        void openSession(phase.session, liveCursor);
                    } else if (phase.older.kind === "loading") {
                        stopRequest();
                        set({ phase: { ...phase, older: { kind: "idle" } } });
                    }
                }
            },
            copyText,
            readImage: (path, signal) => readHistoryImage(files, path, signal),
            agentLabel: agent.label,
            phase: { kind: "loading" },
            back: () => {
                stopConversation();
                if (listing === null) {
                    open();
                } else {
                    set({ phase: listing });
                }
            },
            open,
            loadMoreSessions,
            openSession: (session) => void openSession(session),
            openTranscript: ({ path, project, title, sessionId }) => {
                const existing = listing?.sessions.find((entry) => sameTranscriptPath(entry.path, path));
                const name = path.split(/[\\/]/u).at(-1) ?? path;
                const session: HistorySession = existing ?? {
                    name,
                    path,
                    modified: Date.now(),
                    project,
                    title: title.trim().replace(/\s+/gu, " ").slice(0, 120) || `${agent.label} session`,
                    ...(sessionId === undefined ? {} : { sessionId }),
                };
                void openSession(session);
            },
            loadOlder,
            close,
        };
    });
}
