import { constants } from "node:fs";
import { access, open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { AgentHarnessId } from "@clayton/client";
import * as v from "valibot";

const PROMPT_SUBMIT_DELAY_MILLISECONDS = 80;
const BIND_FAST_POLL_INTERVAL_MILLISECONDS = 400;
const BIND_SLOW_POLL_INTERVAL_MILLISECONDS = 1500;
const BIND_FAST_WINDOW_MILLISECONDS = 30_000;
const SESSION_META_READ_BYTES = 256 * 1024;

const codexSessionMetaSchema = v.object({
    type: v.literal("session_meta"),
    timestamp: v.optional(v.string()),
    payload: v.object({
        id: v.optional(v.pipe(v.string(), v.minLength(1))),
        session_id: v.optional(v.pipe(v.string(), v.minLength(1))),
        cwd: v.pipe(v.string(), v.minLength(1)),
        timestamp: v.optional(v.string()),
    }),
});

export interface BoundAgentSession {
    readonly sessionId: string;
    readonly transcriptPath: string;
}

export interface DetectedAgentHarness {
    readonly id: AgentHarnessId;
    readonly label: string;
    readonly command: string;
    readonly buildArgs: (options: {
        readonly cwd: string;
        readonly prompt: string;
        readonly sessionId?: string;
    }) => readonly string[];
    readonly sendPrompt: (write: (data: string) => void, prompt: string, signal: AbortSignal) => Promise<void>;
    readonly snapshotSessions: (
        environment: Readonly<Record<string, string>>,
        startedAt: number,
        signal: AbortSignal,
    ) => Promise<ReadonlySet<string>>;
    /** Watches for the rollout file created by a newly launched session until it binds or the process exits. */
    readonly watchSession: (options: {
        readonly cwd: string;
        readonly startedAt: number;
        readonly environment: Readonly<Record<string, string>>;
        readonly baseline: ReadonlySet<string>;
        readonly occupiedPaths: () => ReadonlySet<string>;
        readonly onBound: (bound: BoundAgentSession) => void;
        readonly signal: AbortSignal;
    }) => void;
}

function readEnv(
    environment: Readonly<Record<string, string | undefined>>,
    platform: NodeJS.Platform,
    name: string,
): string | undefined {
    const entry = Object.entries(environment).find(([key]) =>
        platform === "win32" ? key.toUpperCase() === name.toUpperCase() : key === name,
    );
    return entry?.[1];
}

async function isExecutableFile(candidate: string): Promise<boolean> {
    return await Promise.all([stat(candidate), access(candidate, constants.X_OK)]).then(
        ([info]) => info.isFile(),
        () => false,
    );
}

async function isFile(candidate: string): Promise<boolean> {
    return await stat(candidate).then(
        (info) => info.isFile(),
        () => false,
    );
}

async function resolveWindowsCodexExecutable(
    environment: Readonly<Record<string, string | undefined>>,
    signal: AbortSignal,
): Promise<string | null> {
    const pathEntries = (readEnv(environment, "win32", "PATH") ?? "")
        .split(win32.delimiter)
        .map((entry) => entry.replace(/^"|"$/gu, "").trim())
        .filter((entry) => entry.length > 0 && win32.isAbsolute(entry));
    const appData = readEnv(environment, "win32", "APPDATA");
    const directories =
        appData !== undefined && win32.isAbsolute(appData)
            ? [...new Set([...pathEntries, win32.join(appData, "npm")])]
            : [...new Set(pathEntries)];

    const arm64 = process.arch === "arm64";
    const archPackage = arm64 ? "codex-win32-arm64" : "codex-win32-x64";
    const vendorBinary = ["vendor", arm64 ? "aarch64-pc-windows-msvc" : "x86_64-pc-windows-msvc", "bin", "codex.exe"];

    for (const directory of directories.slice(0, 128)) {
        signal.throwIfAborted();
        const direct = win32.join(directory, "codex.exe");
        if (await isExecutableFile(direct)) {
            return direct;
        }
        if (!(await isFile(win32.join(directory, "codex.cmd")))) {
            continue;
        }
        const vendorCandidates = [
            win32.join(
                directory,
                "node_modules",
                "@openai",
                "codex",
                "node_modules",
                "@openai",
                archPackage,
                ...vendorBinary,
            ),
            win32.join(directory, "node_modules", "@openai", archPackage, ...vendorBinary),
            win32.join(directory, "node_modules", "@openai", "codex", ...vendorBinary),
        ];
        for (const candidate of vendorCandidates) {
            signal.throwIfAborted();
            if (await isExecutableFile(candidate)) {
                return candidate;
            }
        }
    }
    return null;
}

function normalizeDirectoryPath(value: string, platform: NodeJS.Platform): string {
    if (platform === "win32") {
        return win32
            .resolve(value.replace(/^\\\?\\/u, ""))
            .replace(/[\\/]+$/u, "")
            .toLowerCase();
    }
    return posix.resolve(value).replace(/\/+$/u, "");
}

function codexSessionsRoot(
    environment: Readonly<Record<string, string | undefined>>,
    platform: NodeJS.Platform,
): string {
    const pathApi = platform === "win32" ? win32 : posix;
    const explicit = readEnv(environment, platform, "CODEX_HOME");
    if (explicit !== undefined && explicit.length > 0) {
        return pathApi.join(explicit, "sessions");
    }
    const home =
        readEnv(environment, platform, platform === "win32" ? "USERPROFILE" : "HOME") ??
        readEnv(environment, platform, "HOME") ??
        homedir();
    return pathApi.join(home, ".codex", "sessions");
}

function dateDirectories(root: string, anchorMs: number, platform: NodeJS.Platform): readonly string[] {
    const pathApi = platform === "win32" ? win32 : posix;
    const result = new Set<string>();
    const pad = (value: number) => String(value).padStart(2, "0");
    for (const offsetDays of [-1, 0, 1]) {
        const date = new Date(anchorMs + offsetDays * 86_400_000);
        result.add(pathApi.join(root, String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate())));
        result.add(
            pathApi.join(root, String(date.getUTCFullYear()), pad(date.getUTCMonth() + 1), pad(date.getUTCDate())),
        );
    }
    return [...result];
}

