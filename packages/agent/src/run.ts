import { ClaytonError, ClaytonTimeoutError, encodeBase64Url, generateIdentifier } from "@clayton/client";
import { downloadIn } from "./files.ts";
import { performInteraction, type TerminalSource } from "./interaction.ts";
import type { TerminalScreen } from "./terminal.ts";

/** A script to run in a child process of the terminal's shell, and how long it may take. */
export interface RunOptions {
    /** `powershell` runs in PowerShell and Command Prompt terminals; `sh` runs in sh, bash and zsh terminals. */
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
const MAX_LINE = { powershell: 30_000, cmd: 8_000, posix: 4_000 } as const;

type Shell = keyof typeof MAX_LINE;

/** Older hosts only report a display string. Read its first command without guessing from later arguments. */
function legacyExecutable(sharedProgram: string | null): string {
    const program = sharedProgram?.trim() ?? "";
    const quoted = /^"([^"]+)"/u.exec(program)?.[1];
    const windowsPath = /^(?:[a-z]:[\\/]|\\\\)[^"]+?\.(?:exe|cmd|bat|com)(?=\s|$)/iu.exec(program)?.[0];
    return quoted ?? windowsPath ?? /^\S+/u.exec(program)?.[0] ?? "";
}

function shellNamed(path: string): Shell | null {
    const executable = path
        .split(/[\\/]/u)
        .pop()
        ?.toLowerCase()
        .replace(/\.exe$/u, "");
    switch (executable) {
        case "pwsh":
        case "powershell":
            return "powershell";
        case "cmd":
            return "cmd";
        case "sh":
        case "bash":
        case "zsh":
        case "dash":
        case "ash":
        case "ksh":
            return "posix";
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
        "try { & $s *>&1 | ForEach-Object { $w.WriteLine((($_ | Out-String -Width 4096) -replace '(\r?\n)+$', '')) }; $c = $LASTEXITCODE }",
        "catch { $w.WriteLine(($_ | Out-String -Width 4096)); $c = 1 }",
        "$w.Dispose()",
        "Remove-Item -LiteralPath $s -ErrorAction SilentlyContinue",
        "exit $c",
    ].join("\n");
}

/** The line typed into the terminal, and the one that removes the captured output afterwards. */
function commands(shell: Shell, language: RunOptions["language"], id: string, script: string) {
    const unsupported = () =>
        new ClaytonError(
            "run_unsupported",
            `A ${language} script cannot run in this terminal. Use ${shell === "posix" ? "sh" : "powershell"}.`,
        );
    const marker = `CLAYTON-RUN-${id}`;
    const done = `CLAYTON-DONE-${id}`;
    if (language === "powershell") {
        const child = base64(utf16le(powerShellChild(id, script)));
        const flags = `-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand ${child}`;
        const output = `clayton-run-${id}.txt`;
        if (shell === "powershell") {
            // The typed line splits the marker so its own echo never counts as the result.
            return {
                run: `& (Get-Process -Id $PID).Path ${flags}; ('CLAYTON-RUN-' + '${id} ' + $LASTEXITCODE + ' ' + [IO.Path]::GetTempPath())`,
                cleanup: `Remove-Item -LiteralPath (Join-Path ([IO.Path]::GetTempPath()) '${output}') -ErrorAction SilentlyContinue; ('CLAYTON-DONE-' + '${id}')`,
                marker,
                done,
            };
        }
        if (shell === "cmd") {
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
    if (shell !== "posix") {
        throw unsupported();
    }
    const base = `\${TMPDIR:-/tmp}/clayton-run-${id}`;
    const encoded = base64(new TextEncoder().encode(script));
    return {
        run:
            `printf %s ${encoded} > "${base}.b64"; { base64 -d < "${base}.b64" || base64 -D < "${base}.b64"; } > "${base}.sh" 2>/dev/null; ` +
            `sh "${base}.sh" > "${base}.txt" 2>&1; echo "CLAYTON""-RUN-${id} $? \${TMPDIR:-/tmp}/"; rm -f "${base}.b64" "${base}.sh"`,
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
    const shell = shellNamed(terminal.sharedExecutable() ?? legacyExecutable(terminal.sharedProgram()));
    if (shell === null) {
        throw new ClaytonError(
            "run_unsupported",
            "This terminal does not run a shell that run() supports: PowerShell, Command Prompt, sh, bash or zsh.",
        );
    }
    const id = generateIdentifier()
        .replace(/[^0-9a-z]/giu, "")
        .slice(0, 12)
        .toLowerCase();
    const line = commands(shell, options.language, id, options.script);
    if (line.run.length > MAX_LINE[shell]) {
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
    const path = `${reported[2]}clayton-run-${id}.txt`;
    const signal = AbortSignal.any([
        AbortSignal.timeout(CLEANUP_MILLISECONDS),
        ...(options.signal === undefined ? [] : [options.signal]),
    ]);
    const { bytes } = await downloadIn(source.current(), path, signal);
    await performInteraction(source, {
        text: line.cleanup,
        keys: ["enter"],
        waitFor: { text: line.done },
        timeoutMilliseconds: CLEANUP_MILLISECONDS,
    });
    return { exitCode: Number(reported[1]), output: decodeOutput(bytes) };
}
