import { homedir } from "node:os";
import { basename } from "node:path";
import {
    type AccessTerm,
    ClaytonError,
    createClaytonApi,
    generateEncryptionSecret,
    generateSecret,
    MAX_MANAGED_TERMINALS,
    type ManagementErrorCode,
    type ManagementReply,
    type ManagementRequest,
    type ManagementState,
    managementLink,
} from "@clayton/client";
import { openAdbTerminal } from "../host/adb-shell.ts";
import { describeFileTargets, resolveFileTarget } from "../host/file-targets.ts";
import { jsonScriptCapability } from "../host/json-script.ts";
import { describeRelayRetry } from "../host/relay-connection.ts";
import { resolveExecutable } from "../host/resolve-executable.ts";
import { findScreenVideoSource, type ScreenVideoSource, screenCapabilities } from "../host/screen-capture.ts";
import { type Sharing, startSharing } from "../host/sharing.ts";
import { detectShellProfiles, type ShellProfile } from "../host/shell-profiles.ts";
import {
    ensureIdentity,
    isCredentialReused,
    revokeAccessAcross,
    revokeAllAccess,
    rotateCredential,
} from "../state/computer-identity.ts";
import type { ComputerIdentity, IdentityStore } from "../state/identity-store.ts";
import { type HostedTerminal, startHostedTerminal } from "./hosted-terminal.ts";

interface ManagedTerminal {
    readonly identity: ComputerIdentity;
    readonly terminal: HostedTerminal;
    readonly label: string;
}