async function listCodexRollouts(
    environment: Readonly<Record<string, string | undefined>>,
    anchorMs: number,
    platform: NodeJS.Platform,
    signal: AbortSignal,
): Promise<ReadonlySet<string>> {
    const pathApi = platform === "win32" ? win32 : posix;
    const root = codexSessionsRoot(environment, platform);
    const found = new Set<string>();
    for (const directory of dateDirectories(root, anchorMs, platform)) {
        signal.throwIfAborted();
        const names = await readdir(directory).catch((): string[] => []);
        for (const name of names) {
            if (name.startsWith("rollout-") && name.endsWith(".jsonl")) {
                found.add(pathApi.join(directory, name));
            }
        }
    }
    return found;
}

async function readCodexSessionMeta(
    path: string,
): Promise<{ readonly sessionId: string; readonly cwd: string; readonly timestampMs: number | null } | null> {
    let handle: Awaited<ReturnType<typeof open>> | null = null;
    try {
        handle = await open(path, "r");
        const buffer = Buffer.alloc(SESSION_META_READ_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead <= 0) {
            return null;
        }
        const slice = buffer.subarray(0, bytesRead);
        const newline = slice.indexOf(10);
        if (newline < 0) {
            return null;
        }
        const parsed: unknown = JSON.parse(
            slice
                .subarray(0, newline)
                .toString("utf8")
                .replace(/^\uFEFF/u, ""),
        );
        const meta = v.safeParse(codexSessionMetaSchema, parsed);
        if (!meta.success) {
            return null;
        }
        const sessionId = meta.output.payload.id ?? meta.output.payload.session_id;
        if (sessionId === undefined) {
            return null;
        }
        const rawTime = meta.output.payload.timestamp ?? meta.output.timestamp;
        const parsedTime = rawTime === undefined ? Number.NaN : Date.parse(rawTime);
        return {
            sessionId,
            cwd: meta.output.payload.cwd,
            timestampMs: Number.isFinite(parsedTime) ? parsedTime : null,
        };
    } catch {
        return null;
    } finally {
        await handle?.close().catch(() => undefined);
    }
}

