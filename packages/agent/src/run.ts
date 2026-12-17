import { ClaytonError, ClaytonTimeoutError, encodeBase64Url, generateIdentifier } from "@clayton/client";
import { downloadIn } from "./files.ts";
import { performInteraction, type TerminalSource } from "./interaction.ts";
import type { TerminalScreen } from "./terminal.ts";

/** A script to run in a child process of the terminal's shell, and how long it may take. */
export interface RunOptions {
    /** `powershell` runs in PowerShell and Command Prompt terminals; `sh` runs in sh, bash, zsh and WSL terminals. */
    readonly language: "powershell" | "sh";
    /** The script exactly as written; quotes and special characters need no escaping. */
    readonly script: string;
    /** How long the script may run: 120 seconds by default, at most 600. */
    readonly timeoutMilliseconds?: number;
    /** Aborting it stops waiting with `operation_cancelled`; the script keeps running in the terminal. */
    readonly signal?: AbortSignal;
}

export interface RunResult {
    readonly exitCode: number;
    /** Everything the script wrote, standard output and errors interleaved, decoded as UTF-8. */
    readonly output: string;
}

const DEFAULT_RUN_MILLISECONDS = 120_000;
const MAX_RUN_MILLISECONDS = 600_000;
const CLEANUP_MILLISECONDS = 30_000;
/** Longest line each shell reliably accepts as typed input: cmd stops at 8191 characters, dash at 4095. */
const MAX_LINE = {
    powershell: 30_000,
    cmd: 8_000,
    posix: 4_000,
    "windows-posix": 4_000,
    wsl: 4_000,
} as const;

type ShellTarget =
    | { readonly kind: "powershell" }
    | { readonly kind: "cmd" }
    | { readonly kind: "posix" }
    | { readonly kind: "windows-posix" }
    | { readonly kind: "wsl"; readonly distribution: string };

/** Older hosts only report a display string. Read its first command without guessing from later arguments. */
function legacyExecutable(sharedProgram: string | null): string {
    const program = sharedProgram?.trim() ?? "";
    const quoted = /^"([^"]+)"/u.exec(program)?.[1];
    const windowsPath = /^(?:[a-z]:[\\/]|\\\\)[^"]+?(?:\.(?:exe|cmd|bat|com))(?=\s|$)/iu.exec(program)?.[0];
    return quoted ?? windowsPath ?? /^\S+/u.exec(program)?.[0] ?? "";
}

function executableName(path: string): string | undefined {
    return path
        .split(/[\\/]/u)
        .pop()
        ?.toLowerCase()
        .replace(/\.exe$/u, "");
}

function isWindowsPath(path: string): boolean {
    return /^(?:[a-z]:[\\/]|\\\\)/iu.test(path);
}

/**
 * The distribution a `wsl.exe --distribution <name>` terminal runs in, or null when the terminal is not a WSL one or
 * does not name its distribution. Its shell is a POSIX shell, and its files are reachable from Windows as
 * `\\wsl.localhost\<name>\…`, which is how the host reads a script's output.
 */
function wslDistribution(executable: string, sharedProgram: string | null): string | null {
    if (executableName(executable) !== "wsl") {
        return null;
    }
    const name = /(?:^|\s)(?:--distribution|-d)[ =]+(?:"([^"]+)"|(.+?)(?=\s+--cd(?:\s|$))|(\S+))/u.exec(
        sharedProgram ?? "",
    );
    return name?.[1] ?? name?.[2] ?? name?.[3] ?? null;
}

function detectShellTarget(
    executable: string,
    sharedProgram: string | null,
    filesRoot: string | null,
): ShellTarget | null {
    const distribution = wslDistribution(executable, sharedProgram);
    if (distribution !== null) {
        return { kind: "wsl", distribution };
    }
    switch (executableName(executable)) {
        case "pwsh":
        case "powershell":
            return { kind: "powershell" };
        case "cmd":
            return { kind: "cmd" };
        case "sh":
        case "bash":
        case "zsh":
        case "dash":
        case "ash":
        case "ksh":
            return /\.exe$/iu.test(executable) ||
                isWindowsPath(executable) ||
                (filesRoot !== null && isWindowsPath(filesRoot))
                ? { kind: "windows-posix" }
                : { kind: "posix" };
        default:
            return null;
    }
}

/** Standard, padded Base64, which every shell's decoder accepts: three bytes become four characters. */
function base64(bytes: Uint8Array): string {
    return encodeBase64Url(bytes).replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((3 - (bytes.length % 3)) % 3);
}

