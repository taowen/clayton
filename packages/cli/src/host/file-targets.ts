import { execFile } from "node:child_process";
import { posix } from "node:path";
import { promisify } from "node:util";
import {
    ClaytonError,
    type DirectoryListing,
    type FileEntry,
    type FileTarget,
    type FileTargetEntry,
    MAX_FILE_BYTES,
} from "@clayton/client";
import { receiveAdbFile, sendAdbFile } from "./adb-files.ts";
import { runAdbShellCommand } from "./adb-shell.ts";
import type { ShellProfile } from "./shell-profiles.ts";

type DeviceProfile = Exclude<ShellProfile, { readonly kind: "host" }>;

export type FileDestination =
    | { readonly kind: "native" }
    | { readonly kind: "device"; readonly profile: DeviceProfile; readonly env: NodeJS.ProcessEnv };

function nativeTarget(platform: NodeJS.Platform): FileTargetEntry | null {
    switch (platform) {
        case "win32":
            return { target: { kind: "windows" }, label: "Windows" };
        case "linux":
            return { target: { kind: "linux" }, label: "Linux" };
        case "darwin":
            return { target: { kind: "macos" }, label: "macOS" };
        default:
            return null;
    }
}

export function describeFileTargets(platform: NodeJS.Platform, profiles: readonly ShellProfile[]): FileTargetEntry[] {
    const native = nativeTarget(platform);
    const entries: FileTargetEntry[] = native === null ? [] : [native];
    for (const profile of profiles) {
        if (profile.kind !== "host") {
            entries.push({ target: { kind: profile.kind, profileId: profile.id }, label: profile.label });
        }
    }
    return entries;
}

export function resolveFileTarget(
    target: FileTarget,
    platform: NodeJS.Platform,
    profiles: readonly ShellProfile[],
    env: NodeJS.ProcessEnv,
): FileDestination {
    if (target.kind === "wsl" || target.kind === "android") {
        const profile = profiles.find((entry) => entry.kind === target.kind && entry.id === target.profileId);
        if (profile !== undefined && profile.kind !== "host") {
            return { kind: "device", profile, env };
        }
    } else if (target.kind === nativeTarget(platform)?.target.kind) {
        return { kind: "native" };
    }
    throw new ClaytonError("file_target_unavailable", "Choose an available file target from the computer list.");
}

type Device = Extract<FileDestination, { readonly kind: "device" }>;
// Serialize publication to a device, including filesystems where only the no-clobber move is available.
const deviceUploads = new Set<string>();

function devicePath(path: string): string {
    if (!posix.isAbsolute(path) || /[\r\n]/u.test(path)) {
        throw new ClaytonError("invalid_file_path", "Choose an absolute path on the selected device.");
    }
    return path;
}

// ADB passes a command line to the device shell. Quote every argument, including the fixed script, as one shell word.
const shellWord = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const run = promisify(execFile);
const reportFailure = `fail() { printf 'clayton-file-error:%s\n' "$1" >&2; exit 1; }
`;

async function deviceCommand(
    device: Device,
    script: string,
    operands: readonly string[],
    signal: AbortSignal,
    bytes?: Buffer,
): Promise<Buffer> {
    const { profile, env } = device;
    const command = ["sh", "-c", reportFailure + script, "clayton-files", ...operands];
    try {
        if (profile.kind === "android") {
            const result = await runAdbShellCommand(profile.serial, env, command.map(shellWord).join(" "), signal);
            if (result.exitCode !== 0) {
                throw new ClaytonError("adb_file_command_failed", "The Android file command failed.", {
                    cause: result,
                });
            }
            return result.stdout;
        }
        const process = run(profile.command, ["--distribution", profile.distribution, "--exec", ...command], {
            env,
            encoding: "buffer",
            maxBuffer: MAX_FILE_BYTES + 1,
            signal,
            windowsHide: true,
        });
        // A device may reject a path before it starts reading input. The process result carries that error.
        process.child.stdin?.on("error", () => undefined);
        process.child.stdin?.end(bytes);
        const { stdout } = await process;
        signal.throwIfAborted();
        return stdout;
    } catch (cause) {
        signal.throwIfAborted();
        const details = cause instanceof ClaytonError && cause.code === "adb_file_command_failed" ? cause.cause : cause;
        const stderr: unknown =
            typeof details === "object" && details !== null ? Reflect.get(details, "stderr") : undefined;
        const marker = Buffer.isBuffer(stderr)
            ? /(?:^|\n)clayton-file-error:(\d+)\r?\n$/u.exec(stderr.toString("utf8"))?.[1]
            : undefined;
        const code =
            marker === undefined && typeof cause === "object" && cause !== null
                ? Reflect.get(cause, "code")
                : Number(marker);
        switch (code) {
            case 65:
                throw new ClaytonError("file_not_found", "This file or folder does not exist on the selected device.", {
                    cause,
                });
            case 66:
                throw new ClaytonError("not_a_file", "Choose a regular file on the selected device.", { cause });
            case 67:
                throw new ClaytonError("file_exists", "A file with this name already exists on the selected device.", {
                    cause,
                });
            case 68:
                throw new ClaytonError("file_integrity_failed", "The device upload failed verification.", { cause });
            case 69:
            case "ERR_CHILD_PROCESS_STDIO_MAXBUFFER":
                throw new ClaytonError("file_too_large", "Files must be 32 MiB or smaller.", { cause });
            case 70:
                throw new ClaytonError("file_changed", "The file changed during download. Try again.", { cause });
            case 71:
                throw new ClaytonError("folder_unavailable", "The selected device could not open this folder.", {
                    cause,
                });
            default:
                throw new ClaytonError(
                    "file_unavailable",
                    "The selected device could not complete the file operation.",
                    { cause },
                );
        }
    }
}