async function sleep(milliseconds: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, milliseconds);
        signal.addEventListener("abort", onAbort, { once: true });
    });
}

function createCodexHarness(
    command: string,
    prefixArgs: readonly string[],
    platform: NodeJS.Platform,
): DetectedAgentHarness {
    return {
        id: "codex",
        label: "Codex",
        command,
        buildArgs: ({ cwd, prompt, sessionId }) =>
            sessionId === undefined
                ? [...prefixArgs, "-C", cwd, "--", prompt]
                : [...prefixArgs, "resume", "-C", cwd, sessionId, "--", prompt],
        sendPrompt: async (write, prompt, signal) => {
            signal.throwIfAborted();
            const normalized = prompt.replace(/\r\n?/gu, "\n");
            // Bracketed paste keeps multi-line prompts intact in Ratatui; submit Enter in a separate write.
            write(`\u001b[200~${normalized}\u001b[201~`);
            await sleep(PROMPT_SUBMIT_DELAY_MILLISECONDS, signal);
            write("\r");
        },
        snapshotSessions: async (environment, startedAt, signal) =>
            await listCodexRollouts(environment, startedAt, platform, signal),
        watchSession: ({ cwd, startedAt, environment, baseline, occupiedPaths, onBound, signal }) => {
            const targetCwd = normalizeDirectoryPath(cwd, platform);
            const poll = async () => {
                // Keep watching until bound or the process exits: Codex may pause on trust or hook prompts first.
                while (!signal.aborted) {
                    const candidates = await listCodexRollouts(environment, Date.now(), platform, signal).catch(
                        () => new Set<string>(),
                    );
                    const occupied = occupiedPaths();
                    for (const candidate of candidates) {
                        if (signal.aborted) {
                            return;
                        }
                        if (baseline.has(candidate) || occupied.has(candidate)) {
                            continue;
                        }
                        const meta = await readCodexSessionMeta(candidate);
                        if (meta === null) {
                            continue;
                        }
                        if (normalizeDirectoryPath(meta.cwd, platform) !== targetCwd) {
                            continue;
                        }
                        if (meta.timestampMs !== null && meta.timestampMs < startedAt - 10_000) {
                            continue;
                        }
                        onBound({ sessionId: meta.sessionId, transcriptPath: candidate });
                        return;
                    }
                    const interval =
                        Date.now() - startedAt < BIND_FAST_WINDOW_MILLISECONDS
                            ? BIND_FAST_POLL_INTERVAL_MILLISECONDS
                            : BIND_SLOW_POLL_INTERVAL_MILLISECONDS;
                    await sleep(interval, signal).catch(() => undefined);
                }
            };
            void poll();
        },
    };
}

async function resolveOverrideHarness(
    override: string,
    platform: NodeJS.Platform,
): Promise<DetectedAgentHarness | null> {
    if (!(await isFile(override))) {
        return null;
    }
    const isScript = /\.(?:mjs|cjs|js)$/iu.test(override);
    return createCodexHarness(isScript ? process.execPath : override, isScript ? [override] : [], platform);
}

/**
 * Discovers the supported agent harnesses available on this host. Currently supports Codex on Windows (plus an
 * explicit test override via `CLAYTON_TEST_CODEX_EXECUTABLE`).
 */
export async function detectAgentHarnesses(
    platform: NodeJS.Platform,
    environment: Readonly<Record<string, string | undefined>>,
    signal: AbortSignal,
): Promise<readonly DetectedAgentHarness[]> {
    const override = readEnv(environment, platform, "CLAYTON_TEST_CODEX_EXECUTABLE");
    if (override !== undefined && override.length > 0) {
        const harness = await resolveOverrideHarness(override, platform);
        return harness === null ? [] : [harness];
    }
    if (platform !== "win32") {
        return [];
    }
    const codex = await resolveWindowsCodexExecutable(environment, signal);
    return codex === null ? [] : [createCodexHarness(codex, [], platform)];
}
