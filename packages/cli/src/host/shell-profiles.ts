import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { posix, win32 } from "node:path";
import { promisify } from "node:util";
import { MAX_SHELL_PROFILES } from "@clayton/client";

interface ShellProfileCommand {
    readonly id: string;
    readonly label: string;
    readonly command: string;
    readonly args: readonly string[];
}

export type ShellProfile = ShellProfileCommand &
    (
        | { readonly kind: "host" }
        | { readonly kind: "wsl"; readonly distribution: string }
        | { readonly kind: "android"; readonly serial: string }
    );

const run = promisify(execFile);

async function adbShellProfiles(
    command: string,
    environment: NodeJS.ProcessEnv,
    signal: AbortSignal,
): Promise<readonly ShellProfile[]> {
    const output = await run(command, ["devices", "-l"], {
        env: environment,
        signal,
        timeout: 3000,
        maxBuffer: 256 * 1024,
        windowsHide: true,
    }).then(
        ({ stdout }) => stdout,
        () => "",
    );
    signal.throwIfAborted();

    const profiles = new Map<string, ShellProfile>();
    for (const line of output.split(/\r?\n/u)) {
        const [serial, state, ...details] = line.trim().split(/\s+/u);
        if (
            state !== "device" ||
            serial === undefined ||
            !/^[A-Za-z0-9[][A-Za-z0-9._:[\]%-]{0,127}$/u.test(serial) ||
            profiles.has(serial)
        ) {
            continue;
        }
        const model = details.find((field) => /^model:[A-Za-z0-9._-]{1,64}$/u.test(field))?.slice("model:".length);
        const name = model?.replaceAll("_", " ").slice(0, 160 - "ADB ·  ()".length - serial.length);
        profiles.set(serial, {
            kind: "android",
            serial,
            id: `adb:${createHash("sha256").update(serial).digest("hex")}`,
            label: `ADB · ${name === undefined ? serial : `${name} (${serial})`}`,
            command,
            args: ["-s", serial, "shell", "-tt"],
        });
    }
    return [...profiles.values()];
}

export async function detectShellProfiles(
    platform: NodeJS.Platform,
    environment: NodeJS.ProcessEnv,
    signal: AbortSignal,
): Promise<readonly ShellProfile[]> {
    const env = (name: string) =>
        Object.entries(environment).find(([key]) =>
            platform === "win32" ? key.toUpperCase() === name.toUpperCase() : key === name,
        )?.[1];
    const path = platform === "win32" ? win32 : posix;
    const search = (env("PATH") ?? "").split(path.delimiter).map((directory) => directory.replace(/^"|"$/gu, ""));
    const locate = async (name: string, directories: readonly string[]) => {
        for (const directory of directories) {
            signal.throwIfAborted();
            if (path.isAbsolute(directory)) {
                const candidate = path.join(directory, name);
                if (
                    await access(candidate, constants.X_OK).then(
                        () => true,
                        () => false,
                    )
                ) {
                    return candidate;
                }
            }
        }
        return null;
    };
    const results: ShellProfile[] = [];
    const sdk = [env("ANDROID_HOME"), env("ANDROID_SDK_ROOT")];
    const addAdb = async () => {
        const command = await locate(platform === "win32" ? "adb.exe" : "adb", [
            ...search,
            ...sdk.flatMap((root) =>
                root !== undefined && path.isAbsolute(root) ? [path.join(root, "platform-tools")] : [],
            ),
        ]);
        if (command !== null) {
            const devices = await adbShellProfiles(command, environment, signal);
            results.push(...devices.slice(0, MAX_SHELL_PROFILES - results.length));
        }
    };
    const add = async (id: string, label: string, name: string, directories: readonly string[]) => {
        const command = await locate(name, directories);
        if (command !== null) {
            results.push({ kind: "host", id, label, command, args: [] });
        }
    };
    if (platform !== "win32") {
        const directories = [...search, "/bin", "/usr/bin"];
        for (const [name, label] of [
            ["bash", "Bash"],
            ["zsh", "Zsh"],
            ["fish", "Fish"],
            ["sh", "sh"],
            ["pwsh", "PowerShell 7"],
        ] as const) {
            await add(name, label, name, directories);
        }
        await addAdb();
        return results;
    }

    const systemRoot = env("SystemRoot") ?? "C:\\Windows";
    const system = path.join(systemRoot, "System32");
    const programs = [env("ProgramFiles"), env("ProgramFiles(x86)")].filter((value) => value !== undefined);
    await add("cmd", "Command Prompt", "cmd.exe", [system]);
    await add("powershell", "Windows PowerShell 5.1", "powershell.exe", [
        path.join(system, "WindowsPowerShell", "v1.0"),
    ]);
    await add("pwsh", "PowerShell 7", "pwsh.exe", [
        ...programs.map((directory) => path.join(directory, "PowerShell", "7")),
        ...search,
    ]);
    const git = await locate("git.exe", search);
    await add("git-bash", "Git Bash", "bash.exe", [
        ...programs.map((directory) => path.join(directory, "Git", "bin")),
        ...(git === null ? [] : [path.join(path.dirname(path.dirname(git)), "bin")]),
    ]);

    const wsl = await locate("wsl.exe", [system]);
    if (wsl !== null) {
        const list = await run(wsl, ["--list", "--quiet"], {
            timeout: 5000,
            signal,
            encoding: "buffer",
            windowsHide: true,
        }).then(
            ({ stdout }) => stdout,
            () => Buffer.alloc(0),
        );
        signal.throwIfAborted();
        const lines = list
            .toString(list.includes(0) ? "utf16le" : "utf8")
            .replace(/^\uFEFF/u, "")
            .split(/\r?\n/u);
        const distributions = [
            ...new Set(
                lines.map((line) => line.trim()).filter((name) => /^[\p{L}\p{N}][\p{L}\p{N}_. -]{0,70}$/u.test(name)),
            ),
        ];
        for (const name of distributions.slice(0, MAX_SHELL_PROFILES - results.length)) {
            results.push({
                kind: "wsl",
                distribution: name,
                id: `wsl:${name}`,
                label: `WSL · ${name}`,
                command: wsl,
                args: ["--distribution", name, "--cd", "~"],
            });
        }
    }
    await addAdb();
    return results;
}