const listDirectory = `
export LC_ALL=C
directory=$(realpath "$1") || fail 65
[ -d "$directory" ] && [ -r "$directory" ] && [ -x "$directory" ] || fail 71
printf '%s\\000' "$directory"
skip=$2
remaining=$3
for entry in "$directory"/* "$directory"/.[!.]* "$directory"/..?*; do
    [ -e "$entry" ] || [ -L "$entry" ] || continue
    if [ "$skip" -gt 0 ]; then skip=$((skip - 1)); continue; fi
    size=0
    if [ -d "$entry" ]; then
        kind=directory
    elif [ -f "$entry" ] && size=$(stat -L -c %s "$entry" 2>/dev/null); then
        kind=file
    else
        kind=other
        size=0
    fi
    printf '%s\\000%s\\000%s\\000' "\${entry##*/}" "$kind" "$size"
    remaining=$((remaining - 1))
    [ "$remaining" -ne 0 ] || break
done
`;

export async function listDeviceDirectory(
    device: Device,
    path: string,
    offset: number,
    signal: AbortSignal,
): Promise<DirectoryListing> {
    const pageSize = 32;
    const output = await deviceCommand(
        device,
        listDirectory,
        [devicePath(path), String(offset), String(pageSize + 1)],
        signal,
    );
    const [location, ...fields] = output.toString("utf8").split("\0");
    if (location === undefined || fields.pop() !== "" || fields.length % 3 !== 0 || fields.length / 3 > pageSize + 1) {
        throw new ClaytonError("folder_unavailable", "The selected device returned an invalid directory listing.");
    }
    const directory = devicePath(location);
    const entries: FileEntry[] = [];
    for (let index = 0; index < Math.min(fields.length, pageSize * 3); index += 3) {
        const [name, kind, rawSize] = fields.slice(index, index + 3);
        const size = Number(rawSize);
        if (
            name === undefined ||
            name.length === 0 ||
            name === "." ||
            name === ".." ||
            /[/\r\n\uFFFD]/u.test(name) ||
            (kind !== "directory" && kind !== "file" && kind !== "other") ||
            rawSize === undefined ||
            !/^\d+$/u.test(rawSize) ||
            !Number.isSafeInteger(size)
        ) {
            continue;
        }
        entries.push({ name, kind, path: posix.join(directory, name), size });
    }
    return {
        kind: "directory",
        path: directory,
        parent: posix.dirname(directory),
        entries,
        next: fields.length / 3 > pageSize ? Math.min(offset + pageSize, 1_000_000) : null,
    };
}

const readScript = `
if [ ! -e "$1" ]; then fail 65; fi
if [ ! -f "$1" ]; then fail 66; fi
before=$(stat -L -c '%s:%Y' "$1") || exit 1
if [ "\${before%%:*}" -gt "$2" ]; then fail 69; fi
head -c "$(( $2 + 1 ))" "$1" || exit 1
after=$(stat -L -c '%s:%Y' "$1") || fail 70
[ "$before" = "$after" ] || fail 70
`;

const prepareUpload = `
directory=$(realpath "$1") || fail 65
[ -d "$directory" ] || fail 65
destination="\${directory%/}/$2"
expected="$3"
replace="$4"
if [ -e "$destination" ] || [ -L "$destination" ]; then
    [ "$replace" = yes ] || fail 67
    [ -f "$destination" ] && [ ! -L "$destination" ] || fail 66
fi
umask 077
temporary=$(mktemp "\${directory%/}/.clayton-upload.XXXXXXXX") || exit 1
`;

