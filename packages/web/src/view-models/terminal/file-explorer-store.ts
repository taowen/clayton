import { ClaytonError, type DirectoryListing, type FileClient, type FileTarget } from "@clayton/client";
import { createStore, type StoreApi } from "zustand/vanilla";
import { readBrowserFile, saveBrowserFile } from "../../services/browser-files.ts";
import type { Clipboard } from "../../services/clipboard.ts";

type FolderState =
    | { readonly kind: "loading" }
    | { readonly kind: "unsupported" }
    | { readonly kind: "ready"; readonly listing: DirectoryListing }
    | { readonly kind: "more"; readonly listing: DirectoryListing }
    | { readonly kind: "failed"; readonly message: string };
type FileOperation =
    | { readonly kind: "idle"; readonly notice: string }
    | { readonly kind: "failed"; readonly message: string }
    | { readonly kind: "running"; readonly name: string; readonly done: number; readonly total: number };
interface ExplorerState {
    readonly folder: FolderState;
    readonly path: string;
    readonly operation: FileOperation;
    readonly revealedName: string | null;
    readonly open: () => void;
    readonly reveal: (path: string) => void;
    readonly navigate: (path: string) => void;
    readonly refresh: () => void;
    readonly loadMore: () => void;
    readonly upload: (files: readonly File[]) => void;
    readonly download: (path: string, name: string) => void;
    readonly copyPath: (path: string) => void;
    readonly cancel: () => void;
    readonly close: () => void;
}
export type FileExplorerStore = StoreApi<ExplorerState>;
const problem = (cause: unknown) =>
    cause instanceof ClaytonError ? cause.message : "The file operation could not be completed. Try again.";

