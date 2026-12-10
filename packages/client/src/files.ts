import * as v from "valibot";
import { identifierSchema } from "./identifiers.ts";

export const FILE_EXPLORER_FEATURE = "file-explorer-v1";
export const FILE_CHUNK_BYTES = 192 * 1024;
export const TARGET_FILE_REQUEST_TIMEOUT_MILLISECONDS = 90_000;
export const displayIndexSchema = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(15));
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
const path = v.pipe(
    v.string(),
    v.maxLength(32768),
    v.check((value) => !value.includes("\0")),
);
const integer = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(MAX_FILE_BYTES));
const hash = v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/u));
const data = v.pipe(v.string(), v.maxLength((FILE_CHUNK_BYTES * 4) / 3));
const targetProfileId = v.pipe(v.string(), v.minLength(1), v.maxLength(80));
export const fileTargetSchema = v.variant("kind", [
    v.object({ kind: v.literal("windows") }),
    v.object({ kind: v.literal("linux") }),
    v.object({ kind: v.literal("macos") }),
    v.object({ kind: v.literal("wsl"), profileId: targetProfileId }),
    v.object({ kind: v.literal("android"), profileId: targetProfileId }),
]);
export type FileTarget = Readonly<v.InferOutput<typeof fileTargetSchema>>;
export const fileTargetEntrySchema = v.object({
    target: fileTargetSchema,
    label: v.pipe(v.string(), v.minLength(1), v.maxLength(160)),
});
export interface FileTargetEntry {
    readonly target: FileTarget;
    readonly label: string;
}

export const executableQuerySchema = v.object({
    location: v.picklist(["path", "system", "programs", "unix"]),
    relative: v.pipe(
        v.string(),
        v.maxLength(160),
        v.regex(/^[\w.-]+(?:[ ][\w.-]+)*(?:\/[\w.-]+(?:[ ][\w.-]+)*)*$/u),
        v.check((name) => name.split("/").every((part) => part !== "." && part !== ".." && !part.endsWith("."))),
    ),
});
export type ExecutableQuery = v.InferOutput<typeof executableQuerySchema>;
const bytePosition = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const filenameFilter = v.pipe(
    v.string(),
    v.maxLength(80),
    v.check((value) => !/[\\\\/\0:]/u.test(value)),
);
const searchEntry = v.object({ path, name: v.pipe(v.string(), v.maxLength(255)), modified: v.number() });
export type FileSearchEntry = v.InferOutput<typeof searchEntry>;
const sqliteName = v.pipe(v.string(), v.regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/u));
const sqliteValue = v.union([v.pipe(v.string(), v.maxLength(96 * 1024)), v.pipe(v.number(), v.finite()), v.null()]);
const sqliteSelectSchema = v.object({
    table: sqliteName,
    columns: v.pipe(v.array(sqliteName), v.minLength(1), v.maxLength(16)),
    filters: v.pipe(
        v.array(
            v.union([
                v.object({ column: sqliteName, value: sqliteValue, compare: v.optional(v.literal("before")) }),
                v.object({
                    column: sqliteName,
                    values: v.pipe(v.array(v.pipe(v.string(), v.maxLength(512))), v.minLength(1), v.maxLength(100)),
                }),
            ]),
        ),
        v.maxLength(4),
    ),
    omitLargeText: v.optional(v.pipe(v.array(sqliteName), v.maxLength(16))),
    order: v.optional(v.object({ column: sqliteName, direction: v.picklist(["asc", "desc"]) })),
    offset: v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(1_000_000)),
    limit: v.pipe(v.number(), v.safeInteger(), v.minValue(1), v.maxValue(200)),
});
export type SqliteSelect = v.InferOutput<typeof sqliteSelectSchema>;
export const sqliteRowsSchema = v.object({
    kind: v.literal("sqlite-rows"),
    rows: v.pipe(v.array(v.pipe(v.array(sqliteValue), v.maxLength(16))), v.maxLength(200)),
    hasMore: v.boolean(),
});
export type SqliteRows = v.InferOutput<typeof sqliteRowsSchema>;

const screenRequests = [
    v.object({
        operation: v.literal("screen-read"),
        id: identifierSchema,
        display: displayIndexSchema,
        offset: bytePosition,
        recoverable: v.optional(v.literal(true)),
        recover: v.optional(v.literal(true)),
    }),
    v.object({ operation: v.literal("screen-close"), id: identifierSchema }),
] as const;
export type ScreenRequest = v.InferOutput<(typeof screenRequests)[number]>;

const jsonScriptRequest = v.object({
    operation: v.literal("run-json-script"),
    script: v.pipe(v.string(), v.minLength(1), v.maxLength(16_384)),
    input: v.pipe(v.string(), v.minLength(1), v.maxLength(32_768)),
});
export type JsonScriptRequest = v.InferOutput<typeof jsonScriptRequest>;

const executableProbeRequest = v.object({
    operation: v.literal("probe-executables"),
    queries: v.pipe(v.array(executableQuerySchema), v.minLength(1), v.maxLength(32)),
});