const cleanupUpload = `
trap 'rm -f "$temporary"' EXIT
trap 'exit 1' HUP INT TERM
`;

const publishUpload = `
actual=$(sha256sum < "$temporary") || exit 1
[ "\${actual%% *}" = "$expected" ] || fail 68
if [ "$replace" = yes ]; then
    if [ -e "$destination" ] || [ -L "$destination" ]; then
        [ -f "$destination" ] && [ ! -L "$destination" ] || fail 66
        mode=$(stat -c %a "$destination") || exit 1
        chmod "$mode" "$temporary" || exit 1
    fi
    mv -fT "$temporary" "$destination" || exit 1
else
    if ! ln -T "$temporary" "$destination" 2>/dev/null; then
        [ ! -e "$destination" ] && [ ! -L "$destination" ] || fail 67
        mv -nT "$temporary" "$destination" || exit 1
        [ ! -e "$temporary" ] || fail 67
    fi
fi
printf '%s' "$destination"
`;

const writeWsl = `${prepareUpload}${cleanupUpload}
cat > "$temporary" || exit 1
${publishUpload}`;

const readMetadata = `
if [ ! -e "$1" ]; then fail 65; fi
if [ ! -f "$1" ]; then fail 66; fi
stat -L -c '%s:%Y' "$1"
`;

export async function readDeviceFile(device: Device, path: string, signal: AbortSignal): Promise<Buffer> {
    const requested = devicePath(path);
    if (device.profile.kind === "android") {
        const before = await deviceCommand(device, readMetadata, [requested], signal);
        const size = Number(/^(\d+):-?\d+\s*$/u.exec(before.toString("ascii"))?.[1]);
        if (!Number.isSafeInteger(size)) {
            throw new ClaytonError("file_unavailable", "Could not determine the size of the Android file.");
        }
        if (size > MAX_FILE_BYTES) {
            throw new ClaytonError("file_too_large", "Files must be 32 MiB or smaller.");
        }
        const bytes = await receiveAdbFile(device.profile.serial, device.env, requested, size, signal);
        const after = await deviceCommand(device, readMetadata, [requested], signal);
        if (!before.equals(after)) {
            throw new ClaytonError("file_changed", "The Android file changed during download. Try again.");
        }
        return bytes;
    }
    const bytes = await deviceCommand(device, readScript, [requested, String(MAX_FILE_BYTES)], signal);
    if (bytes.byteLength > MAX_FILE_BYTES) {
        throw new ClaytonError("file_too_large", "Files must be 32 MiB or smaller.");
    }
    return bytes;
}

export async function writeDeviceFile(
    device: Device,
    file: { readonly directory: string; readonly name: string; readonly hash: string; readonly replace: boolean },
    bytes: Buffer,
    signal: AbortSignal,
): Promise<string> {
    signal.throwIfAborted();
    const id = device.profile.id;
    if (deviceUploads.has(id)) {
        throw new ClaytonError("files_busy", "Another file is being saved to the selected device.");
    }
    deviceUploads.add(id);
    try {
        const replace = file.replace ? "yes" : "no";
        const operands = [devicePath(file.directory), file.name, file.hash, replace];
        if (device.profile.kind === "android") {
            const output = await deviceCommand(device, `${prepareUpload}\nprintf '%s' "$temporary"`, operands, signal);
            const temporary = devicePath(output.toString("utf8"));
            if (!/^\.clayton-upload\.[A-Za-z0-9]{8}$/u.test(posix.basename(temporary))) {
                throw new ClaytonError("file_unavailable", "ADB returned an invalid temporary path for this upload.");
            }
            try {
                await sendAdbFile(device.profile.serial, device.env, temporary, bytes, signal);
                const publish = `temporary="$1"; destination="$2"; expected="$3"; replace="$4"\n${cleanupUpload}${publishUpload}`;
                const result = await deviceCommand(
                    device,
                    publish,
                    [temporary, posix.join(posix.dirname(temporary), file.name), file.hash, replace],
                    signal,
                );
                return devicePath(result.toString("utf8"));
            } finally {
                await deviceCommand(device, 'rm -f "$1"', [temporary], AbortSignal.timeout(5000)).catch(
                    () => undefined,
                );
            }
        }
        const result = await deviceCommand(device, writeWsl, operands, signal, bytes);
        return devicePath(result.toString("utf8"));
    } finally {
        deviceUploads.delete(id);
    }
}
