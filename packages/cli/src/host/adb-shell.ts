import { StringDecoder } from "node:string_decoder";
import { ClaytonError } from "@clayton/client";
import { type AdbConnection, openAdbService } from "./adb-server.ts";
import type { TerminalProcess } from "./terminal-session.ts";

const MAX_PACKET_BYTES = 1024 * 1024;
const stdin = 0;
const stdout = 1;
const stderr = 2;
const exit = 3;
const windowSize = 5;

async function readPacket(connection: AdbConnection): Promise<{ readonly id: number; readonly data: Buffer }> {
    const header = await connection.read(5);
    const id = header.readUInt8(0);
    const length = header.readUInt32LE(1);
    if (length > MAX_PACKET_BYTES) {
        throw new ClaytonError("adb_shell_invalid", "ADB sent an oversized shell packet.");
    }
    return { id, data: await connection.read(length) };
}

export async function runAdbShellCommand(
    serial: string,
    env: NodeJS.ProcessEnv,
    command: string,
    signal: AbortSignal,
): Promise<{ readonly stdout: Buffer; readonly stderr: Buffer; readonly exitCode: number }> {
    const connection = await openAdbService(serial, env, `shell,v2,raw:${command}`, signal);
    signal.addEventListener("abort", connection.close, { once: true });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    let length = 0;
    try {
        signal.throwIfAborted();
        for (;;) {
            const { id, data } = await readPacket(connection);
            if (id === exit && data.byteLength === 1) {
                return { stdout: Buffer.concat(output), stderr: Buffer.concat(errors), exitCode: data.readUInt8(0) };
            }
            length += data.byteLength;
            if ((id !== stdout && id !== stderr) || length > 64 * 1024) {
                throw new ClaytonError("adb_shell_invalid", "ADB returned an invalid response to the file command.");
            }
            (id === stdout ? output : errors).push(data);
        }
    } catch (cause) {
        signal.throwIfAborted();
        if (cause instanceof ClaytonError) {
            throw cause;
        }
        throw new ClaytonError("adb_shell_failed", "The ADB shell connection failed.", { cause });
    } finally {
        signal.removeEventListener("abort", connection.close);
        connection.close();
    }
}

/** Opens an Android PTY and passes shell protocol frames directly to the terminal session. */
export async function openAdbTerminal(
    serial: string,
    env: NodeJS.ProcessEnv,
    signal: AbortSignal,
): Promise<TerminalProcess> {
    const connection = await openAdbService(serial, env, "shell,v2,TERM=xterm-256color,pty:", signal);
    const decoder = new StringDecoder("utf8");
    let onOutput: (data: string) => void = () => undefined;
    const emit = (data: string) => {
        if (data.length !== 0) {
            onOutput(data);
        }
    };
    const send = (id: number, text: string) => {
        const data = Buffer.from(text);
        const header = Buffer.alloc(5);
        header[0] = id;
        header.writeUInt32LE(data.byteLength, 1);
        void connection.write(Buffer.concat([header, data])).catch(connection.close);
    };
    const receive = async (): Promise<number> => {
        for (;;) {
            const { id, data } = await readPacket(connection);
            if (id === exit && data.byteLength === 1) {
                return data.readUInt8(0);
            }
            if (id !== stdout && id !== stderr) {
                throw new ClaytonError("adb_terminal_invalid", "ADB sent an invalid terminal packet.");
            }
            emit(decoder.write(data));
        }
    };
    return {
        onData: (listener) => {
            onOutput = listener;
        },
        onExit: (listener) => {
            const finish = (exitCode: number) => {
                connection.close();
                emit(decoder.end());
                listener({ exitCode });
            };
            void receive().then(finish, () => finish(1));
        },
        write: (data) => send(stdin, data),
        resize: (columns, rows) => send(windowSize, `${rows}x${columns},0x0\0`),
        kill: connection.close,
    };
}