const uploadFields = {
    id: identifierSchema,
    directory: path,
    name: v.pipe(v.string(), v.minLength(1), v.maxLength(255)),
    size: integer,
    hash,
    // Older hosts ignore this option and still refuse to overwrite an existing file.
    replace: v.optional(v.boolean()),
};
const directoryOffset = v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1_000_000)));

const fileSystemRequests = [
    v.object({ operation: v.literal("watch"), id: identifierSchema, path }),
    v.object({ operation: v.literal("unwatch"), id: identifierSchema }),
    v.object({ operation: v.literal("read-range"), path, offset: bytePosition }),

    v.object({
        operation: v.literal("search"),
        path,
        depth: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(4)),
        prefix: v.optional(filenameFilter),
        suffix: v.optional(filenameFilter),
    }),
    v.object({
        operation: v.literal("read-tail"),
        path,
        before: v.optional(bytePosition),
        lineAligned: v.optional(v.boolean()),
    }),
    v.object({
        operation: v.literal("list"),
        path,
        offset: directoryOffset,
    }),
    v.object({
        operation: v.literal("target-list"),
        id: identifierSchema,
        target: fileTargetSchema,
        path,
        offset: directoryOffset,
    }),
    v.object({ operation: v.literal("upload"), ...uploadFields }),
    v.object({ operation: v.literal("target-upload"), target: fileTargetSchema, ...uploadFields }),
    v.object({ operation: v.literal("write"), id: identifierSchema, offset: integer, data }),
    v.object({ operation: v.literal("commit"), id: identifierSchema }),
    v.object({ operation: v.literal("download"), id: identifierSchema, path }),
    v.object({ operation: v.literal("target-download"), target: fileTargetSchema, id: identifierSchema, path }),
    v.object({ operation: v.literal("sqlite-select"), path, query: sqliteSelectSchema }),
    v.object({ operation: v.literal("sqlite-snapshot"), id: identifierSchema, path }),
    v.object({ operation: v.literal("read"), id: identifierSchema, offset: integer }),
    v.object({ operation: v.literal("cancel"), id: identifierSchema }),
] as const;
export type FileSystemRequest = v.InferOutput<(typeof fileSystemRequests)[number]>;

export const fileRequestSchema = v.variant("operation", [
    ...screenRequests,
    jsonScriptRequest,
    executableProbeRequest,
    ...fileSystemRequests,
]);
export type FileRequest = v.InferOutput<typeof fileRequestSchema>;
const fileEntrySchema = v.object({
    name: v.pipe(v.string(), v.maxLength(1024)),
    path,
    kind: v.picklist(["directory", "file", "other"]),
    size: v.pipe(v.number(), v.minValue(0)),
});
export type FileEntry = v.InferOutput<typeof fileEntrySchema>;
const fileResultSchema = v.variant("kind", [
    sqliteRowsSchema,
    v.object({ kind: v.literal("script-json"), output: v.pipe(v.string(), v.minLength(1), v.maxLength(163_840)) }),
    v.object({
        kind: v.literal("search-results"),
        entries: v.pipe(v.array(searchEntry), v.maxLength(200)),
        truncated: v.boolean(),
    }),
    v.object({
        kind: v.literal("tail-page"),
        offset: bytePosition,
        size: bytePosition,
        identity: v.pipe(v.string(), v.maxLength(120)),
        modified: v.number(),
        data,
    }),

    v.object({
        kind: v.literal("directory"),
        path,
        parent: path,
        entries: v.pipe(v.array(fileEntrySchema), v.maxLength(500)),
        next: v.nullable(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(1_000_000))),
    }),
    v.object({ kind: v.literal("executables"), found: v.pipe(v.array(v.boolean()), v.maxLength(32)) }),
    v.object({ kind: v.literal("accepted") }),
    v.object({ kind: v.literal("saved"), path }),
    v.object({ kind: v.literal("file"), name: v.pipe(v.string(), v.maxLength(1024)), size: integer }),
    v.object({
        kind: v.literal("screen-data"),
        offset: bytePosition,
        data: v.pipe(data, v.minLength(2)),
        restart: v.optional(v.literal(true)),
    }),
    v.object({ kind: v.literal("chunk"), offset: integer, data, hash: v.optional(hash) }),
    v.object({
        kind: v.literal("error"),
        code: v.pipe(v.string(), v.maxLength(64)),
        message: v.pipe(v.string(), v.maxLength(512)),
    }),
]);
export type FileResult = v.InferOutput<typeof fileResultSchema>;
export type DirectoryListing = Extract<FileResult, { readonly kind: "directory" }>;
export const fileRequestMessageSchema = v.object({
    kind: v.literal("files.request"),
    requestId: identifierSchema,
    request: fileRequestSchema,
});
export const fileReplyMessageSchema = v.object({
    kind: v.literal("files.reply"),
    requestId: identifierSchema,
    result: fileResultSchema,
});
export type FileReply = v.InferOutput<typeof fileReplyMessageSchema>;

export const fileChangedMessageSchema = v.object({
    kind: v.literal("files.changed"),
    id: identifierSchema,
    state: v.picklist(["changed", "ended"]),
});
export type FileChange = v.InferOutput<typeof fileChangedMessageSchema>;