/**
 * The PowerShell a child process runs: it saves the script as a file, so `exit` ends only the script, runs it, and
 * writes everything into one UTF-8 file: every PowerShell stream, and text written straight to the console.
 */
function powerShellChild(id: string, script: string): string {
    const encoded = base64(new TextEncoder().encode(script));
    return [
        "$ErrorActionPreference = 'Continue'",
        "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
        "$t = [IO.Path]::GetTempPath()",
        `$s = Join-Path $t 'clayton-run-${id}.ps1'`,
        `$o = Join-Path $t 'clayton-run-${id}.txt'`,
        `[IO.File]::WriteAllText($s, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encoded}')), (New-Object Text.UTF8Encoding $true))`,
        "$w = New-Object IO.StreamWriter($o, $false, (New-Object Text.UTF8Encoding $false))",
        "$w.AutoFlush = $true",
        "[Console]::SetOut($w)",
        "[Console]::SetError($w)",
        "$global:LASTEXITCODE = 0",
        "$c = 0",
        "try { & $s *>&1 | Out-String -Stream -Width 4096 | ForEach-Object { $w.WriteLine($_) }; $c = $LASTEXITCODE }",
        "catch { $w.WriteLine(($_ | Out-String -Width 4096)); $c = 1 }",
        "$w.Dispose()",
        "Remove-Item -LiteralPath $s -ErrorAction SilentlyContinue",
        "exit $c",
    ].join("\n");
}

/** The line typed into the terminal, and the one that removes the captured output afterwards. */
function commands(target: ShellTarget, language: RunOptions["language"], id: string, script: string) {
    const isPosix = target.kind === "posix" || target.kind === "windows-posix" || target.kind === "wsl";
    const unsupported = () =>
        new ClaytonError(
            "run_unsupported",
            `A ${language} script cannot run in this terminal. Use ${isPosix ? "sh" : "powershell"}.`,
        );
    const marker = `CLAYTON-RUN-${id}`;
    const done = `CLAYTON-DONE-${id}`;
    if (language === "powershell") {
        const child = base64(utf16le(powerShellChild(id, script)));
        const flags = `-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${child}`;
        const output = `clayton-run-${id}.txt`;
        if (target.kind === "powershell") {
            // The typed line splits the marker so its own echo never counts as the result.
            return {
                run: `& (Get-Process -Id $PID).Path ${flags}; ('CLAYTON-RUN-' + '${id} ' + $LASTEXITCODE + ' ' + [IO.Path]::GetTempPath())`,
                cleanup: `Remove-Item -LiteralPath (Join-Path ([IO.Path]::GetTempPath()) '${output}') -ErrorAction SilentlyContinue; ('CLAYTON-DONE-' + '${id}')`,
                marker,
                done,
            };
        }
        if (target.kind === "cmd") {
            // `call` expands ERRORLEVEL after the child exits; the caret keeps the first expansion from doing it early.
            return {
                run: `powershell.exe ${flags} & call echo CLAYTON^-RUN-${id} %^ERRORLEVEL% %TEMP%\\`,
                cleanup: `del /q "%TEMP%\\${output}" 2>nul & echo CLAYTON^-DONE-${id}`,
                marker,
                done,
            };
        }
        throw unsupported();
    }
    if (!isPosix) {
        throw unsupported();
    }
    const base = `\${TMPDIR:-/tmp}/clayton-run-${id}`;
    const encoded = base64(new TextEncoder().encode(script));
    // POSIX shells on Windows (Git Bash, MSYS2, Cygwin) use virtual paths like /tmp; convert to a host path for download.
    const resolveDirectory =
        target.kind === "windows-posix"
            ? `d=$(cygpath -m "\${TMPDIR:-/tmp}" 2>/dev/null || (cd "\${TMPDIR:-/tmp}" >/dev/null 2>&1 && pwd -W 2>/dev/null) || printf %s "\${TMPDIR:-/tmp}")`
            : `d=$(cd "\${TMPDIR:-/tmp}" >/dev/null 2>&1 && pwd 2>/dev/null || printf %s "\${TMPDIR:-/tmp}")`;
    return {
        run:
            `printf %s ${encoded} > "${base}.b64"; { base64 -d < "${base}.b64" || base64 -D < "${base}.b64"; } > "${base}.sh" 2>/dev/null; ` +
            `sh "${base}.sh" > "${base}.txt" 2>&1; c=$?; ${resolveDirectory}; ` +
            `printf 'CLAYTON''-RUN-${id} %s %s/\\n' "$c" "\${d%/}"; rm -f "${base}.b64" "${base}.sh"`,
        cleanup: `rm -f "${base}.txt"; echo "CLAYTON""-DONE-${id}"`,
        marker,
        done,
    };
}

