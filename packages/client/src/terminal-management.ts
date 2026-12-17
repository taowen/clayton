import * as v from "valibot";
import { displayIndexSchema, executableQuerySchema, fileTargetEntrySchema } from "./files.ts";
import { encryptionSecretSchema, identifierSchema, secretSchema } from "./identifiers.ts";

export const TERMINAL_MANAGEMENT_FEATURE = "terminal-management";
export const MAX_MANAGED_TERMINALS = 16;
export const MAX_SHELL_PROFILES = 32;
export const MAX_AGENT_PROMPT_LENGTH = 16_384;
const nonBlank = v.check<string>((value) => value.trim().length > 0);
const label = v.pipe(v.string(), v.minLength(1), v.maxLength(160));
const profileId = v.pipe(v.string(), v.minLength(1), v.maxLength(80));
const workingDirectory = v.pipe(v.string(), v.minLength(1), v.maxLength(32768), nonBlank);
const agentPrompt = v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_AGENT_PROMPT_LENGTH), nonBlank);
const agentSessionId = v.pipe(v.string(), v.minLength(1), v.maxLength(160), nonBlank);

export const agentHarnessIdSchema = v.picklist(["codex"]);
export type AgentHarnessId = v.InferOutput<typeof agentHarnessIdSchema>;

const agentHarnessSchema = v.object({
    id: agentHarnessIdSchema,
    label,
});
export type AgentHarness = v.InferOutput<typeof agentHarnessSchema>;

const agentSessionSchema = v.object({
    harness: agentHarnessIdSchema,
    cwd: workingDirectory,
    startedAt: v.pipe(v.number(), v.integer(), v.minValue(0)),
    sessionId: v.optional(agentSessionId),
    transcriptPath: v.optional(workingDirectory),
});
export type AgentSession = v.InferOutput<typeof agentSessionSchema>;

export const managementRequestSchema = v.variant("action", [
    v.object({ action: v.literal("create"), profileId }),
    v.object({
        action: v.literal("launch"),
        executable: executableQuerySchema,
        label: v.pipe(label, v.maxLength(120)),
    }),
    v.object({
        action: v.literal("start-agent"),
        harness: agentHarnessIdSchema,
        cwd: workingDirectory,
        prompt: agentPrompt,
        sessionId: v.optional(agentSessionId),
        transcriptPath: v.optional(workingDirectory),
    }),
    v.object({
        action: v.literal("send-agent-prompt"),
        terminalId: identifierSchema,
        prompt: agentPrompt,
    }),
    v.object({ action: v.literal("open"), terminalId: identifierSchema }),
    v.object({ action: v.literal("close"), terminalId: identifierSchema }),
]);
export type ManagementRequest = v.InferOutput<typeof managementRequestSchema>;

const managementStateSchema = v.object({
    fileExplorerRoot: v.optional(v.pipe(v.string(), v.maxLength(32768))),
    sqliteSnapshot: v.optional(v.literal(true)),
    sqliteReading: v.optional(v.literal(true)),
    fileWatching: v.optional(v.literal(true)),
    fileHome: v.optional(v.pipe(v.string(), v.maxLength(32768))),
    fileTargets: v.optional(v.pipe(v.array(fileTargetEntrySchema), v.maxLength(MAX_SHELL_PROFILES + 1))),
    fileTargetBrowsing: v.optional(v.literal(true)),
    executableProbe: v.optional(v.picklist(["windows", "unix"])),
    screenPickerOnHost: v.optional(v.literal(true)),
    jsonScript: v.optional(v.literal("powershell")),
    screenRecovery: v.optional(v.literal(true)),
    screens: v.optional(v.pipe(v.array(displayIndexSchema), v.maxLength(16))),
    agentHarnesses: v.optional(v.pipe(v.array(agentHarnessSchema), v.maxLength(16))),
    profiles: v.pipe(v.array(v.object({ id: profileId, label })), v.maxLength(MAX_SHELL_PROFILES)),
    terminals: v.pipe(
        v.array(v.object({ id: identifierSchema, label, agentSession: v.optional(agentSessionSchema) })),
        v.maxLength(MAX_MANAGED_TERMINALS),
    ),
});
export type ManagementState = v.InferOutput<typeof managementStateSchema>;

export const managementReplySchema = v.variant("kind", [
    v.object({ kind: v.literal("management.state"), state: managementStateSchema }),
    v.object({
        kind: v.literal("management.opened"),
        terminalId: identifierSchema,
        ticket: secretSchema("sharingTicket"),
        encryptionSecret: encryptionSecretSchema,
    }),
    v.object({
        kind: v.literal("management.prompt-sent"),
        terminalId: identifierSchema,
    }),
    v.object({
        kind: v.literal("management.error"),
        code: v.picklist(["profile_unavailable", "terminal_missing", "terminal_limit", "operation_failed"]),
    }),
]);
export type ManagementReply = v.InferOutput<typeof managementReplySchema>;
export type ManagementErrorCode = Extract<ManagementReply, { kind: "management.error" }>["code"];
