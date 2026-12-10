import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { ClaytonError, computerIdSchema, encryptionSecretSchema, secretSchema } from "@clayton/client";
import * as v from "valibot";

/**
 * What an agent keeps after joining: everything needed to use the terminal again. It is a secret, like the link it
 * came from. Store it privately; never print, log, commit or forward it.
 */
const accessFields = {
    version: v.literal(1),
    origin: v.pipe(v.string(), v.url()),
    computerId: computerIdSchema,
    deviceId: computerIdSchema,
    deviceCredential: secretSchema("deviceCredential"),
    encryptionSecret: encryptionSecretSchema,
    accessExpiresAt: v.pipe(v.number(), v.integer()),
};
const terminalAccessSchema = v.object(accessFields);
export type TerminalAccess = v.InferOutput<typeof terminalAccessSchema>;

const computerAccessSchema = v.object({
    ...accessFields,
    scope: v.literal("computer"),
    origin: v.pipe(
        accessFields.origin,
        v.check((value) => {
            if (!URL.canParse(value)) {
                return false;
            }
            const url = new URL(value);
            return (
                url.origin === value &&
                (url.protocol === "https:" ||
                    (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
            );
        }),
    ),
});
export type ComputerAccess = v.InferOutput<typeof computerAccessSchema>;

export function parseAccess(value: unknown): TerminalAccess {
    const parsed = v.safeParse(terminalAccessSchema, value);
    if (
        !parsed.success ||
        (typeof value === "object" && value !== null && Reflect.get(value, "scope") === "computer")
    ) {
        throw new ClaytonError("invalid_access", "The access object is not one joinTerminal returned.");
    }
    return parsed.output;
}

export function parseComputerAccess(value: unknown): ComputerAccess {
    const parsed = v.safeParse(computerAccessSchema, value);
    if (!parsed.success) {
        throw new ClaytonError("invalid_access", "The access object is not one joinComputer returned.");
    }
    return parsed.output;
}

/**
 * Saves access to a file only this account can read, creating its directory privately. Each step of an agent's work
 * can then run as its own process and `loadAccess` it again.
 */
export async function saveAccess(path: string, access: TerminalAccess): Promise<void> {
    await writeAccess(path, parseAccess(access));
}

export async function saveComputerAccess(path: string, access: ComputerAccess): Promise<void> {
    await writeAccess(path, parseComputerAccess(access));
}

async function writeAccess(path: string, access: TerminalAccess | ComputerAccess): Promise<void> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // Write a private temporary file, then rename it into place so a reader never sees a partial file.
    const temporary = `${path}.${randomUUID()}.tmp`;
    const handle = await open(temporary, "wx", 0o600);
    try {
        try {
            await handle.writeFile(`${JSON.stringify(access, undefined, 2)}\n`);
            await chmod(temporary, 0o600);
        } finally {
            await handle.close();
        }
        await rename(temporary, path);
    } catch (cause) {
        await unlink(temporary).catch(() => undefined);
        throw cause;
    }
}

/** Loads access saved by `saveAccess`, validating it like any other untrusted input. */
export async function loadAccess(path: string): Promise<TerminalAccess> {
    return parseAccess(await readAccess(path));
}

export async function loadComputerAccess(path: string): Promise<ComputerAccess> {
    return parseComputerAccess(await readAccess(path));
}

async function readAccess(path: string): Promise<unknown> {
    try {
        return JSON.parse(await readFile(path, "utf8"));
    } catch (cause) {
        throw new ClaytonError("invalid_access", `Could not read saved access from ${path}.`, { cause });
    }
}