/** Owns directory navigation and transfers; none of its actions sends terminal input. */
export function createFileExplorerStore(
    getClient: () => FileClient | null,
    clipboard: Clipboard,
    target?: Extract<FileTarget, { readonly profileId: string }>,
): FileExplorerStore {
    let lifetime: AbortController | null = null;
    let active: AbortController | null = null;
    let copying: AbortController | null = null;
    const client = () => {
        const current = getClient();
        if (current === null) {
            throw new ClaytonError("file_connection_closed", "The file connection closed. Reconnect and try again.");
        }
        return current;
    };
    return createStore<ExplorerState>()((set, get) => {
        const navigate = async (path: string, revealedName: string | null = null) => {
            if (lifetime === null) {
                return;
            }
            copying?.abort();
            active?.abort();
            const controller = new AbortController();
            active = controller;
            const signal = AbortSignal.any([controller.signal, lifetime.signal, AbortSignal.timeout(30_000)]);
            set({ path, revealedName, folder: { kind: "loading" } });
            try {
                const listing = await client().list(path, signal, 0, target);
                if (!signal.aborted) {
                    set({ path: listing.path, folder: { kind: "ready", listing } });
                }
            } catch (cause) {
                if (!controller.signal.aborted && lifetime !== null && !lifetime.signal.aborted) {
                    set({ folder: { kind: "failed", message: problem(cause) } });
                }
            } finally {
                if (active === controller) {
                    active = null;
                }
            }
        };
        const transfer = async (
            name: string,
            operation: (signal: AbortSignal, progress: (done: number, total: number) => void) => Promise<string>,
        ) => {
            if (lifetime === null || get().operation.kind === "running") {
                return;
            }
            copying?.abort();
            active?.abort();
            const controller = new AbortController();
            active = controller;
            const signal = AbortSignal.any([controller.signal, lifetime.signal, AbortSignal.timeout(120_000)]);
            set({ operation: { kind: "running", name, done: 0, total: 0 } });
            try {
                const notice = await operation(signal, (done, total) => {
                    if (!signal.aborted) {
                        set({ operation: { kind: "running", name, done, total } });
                    }
                });
                signal.throwIfAborted();
                set({ operation: { kind: "idle", notice } });
                await navigate(get().path);
            } catch (cause) {
                if (!controller.signal.aborted && lifetime !== null && !lifetime.signal.aborted) {
                    set({ operation: { kind: "failed", message: problem(cause) } });
                }
            } finally {
                if (active === controller) {
                    active = null;
                    if (lifetime !== null && !lifetime.signal.aborted) {
                        await navigate(get().path);
                    }
                }
            }
        };
        return {
            folder: { kind: "loading" },
            path: target === undefined ? (getClient()?.root() ?? "") : target.kind === "android" ? "/sdcard" : "/",
            revealedName: null,
            operation: { kind: "idle", notice: "" },
            open: () => {
                lifetime?.abort();
                lifetime = new AbortController();
                if (getClient()?.root() == null) {
                    set({ folder: { kind: "unsupported" } });
                } else {
                    void navigate(get().path || getClient()?.root() || "");
                }
            },
            reveal: (path) => {
                if (get().operation.kind === "running") {
                    return;
                }
                const index = path.lastIndexOf("/");
                const name = path.slice(index + 1);
                const parent = path.slice(0, index + 1);
                if (name !== "" && parent !== "") {
                    void navigate(parent, name);
                }
            },
            navigate: (path) => {
                if (get().operation.kind !== "running") {
                    void navigate(path);
                }
            },
            refresh: () => {
                if (get().operation.kind !== "running") {
                    void navigate(get().path);
                }
            },
            loadMore: () => {
                const folder = get().folder;
                if (
                    folder.kind !== "ready" ||
                    folder.listing.next === null ||
                    lifetime === null ||
                    get().operation.kind === "running"
                ) {
                    return;
                }
                active?.abort();
                const controller = new AbortController();
                active = controller;
                const signal = AbortSignal.any([controller.signal, lifetime.signal, AbortSignal.timeout(30_000)]);
                const offset = folder.listing.next;
                set({ folder: { kind: "more", listing: folder.listing } });
                void Promise.resolve()
                    .then(() => client().list(folder.listing.path, signal, offset, target))
                    .then((listing) => {
                        if (!signal.aborted) {
                            set({
                                folder: {
                                    kind: "ready",
                                    listing: { ...listing, entries: [...folder.listing.entries, ...listing.entries] },
                                },
                            });
                        }
                    })
                    .catch((cause: unknown) => {
                        if (!controller.signal.aborted && lifetime !== null && !lifetime.signal.aborted) {
                            set({
                                folder: { kind: "ready", listing: folder.listing },
                                operation: { kind: "failed", message: problem(cause) },
                            });
                        }
                    })
                    .finally(() => {
                        if (active === controller) {
                            active = null;
                        }
                    });
            },
            upload: (files) => {
                if (files.length === 0 || get().folder.kind !== "ready") {
                    return;
                }
                const directory = get().path;
                void transfer(
                    files.length === 1 ? (files[0]?.name ?? "Uploading") : `Uploading ${files.length} files`,
                    async (signal, progress) => {
                        const total = files.reduce((sum, file) => sum + file.size, 0);
                        let completed = 0;
                        for (const file of files) {
                            const bytes = await readBrowserFile(file, signal);
                            await client().upload(
                                directory,
                                file.name,
                                bytes,
                                signal,
                                (done) => progress(completed + done, total),
                                target === undefined ? undefined : { target },
                            );
                            completed += file.size;
                        }
                        return files.length === 1
                            ? `Uploaded ${files[0]?.name ?? "file"}`
                            : `Uploaded ${files.length} files`;
                    },
                );
            },
            download: (path, name) => {
                void transfer(`Downloading ${name}`, async (signal, progress) => {
                    const file = await client().download(path, signal, progress, target);
                    signal.throwIfAborted();
                    saveBrowserFile(file);
                    return `Downloaded ${name}`;
                });
            },
            copyPath: (path) => {
                if (lifetime === null || get().operation.kind === "running") {
                    return;
                }
                copying?.abort();
                const operation = new AbortController();
                copying = operation;
                const finish = (result: FileOperation) => {
                    if (!operation.signal.aborted) {
                        set({ operation: result });
                        operation.abort();
                    }
                };
                const failed: FileOperation = { kind: "failed", message: `Could not copy. Full path: ${path}` };
                const timer = setTimeout(() => finish(failed), 5000);
                operation.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
                try {
                    void clipboard.writeText(path).then(
                        () => finish({ kind: "idle", notice: "Path copied" }),
                        () => finish(failed),
                    );
                } catch {
                    finish(failed);
                }
            },
            cancel: () => {
                active?.abort();
                set({ operation: { kind: "idle", notice: "Transfer cancelled" } });
            },
            close: () => {
                copying?.abort();
                copying = null;
                active?.abort();
                lifetime?.abort();
                active = null;
                lifetime = null;
            },
        };
    });
}