export function createTerminalManager(options: {
    readonly identities: IdentityStore;
    readonly log: (line: string) => void;
    readonly signal: AbortSignal;
    readonly serially: <T>(operation: () => Promise<T>) => Promise<T>;
}) {
    const { identities, signal, serially, log } = options;
    const terminals = new Map<string, ManagedTerminal>();
    let primaryId: string | null = null;
    let current: {
        readonly sharing: Sharing;
        readonly identity: ComputerIdentity;
        readonly cwd: string;
        readonly env: Readonly<Record<string, string>>;
        readonly profiles: readonly ShellProfile[];
        readonly screenVideo: ScreenVideoSource | null;
    } | null = null;

    const state = (): ManagementReply => {
        const terminalsState: ManagementState = {
            executableProbe: process.platform === "win32" ? "windows" : "unix",
            profiles: current?.profiles.map(({ id, label }) => ({ id, label })) ?? [],
            terminals: [...terminals.values()].map(({ identity, label }) => ({ id: identity.computerId, label })),
        };
        if (current === null) {
            return { kind: "management.state", state: terminalsState };
        }
        return {
            kind: "management.state",
            state: {
                ...terminalsState,
                fileExplorerRoot: current.cwd,
                fileHome: homedir(),
                fileTargets: describeFileTargets(process.platform, current.profiles),
                fileTargetBrowsing: true,
                fileWatching: true,
                sqliteReading: true,
                sqliteSnapshot: true,
                jsonScript: jsonScriptCapability(process.platform),
                ...screenCapabilities(current.screenVideo),
            },
        };
    };

    const failure = (code: ManagementErrorCode): ManagementReply => ({ kind: "management.error", code });

    const open = async ({ identity, terminal }: ManagedTerminal, operation: AbortSignal): Promise<ManagementReply> => {
        const { ticket, encryptionSecret } = await terminal.share(identity, "1h", operation);
        return {
            kind: "management.opened",
            terminalId: identity.computerId,
            ticket,
            encryptionSecret,
        };
    };

    const launch = async (
        profile: ShellProfile | Pick<ShellProfile, "command" | "args" | "label">,
        relayOrigin: string,
        cwd: string,
        env: Readonly<Record<string, string>>,
        operation: AbortSignal,
    ): Promise<ManagedTerminal> => {
        if (terminals.size >= MAX_MANAGED_TERMINALS) {
            throw new ClaytonError("terminal_limit", "Close a terminal before opening another.");
        }

        const created = await createClaytonApi(relayOrigin, fetch).createComputer(operation);
        operation.throwIfAborted();
        const identity: ComputerIdentity = {
            ...created,
            version: 1,
            relayOrigin,
            encryptionSecret: generateEncryptionSecret(),
        };
        const existing = new Set([...terminals.values()].map(({ label }) => label));
        let label = profile.label;
        for (let suffix = 2; existing.has(label); suffix += 1) {
            label = `${profile.label} (${suffix})`;
        }
        const terminalProcess =
            "kind" in profile && profile.kind === "android"
                ? await openAdbTerminal(
                      profile.serial,
                      env,
                      AbortSignal.any([operation, AbortSignal.timeout(5000)]),
                  ).catch((cause: unknown) => {
                      operation.throwIfAborted();
                      if (
                          cause instanceof ClaytonError &&
                          (cause.code === "adb_service_unavailable" || cause.code === "adb_server_unsupported")
                      ) {
                          return undefined;
                      }
                      throw cause;
                  })
                : undefined;
        let terminal: HostedTerminal;
        try {
            operation.throwIfAborted();
            terminal = startHostedTerminal({
                command: profile.command,
                args: profile.args,
                relayOrigin,
                cwd,
                env,
                terminalProcess,
                log,
            });
        } catch (cause) {
            terminalProcess?.kill();
            throw cause;
        }
        const entry = { identity, terminal, label };
        terminals.set(identity.computerId, entry);
        void terminal.exited.then(() => {
            terminals.delete(identity.computerId);
            if (primaryId === identity.computerId) {
                primaryId = null;
            }
            current?.sharing.publishManagement();
        });
        return entry;
    };

    const primary = () => (primaryId === null ? null : (terminals.get(primaryId) ?? null));

    const handle = async (request: ManagementRequest, operation: AbortSignal): Promise<ManagementReply> => {
        operation.throwIfAborted();
        if (request.action === "open" || request.action === "close") {
            const target = terminals.get(request.terminalId);
            if (target === undefined) {
                return failure("terminal_missing");
            }
            if (request.action === "open") {
                return await open(target, operation);
            }
            target.terminal.terminate();
            await target.terminal.exited;
            return state();
        }

        if (current === null) {
            return failure("profile_unavailable");
        }
        let profile: ShellProfile | Pick<ShellProfile, "command" | "args" | "label"> | undefined;
        if (request.action === "create") {
            profile = current.profiles.find((shell) => shell.id === request.profileId);
        } else {
            const command = await resolveExecutable(
                request.executable,
                current.env,
                AbortSignal.any([operation, AbortSignal.timeout(5000)]),
            );
            if (command !== null) {
                profile = { command, args: [], label: request.label };
            }
        }
        if (profile === undefined) {
            return failure("profile_unavailable");
        }
        if (terminals.size >= MAX_MANAGED_TERMINALS) {
            return failure("terminal_limit");
        }
        const entry = await launch(profile, current.identity.relayOrigin, current.cwd, current.env, operation);
        const { terminal } = entry;
        try {
            const opened = await open(entry, operation);
            current?.sharing.publishManagement();
            return opened;
        } catch (error) {
            terminal.terminate();
            await terminal.exited;
            throw error;
        }
    };

    const stopTerminals = async () => {
        const running = [...terminals.values()];
        for (const { terminal } of running) {
            terminal.terminate();
        }
        await Promise.all(running.map(({ terminal }) => terminal.exited));
        return running;
    };

    return {
        active: () => current !== null,
        primary: () => primary()?.terminal ?? null,
        share: async (request: {
            readonly relayOrigin: string;
            readonly cwd: string;
            readonly env: Readonly<Record<string, string>>;
            readonly term: AccessTerm;
            readonly initial?: { readonly command: string; readonly args: readonly string[] } | undefined;
        }) => {
            const { relayOrigin, cwd, env, term } = request;
            if (current !== null && current.identity.relayOrigin !== relayOrigin) {
                throw new ClaytonError(
                    "management_on_another_relay",
                    "Stop Clayton before changing the computer's relay.",
                );
            }
            if (current === null || current.sharing.status().kind === "ended") {
                const [profiles, screenVideo] = await Promise.all([
                    detectShellProfiles(process.platform, env, signal),
                    findScreenVideoSource(env, signal),
                ]);
                if (screenVideo !== null) {
                    const hardware = screenVideo.displays.filter(({ encoder }) => encoder !== "x264").length;
                    log(`Screen previews: ${screenVideo.displays.length} display(s), ${hardware} with hardware H.264.`);
                }
                const rotateOrCreate = async () => {
                    const saved = await ensureIdentity(identities, relayOrigin, signal);
                    return await rotateCredential(identities, saved, signal);
                };
                const identity = await rotateOrCreate().catch(async (error: unknown) => {
                    if (!isCredentialReused(error)) {
                        throw error;
                    }
                    await identities.remove(relayOrigin);
                    return await rotateOrCreate();
                });
                const sharing = await startSharing({
                    identity,
                    endpoint: {
                        kind: "management",
                        screenVideo,
                        env,
                        cwd,
                        log,
                        management: {
                            state,
                            fileTarget: (target) => resolveFileTarget(target, process.platform, profiles, env),
                            request: async (request, viewer) => {
                                const operation = AbortSignal.any([viewer, signal]);
                                const launching = request.action === "create" || request.action === "launch";
                                const started = performance.now();
                                const elapsed = () => Math.round(performance.now() - started);
                                try {
                                    const reply = await serially(() => handle(request, operation));
                                    if (reply.kind === "management.error") {
                                        log(`Terminal ${request.action} rejected: ${reply.code} (${elapsed()} ms).`);
                                    } else if (launching) {
                                        log(`Terminal launch completed in ${elapsed()} ms.`);
                                    }
                                    return reply;
                                } catch (error) {
                                    const code = operation.aborted
                                        ? "cancelled"
                                        : error instanceof DOMException && error.name === "TimeoutError"
                                          ? "timed_out"
                                          : "operation_failed";
                                    log(`Terminal ${request.action} failed: ${code} (${elapsed()} ms).`);
                                    return operation.aborted ? null : failure("operation_failed");
                                }
                            },
                        },
                    },
                    onStatus: (status) => {
                        if (status.kind === "reconnecting") {
                            log(`Computer connection: reconnecting (${describeRelayRetry(status)}).`);
                        } else {
                            log(`Computer connection: ${status.kind}.`);
                        }
                        if (status.kind === "ended") {
                            void serially(async () => {
                                if (current?.identity.computerId === identity.computerId) {
                                    await stopTerminals();
                                }
                            }).catch(() => log("Could not end terminals after computer access was revoked."));
                        }
                    },
                });
                current = { sharing, identity, cwd, env, profiles, screenVideo };
            }
            const { identity } = current;
            const grant = await createClaytonApi(relayOrigin, fetch).createSharingLink(
                identity.computerId,
                identity.computerCredential,
                { term },
                signal,
            );
            let initial = primary();
            const started = initial === null && request.initial !== undefined;
            if (initial === null && request.initial !== undefined) {
                initial = await launch(
                    { ...request.initial, label: basename(request.initial.command).slice(0, 120) },
                    relayOrigin,
                    cwd,
                    env,
                    signal,
                );
                primaryId = initial.identity.computerId;
                current.sharing.publishManagement();
            }
            const link = managementLink(relayOrigin, identity.computerId, {
                ticket: grant.ticket,
                encryptionSecret: identity.encryptionSecret,
            });
            return {
                link,
                expiresAt: grant.expiresAt,
                accessExpiresAt: grant.accessExpiresAt ?? null,
                ...(initial === null ? {} : { initial: { started, status: initial.terminal.status() } }),
            };
        },
        rotate: async () => {
            if (current !== null && current.sharing.status().kind !== "ended") {
                const saved = await ensureIdentity(identities, current.identity.relayOrigin, signal);
                const identity = await rotateCredential(identities, saved, signal);
                current.sharing.presentCredential(identity.computerCredential);
                current = { ...current, identity };
            }
        },
        stop: async () => {
            const active = current;
            current = null;
            await Promise.all([active?.sharing.stop(), stopTerminals()]);
        },
        revoke: async () => {
            const active = current;
            current = null;
            const [, running] = await Promise.all([active?.sharing.stop(), stopTerminals()]);
            return await revokeAccessAcross(
                () => revokeAllAccess(identities, signal),
                ...running.map(({ identity }) => async () => {
                    await createClaytonApi(identity.relayOrigin, fetch).revokeAllAccess(
                        identity.computerId,
                        identity.computerCredential,
                        { successor: generateSecret("computerCredential") },
                        signal,
                    );
                    return 0;
                }),
            );
        },
    };
}
