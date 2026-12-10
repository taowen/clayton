import * as v from "valibot";
import { decodeBase64Url, encodeBase64Url } from "./encoding.ts";
import { ClaytonCancellationError, ClaytonError, ClaytonTimeoutError } from "./errors.ts";
import {
    type DirectoryListing,
    type ExecutableQuery,
    FILE_CHUNK_BYTES,
    type FileChange,
    type FileReply,
    type FileRequest,
    type FileResult,
    type FileSearchEntry,
    type FileTarget,
    fileRequestSchema,
    MAX_FILE_BYTES,
    type SqliteRows,
    type SqliteSelect,
    TARGET_FILE_REQUEST_TIMEOUT_MILLISECONDS,
} from "./files.ts";
import { generateIdentifier } from "./identifiers.ts";
import type { ManagementState } from "./terminal-management.ts";

export interface FilePage {
    readonly offset: number;
    readonly bytes: Uint8Array;
    readonly size: number;
    readonly modified: number;
    readonly identity: string;
}

export interface FileClient {
    readonly runJsonScript: (script: string, input: unknown, signal: AbortSignal) => Promise<unknown>;
    readonly streamScreen: (
        display: number,
        append: (bytes: Uint8Array, restart: boolean) => Promise<void>,
        signal: AbortSignal,
    ) => Promise<void>;
    readonly watch: (
        path: string,
        signal: AbortSignal,
        onChange: (state: FileChange["state"]) => void,
    ) => Promise<void>;
    readonly canWatch: () => boolean;
    readonly canSnapshotSqlite: () => boolean;
    readonly snapshotSqlite: (path: string, signal: AbortSignal) => Promise<Uint8Array>;
    readonly canReadSqlite: () => boolean;
    readonly selectSqlite: (path: string, query: SqliteSelect, signal: AbortSignal) => Promise<SqliteRows>;
    readonly readRange: (path: string, offset: number, signal: AbortSignal) => Promise<FilePage>;
    readonly home: () => string | null;
    readonly search: (
        query: Omit<Extract<FileRequest, { operation: "search" }>, "operation">,
        signal: AbortSignal,
    ) => Promise<{ readonly entries: readonly FileSearchEntry[]; readonly truncated: boolean }>;
    readonly readTail: (
        path: string,
        before: number | undefined,
        lineAligned: boolean,
        signal: AbortSignal,
    ) => Promise<FilePage>;
    readonly probeExecutables: (
        queries: readonly ExecutableQuery[],
        signal: AbortSignal,
    ) => Promise<readonly boolean[]>;
    readonly root: () => string | null;
    readonly list: (
        path: string,
        signal: AbortSignal,
        offset?: number,
        target?: FileTarget,
    ) => Promise<DirectoryListing>;
    readonly upload: (
        directory: string,
        name: string,
        bytes: Uint8Array,
        signal: AbortSignal,
        progress: (bytes: number) => void,
        options?: { readonly replace?: boolean; readonly target?: FileTarget },
    ) => Promise<string>;
    readonly download: (
        path: string,
        signal: AbortSignal,
        progress: (bytes: number, total: number) => void,
        target?: FileTarget,
    ) => Promise<{ readonly name: string; readonly bytes: Uint8Array }>;
}
function checkAbort(signal: AbortSignal): void {
    if (!signal.aborted) {
        return;
    }
    const reason: unknown = signal.reason;
    if (typeof reason === "object" && reason !== null && Reflect.get(reason, "name") === "TimeoutError") {
        throw new ClaytonTimeoutError("file transfer");
    }
    throw new ClaytonCancellationError({ cause: reason });
}
async function digest(bytes: Uint8Array): Promise<string> {
    // Node Buffer.slice() keeps the original backing buffer, including bytes outside the file.
    const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export function createFileClient(send: (requestId: string, request: FileRequest) => void) {
    let capability:
        | { readonly kind: "unavailable" }
        | { readonly kind: "ready"; readonly root: string }
        | {
              readonly kind: "management";
              readonly executableProbe: boolean;
              readonly watching: boolean;
              readonly sqliteSnapshot: boolean;
              readonly sqliteReading: boolean;
              readonly screens: boolean;
              readonly screenRecovery: boolean;
              readonly jsonScript: boolean;
              readonly targetedTransfers: boolean;
              readonly targetBrowsing: boolean;
              readonly home: string | null;
              readonly root: string | null;
          }
        | { readonly kind: "closed" } = { kind: "unavailable" };
    const watchers = new Map<
        string,
        { readonly notify: (state: FileChange["state"]) => void; readonly close: () => void }
    >();
    const pending = new Map<
        string,
        { readonly resolve: (value: FileResult) => void; readonly reject: (cause: unknown) => void }
    >();
    const supports = (operation: FileRequest["operation"]): boolean => {
        switch (operation) {
            case "run-json-script":
                return capability.kind === "management" && capability.jsonScript;
            case "screen-read":
            case "screen-close":
                return capability.kind === "management" && capability.screens;
            case "sqlite-snapshot":
                return capability.kind === "management" && capability.sqliteSnapshot;
            case "sqlite-select":
                return capability.kind === "management" && capability.sqliteReading;
            case "probe-executables":
                return capability.kind === "management" && capability.executableProbe;
            case "watch":
            case "unwatch":
                return capability.kind === "management" && capability.watching;
            case "search":
            case "read-tail":
            case "read-range":
                return capability.kind === "management" && capability.home !== null;
            case "list":
            case "upload":
            case "write":
            case "commit":
            case "download":
            case "read":
            case "cancel":
                return capability.kind === "ready" || (capability.kind === "management" && capability.root !== null);
            case "target-upload":
            case "target-download":
                return capability.kind === "management" && capability.targetedTransfers;
            case "target-list":
                return capability.kind === "management" && capability.targetBrowsing;
            default:
                return operation satisfies never;
        }
    };
    const call = async (request: FileRequest, outer: AbortSignal, timeout?: number): Promise<FileResult> => {
        checkAbort(outer);
        if (!v.safeParse(fileRequestSchema, request).success) {
            throw new ClaytonError("invalid_file_request", "Check the filename, folder path and file size.");
        }
        if (capability.kind === "closed") {
            throw new ClaytonError("file_connection_closed", "The file connection closed. Reconnect and try again.");
        }
        if (!supports(request.operation)) {
            if (request.operation === "run-json-script") {
                throw new ClaytonError("script_unsupported", "This computer does not support JSON scripts.");
            }
            throw new ClaytonError("files_unsupported", "File explorer needs an updated Clayton CLI on this computer.");
        }
        if (pending.size >= 8) {
            throw new ClaytonError("files_busy", "Another file operation is still running.");
        }
        const id = generateIdentifier();
        const signal = AbortSignal.any([
            outer,
            AbortSignal.timeout(
                timeout ?? (request.operation === "screen-read" ? (request.offset === 0 ? 65_000 : 30_000) : 20_000),
            ),
        ]);
        const value = await new Promise<FileResult>((resolve, reject) => {
            const finish = () => {
                pending.delete(id);
                signal.removeEventListener("abort", abort);
            };
            const abort = () => {
                finish();
                if (request.operation === "run-json-script" && capability.kind === "management") {
                    send(generateIdentifier(), { operation: "cancel", id });
                }
                if (request.operation === "target-list") {
                    cancel(request.id);
                }
                reject(
                    outer.aborted && !(outer.reason instanceof DOMException && outer.reason.name === "TimeoutError")
                        ? new ClaytonCancellationError()
                        : new ClaytonTimeoutError("file request"),
                );
            };
            pending.set(id, {
                resolve: (result) => {
                    finish();
                    resolve(result);
                },
                reject: (error) => {
                    finish();
                    reject(error);
                },
            });
            signal.addEventListener("abort", abort, { once: true });
            try {
                send(id, request);
            } catch (cause) {
                finish();
                reject(cause);
            }
        });
        if (value.kind === "error") {
            throw new ClaytonError(value.code, value.message);
        }
        return value;
    };
    const invalid = () => new ClaytonError("invalid_file_reply", "The computer returned an invalid file response.");
    const cancel = (id: string) => {
        if (capability.kind === "ready" || (capability.kind === "management" && capability.root !== null)) {
            send(generateIdentifier(), { operation: "cancel", id });
        }
    };
    const page = (result: FileResult): FilePage => {
        if (result.kind !== "tail-page") {
            throw invalid();
        }
        const bytes = decodeBase64Url(result.data);
        if (bytes === null) {
            throw invalid();
        }
        return {
            offset: result.offset,
            bytes,
            size: result.size,
            modified: result.modified,
            identity: result.identity,
        };
    };
    const download = async (
        request:
            | { readonly operation: "download" | "sqlite-snapshot"; readonly path: string }
            | { readonly operation: "target-download"; readonly path: string; readonly target: FileTarget },
        outer: AbortSignal,
        progress: (bytes: number, total: number) => void,
    ) => {
        const id = generateIdentifier();
        const signal = AbortSignal.any([outer, AbortSignal.timeout(120_000)]);
        try {
            const file = await call(
                { ...request, id },
                signal,
                request.operation === "target-download" ? TARGET_FILE_REQUEST_TIMEOUT_MILLISECONDS : undefined,
            );
            if (file.kind !== "file") {
                throw invalid();
            }
            const bytes = new Uint8Array(file.size);
            let offset = 0;
            for (;;) {
                const result = await call({ operation: "read", id, offset }, signal);
                if (result.kind !== "chunk" || result.offset !== offset) {
                    throw invalid();
                }
                const chunk = decodeBase64Url(result.data);
                if (
                    chunk === null ||
                    offset + chunk.byteLength > bytes.byteLength ||
                    (chunk.byteLength === 0 && result.hash === undefined)
                ) {
                    throw invalid();
                }
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
                progress(offset, file.size);
                if (result.hash !== undefined) {
                    if (offset !== bytes.byteLength || (await digest(bytes)) !== result.hash) {
                        throw invalid();
                    }
                    checkAbort(signal);
                    return { name: file.name, bytes };
                }
            }
        } finally {
            cancel(id);
        }
    };
    const client: FileClient = {
        runJsonScript: async (script, input, signal) => {
            let serialized: string;
            try {
                const json = JSON.stringify(input);
                if (json === undefined) {
                    throw new TypeError("Missing JSON value");
                }
                serialized = json;
            } catch (cause) {
                throw new ClaytonError("script_invalid_input", "The script input must be JSON.", { cause });
            }
            const result = await call({ operation: "run-json-script", script, input: serialized }, signal);
            if (result.kind !== "script-json") {
                throw invalid();
            }
            try {
                const output: unknown = JSON.parse(result.output);
                return output;
            } catch (cause) {
                throw new ClaytonError("script_invalid_output", "The script did not return JSON.", { cause });
            }
        },
        streamScreen: async (display, append, signal) => {
            const recoverable = capability.kind === "management" && capability.screenRecovery;
            const id = generateIdentifier();
            let offset = 0;
            let recover = false;
            let decoderRecovery = false;
            try {
                while (!signal.aborted) {
                    const part = await call(
                        {
                            operation: "screen-read",
                            id,
                            display,
                            offset,
                            ...(offset === 0 && recoverable ? { recoverable: true } : {}),
                            ...(recover ? { recover: true } : {}),
                        },
                        signal,
                    );
                    if (
                        part.kind !== "screen-data" ||
                        part.offset !== offset ||
                        (part.restart === true && !recoverable) ||
                        (recover && part.restart !== true)
                    ) {
                        throw invalid();
                    }
                    const bytes = decodeBase64Url(part.data);
                    if (bytes === null || bytes.length === 0 || bytes.length > FILE_CHUNK_BYTES) {
                        throw invalid();
                    }
                    checkAbort(signal);
                    offset += bytes.length;
                    recover = false;
                    try {
                        await append(bytes, part.restart === true);
                    } catch (cause) {
                        checkAbort(signal);
                        if (
                            !recoverable ||
                            decoderRecovery ||
                            !(cause instanceof ClaytonError && cause.code === "screen_decode_failed")
                        ) {
                            throw cause;
                        }
                        decoderRecovery = true;
                        recover = true;
                    }
                }
            } finally {
                void call({ operation: "screen-close", id }, AbortSignal.timeout(2_000)).catch(() => undefined);
            }
        },
        canWatch: () => capability.kind === "management" && capability.watching,
        watch: async (path, signal, notify) => {
            checkAbort(signal);
            if (!client.canWatch()) {
                throw new ClaytonError("files_unsupported", "File watching needs an updated Clayton CLI.");
            }
            if (watchers.size >= 4) {
                throw new ClaytonError("files_busy", "Close a file subscription before opening another.");
            }
            const id = generateIdentifier();
            const close = () => {
                signal.removeEventListener("abort", abort);
                watchers.delete(id);
            };
            const abort = () => {
                close();
                if (client.canWatch()) {
                    send(generateIdentifier(), { operation: "unwatch", id });
                }
            };
            watchers.set(id, { notify, close });
            signal.addEventListener("abort", abort, { once: true });
            try {
                const result = await call({ operation: "watch", id, path }, signal);
                if (result.kind !== "accepted") {
                    throw invalid();
                }
            } catch (cause) {
                if (!signal.aborted) {
                    abort();
                }
                throw cause;
            }
        },
        canSnapshotSqlite: () => capability.kind === "management" && capability.sqliteSnapshot,
        snapshotSqlite: async (path, signal) =>
            (await download({ operation: "sqlite-snapshot", path }, signal, () => undefined)).bytes,
        canReadSqlite: () => capability.kind === "management" && capability.sqliteReading,
        selectSqlite: async (path, query, signal) => {
            const result = await call({ operation: "sqlite-select", path, query }, signal);
            if (result.kind !== "sqlite-rows" || result.rows.some((row) => row.length !== query.columns.length)) {
                throw invalid();
            }
            return result;
        },
        readRange: async (path, offset, signal) => page(await call({ operation: "read-range", path, offset }, signal)),

        home: () => (capability.kind === "management" ? capability.home : null),
        search: async (query, signal) => {
            const result = await call({ operation: "search", ...query }, signal);
            if (result.kind !== "search-results") {
                throw invalid();
            }
            return result;
        },
        readTail: async (path, before, lineAligned, signal) => {
            const result = await call(
                {
                    operation: "read-tail",
                    path,
                    lineAligned,
                    ...(before === undefined ? {} : { before }),
                },
                signal,
            );
            return page(result);
        },
        probeExecutables: async (queries, signal) => {
            const result = await call({ operation: "probe-executables", queries: [...queries] }, signal);
            if (result.kind !== "executables" || result.found.length !== queries.length) {
                throw invalid();
            }
            return result.found;
        },
        root: () => (capability.kind === "ready" || capability.kind === "management" ? capability.root : null),
        list: async (path, signal, offset = 0, target) => {
            const result = await call(
                target === undefined
                    ? { operation: "list", path, offset }
                    : { operation: "target-list", id: generateIdentifier(), target, path, offset },
                signal,
            );
            if (result.kind !== "directory") {
                throw invalid();
            }
            return result;
        },
        upload: async (directory, name, bytes, outer, progress, options) => {
            if (bytes.byteLength > MAX_FILE_BYTES) {
                throw new ClaytonError("file_too_large", "Files must be 32 MiB or smaller.");
            }
            const id = generateIdentifier();
            const signal = AbortSignal.any([outer, AbortSignal.timeout(120_000)]);
            try {
                const hash = await digest(bytes);
                checkAbort(signal);
                const accepted = await call(
                    {
                        ...(options?.target === undefined
                            ? { operation: "upload" }
                            : { operation: "target-upload", target: options.target }),
                        id,
                        directory,
                        name,
                        size: bytes.byteLength,
                        hash,
                        ...(options?.replace === true ? { replace: true } : {}),
                    },
                    signal,
                );
                if (accepted.kind !== "accepted") {
                    throw invalid();
                }
                for (let offset = 0; offset < bytes.byteLength; offset += FILE_CHUNK_BYTES) {
                    const chunk = bytes.subarray(offset, offset + FILE_CHUNK_BYTES);
                    const result = await call({ operation: "write", id, offset, data: encodeBase64Url(chunk) }, signal);
                    if (result.kind !== "accepted") {
                        throw invalid();
                    }
                    progress(offset + chunk.byteLength);
                }
                const result = await call(
                    { operation: "commit", id },
                    signal,
                    options?.target === undefined ? undefined : TARGET_FILE_REQUEST_TIMEOUT_MILLISECONDS,
                );
                if (result.kind !== "saved") {
                    throw invalid();
                }
                return result.path;
            } finally {
                cancel(id);
            }
        },
        download: (path, signal, progress, target) =>
            download(
                target === undefined ? { operation: "download", path } : { operation: "target-download", path, target },
                signal,
                progress,
            ),
    };
    return {
        client,
        enableManagement: (state: ManagementState, fileExplorer: boolean) => {
            if (
                state.executableProbe === undefined &&
                state.fileHome === undefined &&
                state.fileExplorerRoot === undefined
            ) {
                return;
            }
            capability = {
                kind: "management",
                executableProbe: state.executableProbe !== undefined,
                home: fileExplorer ? (state.fileHome ?? null) : null,
                root: fileExplorer ? (state.fileExplorerRoot ?? null) : null,
                watching: fileExplorer && state.fileWatching === true,
                sqliteReading: fileExplorer && state.sqliteReading === true,
                sqliteSnapshot: fileExplorer && state.sqliteSnapshot === true,
                screens: state.screens !== undefined,
                jsonScript: fileExplorer && state.jsonScript === "powershell",
                targetedTransfers: fileExplorer && state.fileTargets !== undefined,
                targetBrowsing: fileExplorer && state.fileTargetBrowsing === true,
                screenRecovery: state.screenRecovery === true,
            };
        },
        enable: (path: string | null) => {
            capability = path === null ? { kind: "unavailable" } : { kind: "ready", root: path };
        },
        changed: (event: FileChange) => {
            const watcher = watchers.get(event.id);
            if (event.state === "ended") {
                watcher?.close();
            }
            watcher?.notify(event.state);
        },
        receive: (reply: FileReply) => pending.get(reply.requestId)?.resolve(reply.result),
        close: () => {
            capability = { kind: "closed" };
            for (const watcher of watchers.values()) {
                watcher.close();
            }
            for (const value of [...pending.values()]) {
                value.reject(
                    new ClaytonError("file_connection_closed", "The file connection closed. Reconnect and try again."),
                );
            }
        },
    };
}
