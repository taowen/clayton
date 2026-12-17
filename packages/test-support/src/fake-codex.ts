import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const FAKE_CODEX_SCRIPT = String.raw`import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
let mode = "new";
let index = 0;
if (args[0] === "resume") {
    mode = "resume";
    index = 1;
}

let cwd = process.cwd();
let resumeId = "";
let prompt = "";
while (index < args.length) {
    const token = args[index];
    if (token === "-C" || token === "--cd") {
        cwd = args[index + 1] ?? cwd;
        index += 2;
        continue;
    }
    if (token === "--") {
        prompt = args.slice(index + 1).join(" ");
        break;
    }
    if (mode === "resume" && resumeId.length === 0) {
        resumeId = token;
    } else if (prompt.length === 0) {
        prompt = token;
    }
    index += 1;
}

const sessionsRoot = join(
    process.env.CODEX_HOME || join(process.env.USERPROFILE || process.env.HOME || homedir(), ".codex"),
    "sessions",
);

function pad(value) {
    return String(value).padStart(2, "0");
}

function findRollout(root, sessionId) {
    let entries;
    try {
        entries = readdirSync(root, { withFileTypes: true });
    } catch {
        return null;
    }
    for (const entry of entries) {
        const full = join(root, entry.name);
        if (entry.isDirectory()) {
            const nested = findRollout(full, sessionId);
            if (nested !== null) {
                return nested;
            }
        } else if (entry.name.startsWith("rollout-") && entry.name.endsWith("-" + sessionId + ".jsonl")) {
            return full;
        }
    }
    return null;
}

function appendTurn(filePath, userText, assistantText) {
    const timestamp = new Date().toISOString();
    const lines = [
        JSON.stringify({
            timestamp,
            type: "event_msg",
            payload: { type: "user_message", message: userText },
        }),
        JSON.stringify({
            timestamp,
            type: "response_item",
            payload: {
                type: "message",
                role: "assistant",
                content: [{ type: "output_text", text: assistantText }],
            },
        }),
    ];
    appendFileSync(filePath, lines.join("\n") + "\n", "utf8");
}

let sessionId;
let rolloutPath;
if (mode === "resume") {
    sessionId = resumeId;
    rolloutPath = findRollout(sessionsRoot, sessionId);
    if (rolloutPath === null) {
        process.stderr.write("Session not found: " + sessionId + "\n");
        process.exit(1);
    }
    appendTurn(rolloutPath, prompt, "Resumed reply: " + prompt);
} else {
    sessionId = randomUUID();
    const now = new Date();
    const dir = join(sessionsRoot, String(now.getFullYear()), pad(now.getMonth() + 1), pad(now.getDate()));
    mkdirSync(dir, { recursive: true });
    const stamp =
        String(now.getFullYear()) +
        "-" +
        pad(now.getMonth() + 1) +
        "-" +
        pad(now.getDate()) +
        "T" +
        pad(now.getHours()) +
        "-" +
        pad(now.getMinutes()) +
        "-" +
        pad(now.getSeconds());
    rolloutPath = join(dir, "rollout-" + stamp + "-" + sessionId + ".jsonl");
    const timestamp = now.toISOString();
    writeFileSync(
        rolloutPath,
        JSON.stringify({
            timestamp,
            type: "session_meta",
            payload: { id: sessionId, timestamp, cwd },
        }) + "\n",
        "utf8",
    );
    appendTurn(rolloutPath, prompt, "Fake Codex reply: " + prompt);
}

if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdout.write("\u001b[?2004h");
}
process.stdout.write("READY " + sessionId + "\n");

const PASTE_START = "\u001b[200~";
const PASTE_END = "\u001b[201~";
let raw = "";
let inPaste = false;
let promptBuffer = "";

function partialMarkerLength(text) {
    for (let len = Math.min(text.length, Math.max(PASTE_START.length, PASTE_END.length) - 1); len > 0; len -= 1) {
        const tail = text.slice(-len);
        if (PASTE_START.startsWith(tail) || PASTE_END.startsWith(tail)) {
            return len;
        }
    }
    return 0;
}

function submitBuffered() {
    const submitted = promptBuffer.replace(/\r\n?/gu, "\n").trim();
    promptBuffer = "";
    if (submitted.length === 0) {
        return;
    }
    appendTurn(rolloutPath, submitted, "Follow-up reply: " + submitted);
    process.stdout.write("RECEIVED\n");
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
    raw += chunk;
    while (raw.length > 0) {
        if (raw.startsWith(PASTE_START)) {
            inPaste = true;
            raw = raw.slice(PASTE_START.length);
            continue;
        }
        if (raw.startsWith(PASTE_END)) {
            inPaste = false;
            raw = raw.slice(PASTE_END.length);
            continue;
        }
        const nextEscape = raw.indexOf("\u001b");
        if (nextEscape === 0) {
            const partial = partialMarkerLength(raw);
            if (partial === raw.length) {
                break;
            }
            raw = raw.slice(1);
            continue;
        }
        const slice = nextEscape === -1 ? raw : raw.slice(0, nextEscape);
        raw = nextEscape === -1 ? "" : raw.slice(nextEscape);
        if (inPaste) {
            promptBuffer += slice;
            continue;
        }
        for (const ch of slice) {
            if (ch === "\r" || ch === "\n") {
                submitBuffered();
            } else if (ch === "\u0003") {
                process.exit(0);
            } else {
                promptBuffer += ch;
            }
        }
    }
});
process.stdin.resume();
const keepAlive = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => {
    clearInterval(keepAlive);
    process.exit(0);
});
process.on("SIGINT", () => {
    clearInterval(keepAlive);
    process.exit(0);
});
`;

/** Writes a deterministic Codex-compatible test harness script for integration tests. */
export async function writeFakeCodexHarness(directory: string): Promise<string> {
    const path = join(directory, "fake-codex.mjs");
    await writeFile(path, FAKE_CODEX_SCRIPT, "utf8");
    return path;
}
