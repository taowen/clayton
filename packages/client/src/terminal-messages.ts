import * as v from "valibot";
import { fileChangedMessageSchema, fileReplyMessageSchema, fileRequestMessageSchema } from "./files.ts";
import { encryptionSecretSchema } from "./identifiers.ts";

/** Messages inside encrypted boxes. Only the host and authorized viewers can read them. */
import { managementReplySchema, managementRequestSchema } from "./terminal-management.ts";

const MAX_INPUT_LENGTH = 64 * 1024;
export const MAX_OUTPUT_CHUNK_LENGTH = 64 * 1024;
export const TERMINAL_SCROLLBACK_ROWS = 5_000;
/** A snapshot longer than one chunk continues in `output` messages. */
export const MAX_SNAPSHOT_CHUNK_LENGTH = 64 * 1024;
export const MAX_PROGRAM_LENGTH = 1024;
export const MAX_TERMINAL_COLUMNS = 500;
export const MAX_TERMINAL_ROWS = 200;

const nonceSchema = encryptionSecretSchema;
const columnsSchema = v.pipe(v.number(), v.integer(), v.minValue(2), v.maxValue(MAX_TERMINAL_COLUMNS));
const rowsSchema = v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_TERMINAL_ROWS));

const terminalSizeSchema = v.object({ cols: columnsSchema, rows: rowsSchema });
export type TerminalSize = v.InferOutput<typeof terminalSizeSchema>;

/** A viewer that lists this feature in `hello` understands `status` messages; the host sends them to no other. */
export const PROGRAM_STATUS_FEATURE = "program-status";

export const PROGRAM_STATES = ["idle", "working", "done", "blocked", "error"] as const;
export type ProgramState = (typeof PROGRAM_STATES)[number];
export const BLOCKED_KINDS = ["permission", "question", "auth"] as const;

/**
 * What the program in the terminal reports about itself, such as Claude Code waiting for permission. Programs report
 * it with OSC 7501; `none` means the program reports nothing, or cleared its report.
 */
const programStatusSchema = v.object({
    state: v.picklist(["none", ...PROGRAM_STATES]),
    /** What a blocked program waits for. */
    kind: v.optional(v.picklist(BLOCKED_KINDS)),
    /** Percent complete, for a working or blocked program that knows it. */
    progress: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(100))),
    /** Which program reported, such as "claude". */
    app: v.optional(v.pipe(v.string(), v.maxLength(32))),
    /** One line the program wrote for people, such as the permission it asks for. */
    message: v.optional(v.pipe(v.string(), v.maxLength(2048))),
});
export type ProgramStatus = v.InferOutput<typeof programStatusSchema>;

/**
 * A viewer opens with `hello`, the host answers with a fresh `challenge`, and the viewer proves it is live by echoing
 * the challenge in `ready`. The host accepts input only after `ready`, so recorded traffic cannot be replayed into a
 * later host process.
 */
export const viewerMessageSchema = v.variant("kind", [
    fileRequestMessageSchema,
    v.object({ kind: v.literal("management.request"), request: managementRequestSchema }),
    v.object({
        kind: v.literal("hello"),
        size: terminalSizeSchema,
        /**
         * An observer, such as an AI agent, never changes the terminal's size: it reads and types at the size the
         * people using the terminal chose. Hosts that predate this field treat every viewer as a participant.
         */
        passive: v.optional(v.boolean()),
        /**
         * Optional host messages this viewer understands, such as `PROGRAM_STATUS_FEATURE`. Hosts ignore names they do
         * not know, and hosts that predate this field send none of them.
         */
        features: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(64))), v.maxLength(16))),
    }),
    v.object({ kind: v.literal("ready"), challenge: nonceSchema }),
    v.object({ kind: v.literal("input"), data: v.pipe(v.string(), v.maxLength(MAX_INPUT_LENGTH)) }),
    v.object({ kind: v.literal("resize"), size: terminalSizeSchema }),
]);
export type ViewerMessage = v.InferOutput<typeof viewerMessageSchema>;

export const hostMessageSchema = v.variant("kind", [
    fileReplyMessageSchema,
    fileChangedMessageSchema,
    managementReplySchema,
    v.object({ kind: v.literal("challenge"), challenge: nonceSchema }),
    v.object({
        kind: v.literal("snapshot"),
        fileExplorerRoot: v.optional(v.pipe(v.string(), v.maxLength(32768))),
        size: terminalSizeSchema,
        title: v.pipe(v.string(), v.maxLength(256)),
        /**
         * The command line the terminal was shared with, such as a shell or `claude`. When that program exits, the
         * shared terminal ends. Hosts that predate it leave it out.
         */
        program: v.optional(v.pipe(v.string(), v.maxLength(MAX_PROGRAM_LENGTH))),
        executable: v.optional(v.pipe(v.string(), v.maxLength(MAX_PROGRAM_LENGTH))),
        data: v.pipe(v.string(), v.maxLength(MAX_SNAPSHOT_CHUNK_LENGTH)),
    }),
    v.object({ kind: v.literal("output"), data: v.pipe(v.string(), v.maxLength(MAX_OUTPUT_CHUNK_LENGTH)) }),
    v.object({ kind: v.literal("resized"), size: terminalSizeSchema }),
    v.object({ kind: v.literal("exited"), exitCode: v.pipe(v.number(), v.integer()) }),
    /**
     * Sent only to viewers that declared `PROGRAM_STATUS_FEATURE`: the current status right after the snapshot, even
     * when it is `none`, then every report the program makes.
     */
    v.object({ kind: v.literal("status"), status: programStatusSchema }),
]);
export type HostMessage = v.InferOutput<typeof hostMessageSchema>;
