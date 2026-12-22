import { randomUUID } from 'node:crypto'
import { constants, Stats } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import {
    resolveSftpLocalGeneration, SftpLocalEntry, SftpLocalFiles, SftpLocalFilesError,
    SftpLocalFilesProvider, SftpLocalGeneration, SftpLocalRootGrant,
} from 'tabby-core'

type Capability = 'scan' | 'read' | 'create' | 'replace'
interface Owner {
    ownerId: symbol
    generation: number
    signal: AbortSignal
}

interface Grant {
    root: string
    identity: Stats
    owner: Owner
    capabilities: ReadonlySet<Capability>
    lifetime: AbortController
    revoke: () => void
}

function sameEntry (a: Stats, b: Stats): boolean {
    return a.dev === b.dev && a.ino === b.ino
}

function pathParts (relative: string): string[] {
    if (relative === '') {
        return []
    }
    const parts = relative.split('/')
    if (parts.some(part => !part || part === '.' || part === '..' || /[\\:\x00-\x1f\x7f]/.test(part) || (
        process.platform === 'win32' && (/[. ]$|[<>"|?*]/.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))
    ))) {
        throw new SftpLocalFilesError('invalid-local-path')
    }
    return parts
}

function checkOpen (grant: Grant, signal?: AbortSignal): void {
    if (grant.lifetime.signal.aborted || signal?.aborted) {
        throw new SftpLocalFilesError('local-operation-cancelled')
    }
}

function safeError (error: unknown): SftpLocalFilesError {
    return error instanceof SftpLocalFilesError ? error : new SftpLocalFilesError('local-race-or-permission-error')
}

/** Lives in the trusted, Node-enabled Electron renderer. No file-operation IPC surface. */
export class ElectronSftpLocalFilesRegistry implements SftpLocalFilesProvider {
    private readonly grants = new Map<string, Grant>()

    constructor (
        private readonly pickDirectory: () => Promise<string | null>,
        private readonly filesystem: Pick<typeof fs, 'lstat' | 'realpath' | 'open' | 'opendir'> = fs,
    ) { }

    bind (reference: SftpLocalGeneration): SftpLocalFiles {
        resolveSftpLocalGeneration(reference)
        const grantFor = (grantId: string, capability?: Capability): Grant => {
            const owner = resolveSftpLocalGeneration(reference)
            const grant = this.grants.get(grantId)
            if (!grant || grant.owner.ownerId !== owner.ownerId || grant.owner.generation !== owner.generation) {
                throw new SftpLocalFilesError('invalid-local-grant')
            }
            if (capability !== undefined && !grant.capabilities.has(capability)) {
                throw new SftpLocalFilesError('local-capability-unsupported')
            }
            return grant
        }
        const run = async <T>(handle: SftpLocalRootGrant, capability: Capability, action: (grant: Grant) => Promise<T>): Promise<T> => {
            const grant = grantFor(handle?.grantId, capability)
            try {
                return await action(grant)
            } catch (error) {
                throw safeError(error)
            }
        }

        return {
            capabilities: async () => ({ supported: true }),
            authorizeRoot: async () => this.authorizeRoot(reference),
            revokeRoot: async id => grantFor(id).revoke(),
            lstat: (handle, relative) => run(handle, 'scan', async grant => {
                const { stats } = await this.locate(grant, pathParts(relative))
                return this.entry(relative, stats)
            }),
            enumerate: (handle, relative, budget) => run(handle, 'scan', async grant => {
                const parts = pathParts(relative)
                const { target, stats } = await this.locate(grant, parts, budget.signal)
                if (!stats.isDirectory()) {
                    throw new SftpLocalFilesError('invalid-local-path')
                }
                if (!Number.isSafeInteger(budget.maxEntries) || budget.maxEntries < 1 || budget.maxEntries > 100_000) {
                    throw new SftpLocalFilesError('local-budget-exceeded')
                }
                checkOpen(grant, budget.signal)
                const entries: SftpLocalEntry[] = []
                const names = new Set<string>()
                const directory = await this.filesystem.opendir(target)
                try {
                    for (let item; (item = await directory.read()) !== null;) {
                        checkOpen(grant, budget.signal)
                        if (entries.length === budget.maxEntries) {
                            throw new SftpLocalFilesError('local-budget-exceeded')
                        }
                        const key = item.name.toLowerCase()
                        if (names.has(key)) {
                            throw new SftpLocalFilesError('invalid-local-path')
                        }
                        names.add(key)
                        const child = [...parts, item.name].join('/')
                        const childParts = pathParts(child)
                        const childStats = await this.verifiedPath(grant, path.join(grant.root, ...childParts), budget.signal)
                        entries.push(this.entry(child, childStats))
                    }
                    const current = await this.locate(grant, parts, budget.signal)
                    if (!sameEntry(stats, current.stats)) {
                        throw new SftpLocalFilesError('local-race-or-permission-error')
                    }
                    return entries
                } finally {
                    await directory.close()
                }
            }),
            readBounded: (handle, relative, maxBytes, signal) => run(handle, 'read', async grant => {
                if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > 8 * 1024 * 1024) {
                    throw new SftpLocalFilesError('local-budget-exceeded')
                }
                const parts = pathParts(relative)
                const { target, stats } = await this.locate(grant, parts, signal)
                if (!stats.isFile()) {
                    throw new SftpLocalFilesError('invalid-local-path')
                }
                if (stats.size > maxBytes) {
                    throw new SftpLocalFilesError('local-budget-exceeded')
                }
                checkOpen(grant, signal)
                const file = await this.filesystem.open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
                try {
                    const opened = await file.stat()
                    const current = await this.locate(grant, parts, signal)
                    if (!opened.isFile() || !sameEntry(stats, opened) || !sameEntry(current.stats, opened)) {
                        throw new SftpLocalFilesError('local-race-or-permission-error')
                    }
                    const buffer = new Uint8Array(maxBytes + 1)
                    let offset = 0
                    while (offset < buffer.length) {
                        checkOpen(grant, signal)
                        const { bytesRead } = await file.read(buffer, offset, Math.min(buffer.length - offset, 256 * 1024), offset)
                        checkOpen(grant, signal)
                        if (!bytesRead) {
                            return buffer.subarray(0, offset)
                        }
                        offset += bytesRead
                    }
                    throw new SftpLocalFilesError('local-budget-exceeded')
                } finally {
                    await file.close()
                }
            }),
            createExclusive: (handle, relative, signal) => run(handle, 'create', async grant => {
                const parts = pathParts(relative)
                const name = parts.pop()
                if (!name) {
                    throw new SftpLocalFilesError('invalid-local-path')
                }
                const parent = await this.locate(grant, parts, signal)
                if (!parent.stats.isDirectory()) {
                    throw new SftpLocalFilesError('invalid-local-path')
                }
                const target = path.join(parent.target, name)
                checkOpen(grant, signal)
                const file = await this.filesystem.open(target, 'wx', 0o600).catch((error: { code?: string }) => {
                    throw error.code === 'EEXIST' ? new SftpLocalFilesError('local-file-exists') : error
                })
                try {
                    const opened = await file.stat()
                    const current = await this.locate(grant, [...parts, name], signal)
                    if (!opened.isFile() || !sameEntry(opened, current.stats)) {
                        throw new SftpLocalFilesError('local-race-or-permission-error')
                    }
                } catch (error) {
                    // Do not unlink by path: it may no longer identify our file.
                    await file.close()
                    throw error
                }
                let closing: Promise<void> | undefined = undefined
                let writing = false
                let abort: () => void = () => undefined
                function close (): Promise<void> {
                    grant.lifetime.signal.removeEventListener('abort', abort)
                    signal?.removeEventListener('abort', abort)
                    return closing ??= file.close().catch(error => { throw safeError(error) })
                }
                abort = (): void => { void close().catch(() => undefined) }
                grant.lifetime.signal.addEventListener('abort', abort, { once: true })
                signal?.addEventListener('abort', abort, { once: true })
                return {
                    close,
                    write: async data => {
                        checkOpen(grant, signal)
                        if (closing !== undefined || writing) {
                            throw new SftpLocalFilesError('local-race-or-permission-error')
                        }
                        writing = true
                        try {
                            for (let offset = 0; offset < data.byteLength;) {
                                checkOpen(grant, signal)
                                const { bytesWritten } = await file.write(data, offset, Math.min(data.byteLength - offset, 256 * 1024), null)
                                checkOpen(grant, signal)
                                if (!bytesWritten) {
                                    throw new SftpLocalFilesError('local-race-or-permission-error')
                                }
                                offset += bytesWritten
                            }
                        } catch (error) {
                            await close()
                            throw safeError(error)
                        } finally {
                            writing = false
                        }
                    },
                }
            }),
            // No portable fingerprint-conditional local replacement primitive.
            writeApprovedExisting: async handle => {
                grantFor(handle?.grantId, 'replace')
                throw new SftpLocalFilesError('local-capability-unsupported')
            },
        }
    }

    private async authorizeRoot (reference: SftpLocalGeneration): Promise<SftpLocalRootGrant | null> {
        const owner = resolveSftpLocalGeneration(reference)
        try {
            const selected = await this.pickDirectory()
            resolveSftpLocalGeneration(reference)
            if (!selected) {
                return null
            }
            const root = await this.filesystem.realpath(selected)
            resolveSftpLocalGeneration(reference)
            const identity = await this.filesystem.lstat(root)
            resolveSftpLocalGeneration(reference)
            if (!identity.isDirectory() || root !== path.resolve(selected)) {
                throw new SftpLocalFilesError('invalid-local-path')
            }
            const grantId = randomUUID()
            const lifetime = new AbortController()
            const revoke = (): void => {
                this.grants.delete(grantId)
                owner.signal.removeEventListener('abort', revoke)
                lifetime.abort()
            }
            this.grants.set(grantId, { root, identity, owner, capabilities: new Set(['scan', 'read', 'create']), lifetime, revoke })
            owner.signal.addEventListener('abort', revoke, { once: true })
            return { grantId }
        } catch (error) {
            throw safeError(error)
        }
    }

    private async locate (grant: Grant, parts: string[], signal?: AbortSignal): Promise<{ target: string, stats: Stats }> {
        let target = grant.root
        let stats = await this.verifiedPath(grant, target, signal)
        if (!stats.isDirectory() || !sameEntry(stats, grant.identity)) {
            throw new SftpLocalFilesError('local-race-or-permission-error')
        }
        for (const part of parts) {
            if (!stats.isDirectory()) {
                throw new SftpLocalFilesError('invalid-local-path')
            }
            target = path.join(target, part)
            stats = await this.verifiedPath(grant, target, signal)
        }
        return { target, stats }
    }

    private async verifiedPath (grant: Grant, target: string, signal?: AbortSignal): Promise<Stats> {
        checkOpen(grant, signal)
        const stats = await this.filesystem.lstat(target)
        checkOpen(grant, signal)
        if (stats.isSymbolicLink() || await this.filesystem.realpath(target) !== target) {
            throw new SftpLocalFilesError('invalid-local-path')
        }
        checkOpen(grant, signal)
        return stats
    }

    private entry (relative: string, stats: Stats): SftpLocalEntry {
        const kind = stats.isFile() ? 'file' : stats.isDirectory() ? 'directory' : undefined
        if (!kind) {
            throw new SftpLocalFilesError('invalid-local-path')
        }
        return { relative, kind, size: stats.size, mtimeMs: stats.mtimeMs }
    }
}
