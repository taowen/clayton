import { createConnection, type NetConnectOpts } from "node:net";
import { ClaytonError } from "@clayton/client";

export interface AdbConnection {
    readonly read: (length: number) => Promise<Buffer>;
    readonly write: (bytes: Buffer) => Promise<void>;
    readonly close: () => void;
}

function serverAddress(env: NodeJS.ProcessEnv): NetConnectOpts {
    const configured = env["ADB_SERVER_SOCKET"];
    if (configured?.startsWith("localfilesystem:")) {
        return { path: configured.slice("localfilesystem:".length) };
    }
    if (configured?.startsWith("localabstract:") && process.platform === "linux") {
        return { path: `\0${configured.slice("localabstract:".length)}` };
    }
    const tcp = configured === undefined ? null : /^tcp:(?:(\[[^\]]+\]|[^:]+):)?(\d+)$/u.exec(configured);
    if (configured !== undefined && tcp === null) {
        throw new ClaytonError("adb_server_unsupported", "The configured ADB server socket is unsupported.");
    }
    const host = tcp?.[1]?.replace(/^\[|\]$/gu, "") ?? env["ANDROID_ADB_SERVER_ADDRESS"] ?? "localhost";
    const port = Number(tcp?.[2] ?? env["ANDROID_ADB_SERVER_PORT"] ?? "5037");
    if (host.length === 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
        throw new ClaytonError("adb_server_unsupported", "The configured ADB server address is invalid.");
    }
    return { host, port };
}

/** Selects one authorized device on the same server used for ADB device discovery. */
export async function openAdbService(
    serial: string,
    env: NodeJS.ProcessEnv,
    service: string,
    signal: AbortSignal,
): Promise<AdbConnection> {
    signal.throwIfAborted();
    const socket = createConnection(serverAddress(env));
    socket.setNoDelay(true);
    socket.setKeepAlive(true, 30_000);
    // Reads and writes below report socket errors; a caller may also close without issuing another read.
    socket.on("error", () => undefined);
    const input = socket.iterator({ destroyOnReturn: false });
    let pending: Buffer = Buffer.alloc(0);
    const close = () => socket.destroy();
    const read = async (length: number): Promise<Buffer> => {
        const bytes = Buffer.alloc(length);
        let offset = 0;
        while (offset < length) {
            if (pending.byteLength === 0) {
                const next = await input.next();
                if (next.done || !Buffer.isBuffer(next.value)) {
                    throw new ClaytonError("adb_connection_closed", "The ADB connection closed unexpectedly.");
                }
                pending = next.value;
            }
            const count = pending.copy(bytes, offset);
            pending = pending.subarray(count);
            offset += count;
        }
        return bytes;
    };
    const write = (bytes: Buffer): Promise<void> =>
        new Promise((resolve, reject) => {
            socket.write(bytes, (error) => (error ? reject(error) : resolve()));
        });
    const request = async (name: string) => {
        const bytes = Buffer.from(name);
        if (bytes.byteLength > 0xffff) {
            throw new ClaytonError("adb_request_too_large", "The ADB service request is too large.");
        }
        await write(Buffer.concat([Buffer.from(bytes.byteLength.toString(16).padStart(4, "0")), bytes]));
        const result = (await read(4)).toString("ascii");
        if (result !== "OKAY") {
            throw new ClaytonError("adb_service_unavailable", "The selected device did not accept the ADB service.");
        }
    };
    signal.addEventListener("abort", close, { once: true });
    try {
        await request(`host:transport:${serial}`);
        await request(service);
        signal.throwIfAborted();
        return { read, write, close };
    } catch (cause) {
        close();
        signal.throwIfAborted();
        if (cause instanceof ClaytonError) {
            throw cause;
        }
        throw new ClaytonError("adb_connection_failed", "Could not connect to the ADB server.", { cause });
    } finally {
        signal.removeEventListener("abort", close);
    }
}