/** PowerShell's `-EncodedCommand` takes Base64 of the command in UTF-16LE. */
function utf16le(text: string): Uint8Array {
    const bytes = new Uint8Array(text.length * 2);
    for (let index = 0; index < text.length; index += 1) {
        const unit = text.charCodeAt(index);
        bytes[index * 2] = unit & 0xff;
        bytes[index * 2 + 1] = unit >> 8;
    }
    return bytes;
}

/** Rows of the screen with rows the terminal wrapped joined back into the lines the program wrote. */
function logicalLines(screen: TerminalScreen): string[] {
    const lines: string[] = [];
    let current = "";
    for (const row of [...screen.history, ...screen.lines]) {
        current += row;
        if (row.length < screen.cols) {
            lines.push(current);
            current = "";
        }
    }
    if (current !== "") {
        lines.push(current);
    }
    return lines;
}

function decodeOutput(bytes: Uint8Array): string {
    const text = new TextDecoder("utf-8").decode(bytes);
    return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

/**
 * Runs a script in a child process of the terminal's shell and returns its exit code and complete output. The script
 * travels encoded, so it needs no quoting; the person watching sees one command line and the result marker.
 */
export async function runScript(source: TerminalSource, options: RunOptions): Promise<RunResult> {
    const terminal = source.current();
    const executable = terminal.sharedExecutable() ?? legacyExecutable(terminal.sharedProgram());
    const target = detectShellTarget(executable, terminal.sharedProgram(), terminal.files()?.root() ?? null);
    if (target === null) {
        throw new ClaytonError(
            "run_unsupported",
            "This terminal does not run a shell that run() supports: PowerShell, Command Prompt, sh, bash, zsh or a WSL distribution.",
        );
    }
    const id = generateIdentifier()
        .replace(/[^0-9a-z]/giu, "")
        .slice(0, 12)
        .toLowerCase();
    const line = commands(target, options.language, id, options.script);
    if (line.run.length > MAX_LINE[target.kind]) {
        throw new ClaytonError(
            "script_too_long",
            "The script is too long to type into this terminal. Upload it as a file and run a short script that runs it.",
        );
    }
    const timeoutMilliseconds = Math.min(options.timeoutMilliseconds ?? DEFAULT_RUN_MILLISECONDS, MAX_RUN_MILLISECONDS);
    const result = await performInteraction(source, {
        text: line.run,
        keys: ["enter"],
        waitFor: { text: `${line.marker} ` },
        timeoutMilliseconds,
        history: 50,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (result.waited !== "text-appeared") {
        throw new ClaytonTimeoutError("run");
    }
    const pattern = new RegExp(`${line.marker} (-?\\d+) (.+[\\\\/])\\s*$`, "u");
    const reported = logicalLines(result.screen)
        .map((text) => pattern.exec(text.trimEnd()))
        .findLast((match) => match !== null);
    if (reported === undefined || reported[1] === undefined || reported[2] === undefined) {
        throw new ClaytonError(
            "run_failed",
            "The script finished, but its result could not be read from the terminal.",
        );
    }
    // A WSL script writes into the distribution's own filesystem, which Windows reaches through its network share.
    const directory =
        target.kind === "wsl"
            ? `\\\\wsl.localhost\\${target.distribution}${reported[2].replaceAll("/", "\\")}`
            : reported[2];
    const path = `${directory}clayton-run-${id}.txt`;
    const signal = AbortSignal.any([
        AbortSignal.timeout(CLEANUP_MILLISECONDS),
        ...(options.signal === undefined ? [] : [options.signal]),
    ]);
    const cleanup = () =>
        performInteraction(source, {
            text: line.cleanup,
            keys: ["enter"],
            waitFor: { text: line.done },
            timeoutMilliseconds: CLEANUP_MILLISECONDS,
        });
    let bytes: Uint8Array;
    try {
        ({ bytes } = await downloadIn(source.current(), path, signal));
    } catch (error) {
        const fatal =
            error instanceof ClaytonError &&
            (error.code === "access_ended" ||
                error.code === "connection_lost" ||
                error.code === "host_offline" ||
                error.code === "operation_cancelled" ||
                error.code === "session_closed");
        if (!fatal && options.signal?.aborted !== true) {
            await cleanup().catch(() => undefined);
        }
        throw error;
    }
    await cleanup();
    return { exitCode: Number(reported[1]), output: decodeOutput(bytes) };
}
