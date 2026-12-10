import { ClaytonError } from "@clayton/client";
import { type AdbConnection, openAdbService } from "./adb-server.ts";

const SYNC_CHUNK_BYTES = 64 * 1024;

function header(id: string, length: number): Buffer {
    const bytes = Buffer.alloc(8);
    bytes.write(id, 0, "ascii");
    bytes.writeUInt32LE(length, 4);
    return bytes;
}

async function sendPacket(connection: AdbConnection, id: string, bytes: Buffer): Promise<void> {
    await connection.write(Buffer.concat([header(id, bytes.byteLength), bytes]));
}

function pathBytes(path: string): Buffer {
    const bytes = Buffer.from(path);
    if (bytes.byteLength > 1024) {
        throw new ClaytonError("invalid_file_path", "The path is too long for ADB file transfer.");
    }
    return bytes;
}

async function withSync<T>(
    serial: string,
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
    work: (connection: AdbConnection) => Promise<T>,
): Promise<T> {
    const connection = await openAdbService(serial, env, "sync:", signal);
    signal.addEventListener("abort", connection.close, { once: true });
    try {
        signal.throwIfAborted();
        return await work(connection);
    } catch (cause) {
        signal.throwIfAborted();
        if (cause instanceof ClaytonError) {
            throw cause;
        }
        throw new ClaytonError("file_unavailable", "The Android file transfer failed.", { cause });
    } finally {
        signal.removeEventListener("abort", connection.close);
        connection.close();
    }
}

export async function receiveAdbFile(
    serial: string,
    env: NodeJS.ProcessEnv,
    path: string,
    size: number,
    signal: AbortSignal,
): Promise<Buffer> {
    return await withSync(serial, env, signal, async (connection) => {
        await sendPacket(connection, "RECV", pathBytes(path));
        const bytes = Buffer.alloc(size);
        let offset = 0;
        for (;;) {
            const packet = await connection.read(8);
            const id = packet.toString("ascii", 0, 4);
            const length = packet.readUInt32LE(4);
            if (id === "DONE" && offset === size) {
                return bytes;
            }
            if (id === "FAIL") {
                throw new ClaytonError("file_unavailable", "ADB could not read the selected file.");
            }
            if (id !== "DATA" || length === 0 || length > SYNC_CHUNK_BYTES || offset + length > size) {
                throw new ClaytonError("file_changed", "The Android file changed during download. Try again.");
            }
            (await connection.read(length)).copy(bytes, offset);
            offset += length;
        }
    });
}

export async function sendAdbFile(
    serial: string,
    env: NodeJS.ProcessEnv,
    path: string,
    bytes: Buffer,
    signal: AbortSignal,
): Promise<void> {
    await withSync(serial, env, signal, async (connection) => {
        await sendPacket(connection, "SEND", pathBytes(`${path},${0o100600}`));
        for (let offset = 0; offset < bytes.byteLength; offset += SYNC_CHUNK_BYTES) {
            await sendPacket(connection, "DATA", bytes.subarray(offset, offset + SYNC_CHUNK_BYTES));
        }
        await connection.write(header("DONE", Math.floor(Date.now() / 1000)));
        if ((await connection.read(8)).toString("ascii", 0, 4) !== "OKAY") {
            throw new ClaytonError("file_unavailable", "ADB could not write the selected file.");
        }
    });
}
