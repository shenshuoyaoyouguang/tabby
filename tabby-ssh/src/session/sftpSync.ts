import { createHash } from 'crypto'
import type { SftpLocalFiles, SftpLocalRootGrant } from 'tabby-core'
import { SFTPCoordinator, SFTPOperation } from './sftpCoordinator'

export type SyncDirection = 'local-to-remote'|'remote-to-local'|'two-way'
export type SyncState = 'idle'|'scanning'|'dryRunReady'|'awaitingApproval'|'running'|'completed'|
'paused'|'stale'|'conflict'|'partial'|'unsupported'|'revoked'

export interface SyncEntry {
    readonly relative: string
    readonly kind: 'file'|'directory'|'symlink'
    readonly size: number
    readonly mtimeMs: number
    readonly identity?: string
}

export interface SyncFingerprint extends SyncEntry {
    readonly contentHash?: string
    readonly fingerprintQuality: 'strong'|'stat'|'unknown'
}

/** Methods run INSIDE the supplied coordinator operation; they must not reacquire it.
 * The adapter must validate the root and every parent without following symlinks,
 * bound directory enumeration, and return null ONLY for a missing lstat target.
 * A provider without these guarantees must not supply this adapter.
 */
export interface SyncRemote {
    readonly capabilities: { exclusiveCreate: boolean, conditionalReplace: boolean }
    lstat: (root: string, relative: string, operation: SFTPOperation) => Promise<SyncEntry|null>
    enumerate: (root: string, relative: string, maxEntries: number, operation: SFTPOperation) => Promise<SyncEntry[]>
    readBounded: (root: string, relative: string, maxBytes: number, operation: SFTPOperation) => Promise<Uint8Array>
    publishNewFile: (root: string, relative: string, chunks: AsyncIterable<Uint8Array>, operation: SFTPOperation) => Promise<void>
}

interface Snapshot extends Map<string, SyncFingerprint> { readonly __snapshot?: never }
interface Pair { local: Snapshot, remote: Snapshot, localExclusiveCreate: boolean }

export interface SyncBaseline {
    readonly schema: 1
    /** Runtime grant identity, NOT a canonical root identity or an authorization. */
    readonly localGrantIdentity: string
    readonly localRoot: string
    readonly remoteRoot: string
    readonly direction: SyncDirection
    readonly sessionGeneration: number
    readonly capturedAt: number
    readonly complete: true
    readonly entries: Pair
}

export type SyncChangeKind = 'new-file'|'modified-local'|'modified-remote'|'deleted-local'|'deleted-remote'|
'conflict'|'possible-rename'|'unsupported'
export interface SyncChange {
    readonly relative: string
    readonly kind: SyncChangeKind
    readonly source?: 'local'|'remote'
    readonly reason?: string
    readonly previousPath?: string
}

export interface SyncDryRun {
    readonly complete: boolean
    readonly changes: readonly SyncChange[]
    readonly reason?: string
}

export interface SyncApproval { readonly scope: 'additions'|'existing' }

export interface SyncBudget {
    maxEntries: number
    maxBytes: number
    maxDepth: number
    scanMs: number
    taskMs: number
    hashBytes: number
    fileBytes: number
    bytesPerSecond: number
}

const defaults: SyncBudget = {
    maxEntries: 100_000, maxBytes: 8 * 1024 ** 3, maxDepth: 64,
    scanMs: 120_000, taskMs: 120_000, hashBytes: 32 * 1024 ** 2,
    fileBytes: 8 * 1024 ** 2, bytesPerSecond: 2 * 1024 ** 2,
}
const chunkSize = 256 * 1024

export class SyncError extends Error {
    constructor (public readonly code: string, public readonly recoveryPath?: string) { super(code) }
}

function relativePath (value: string, root = false): string {
    if (typeof value !== 'string' || (!root && !value) || /[\\\x00-\x1f\x7f]/.test(value) ||
        value.startsWith('/') || value.normalize('NFC') !== value ||
        (value !== '' && value.split('/').some(part => !part || part === '.' || part === '..'))) {
        throw new SyncError('invalid-path')
    }
    return value
}

function fingerprint (entry: SyncEntry): SyncFingerprint {
    relativePath(entry.relative, true)
    if (!['file', 'directory', 'symlink'].includes(entry.kind) || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
        !Number.isFinite(entry.mtimeMs) || entry.mtimeMs < 0) {
        throw new SyncError('unknown-fingerprint')
    }
    return Object.freeze({ ...entry, fingerprintQuality: entry.kind === 'symlink' ? 'unknown' : 'stat' })
}

function same (a?: SyncFingerprint, b?: SyncFingerprint): boolean {
    if (!a || !b) { return a === b }
    if (a.kind !== b.kind || a.fingerprintQuality === 'unknown' || b.fingerprintQuality === 'unknown') { return false }
    if (a.contentHash && b.contentHash) { return a.contentHash === b.contentHash }
    return a.size === b.size && a.mtimeMs === b.mtimeMs && a.identity === b.identity
}

function digest (data: Uint8Array): string {
    return createHash('sha256').update(data).digest('hex')
}

function abortable<T> (promise: Promise<T>, operation: SFTPOperation): Promise<T> {
    return new Promise((resolve, reject) => {
        const abort = () => {
            try {
                operation.check()
                reject(new SyncError('cancelled'))
            } catch (error) {
                reject(error)
            }
        }
        const signal = operation.signal
        signal.addEventListener('abort', abort, { once: true })
        if (signal.aborted) { abort() }
        promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
}

/** Runtime-only, Tab-owned engine. Creating another instance never restores approval or a baseline. */
export class SftpSync {
    state: SyncState = 'idle'
    lastProblem?: Readonly<{ code: string, recoveryPath?: string }>
    private baseline?: SyncBaseline
    private current?: { pair: Pair, result: SyncDryRun }
    private readonly approvals = new WeakMap<SyncApproval, { run: SyncDryRun, paths: readonly string[] }>()
    private readonly owner = {}
    private readonly generation: number
    private readonly grant: SftpLocalRootGrant
    private readonly budget: SyncBudget
    private readonly lifetime = new AbortController()
    private active = false
    private recoveryRequired = false

    constructor (private readonly options: {
        local: SftpLocalFiles
        grant: SftpLocalRootGrant
        localRoot: string
        remote: SyncRemote
        remoteRoot: string
        direction: SyncDirection
        coordinator: SFTPCoordinator
        budget?: Partial<SyncBudget>
    }) {
        relativePath(options.localRoot, true)
        const remote = options.remoteRoot
        if (typeof remote !== 'string' || !remote.startsWith('/') || (remote !== '/' &&
            (remote.endsWith('/') || relativePath(remote.substring(1)) !== remote.substring(1)))) {
            throw new SyncError('invalid-remote-root')
        }
        if (!['local-to-remote', 'remote-to-local', 'two-way'].includes(options.direction) ||
            typeof options.grant?.grantId !== 'string' || !options.grant.grantId) {
            throw new SyncError('invalid-configuration')
        }
        this.budget = { ...defaults, ...options.budget }
        for (const key of Object.keys(defaults) as (keyof SyncBudget)[]) {
            if (!Number.isSafeInteger(this.budget[key]) || this.budget[key] < 1 || this.budget[key] > defaults[key]) {
                throw new SyncError('invalid-budget')
            }
        }
        // Never retain a mutable grant DTO supplied by the caller.
        this.grant = Object.freeze({ grantId: options.grant.grantId })
        this.options = { ...options }
        this.generation = options.coordinator.generation
    }

    get hasBaseline (): boolean { return !!this.baseline }

    async dryRun (): Promise<SyncDryRun> {
        this.begin('scanning')
        this.current = undefined
        try {
            const pair = await this.run('listing', [], this.budget.scanMs, async operation => {
                const support = await this.options.local.capabilities()
                operation.check()
                if (!support.supported) { throw new SyncError(support.reason) }
                const counters = { entries: 0, bytes: 0, hashed: 0 }
                const local = await this.scan('local', operation, counters)
                const remote = await this.scan('remote', operation, counters)
                // Provider case metadata is unavailable: reject ambiguous names across BOTH roots.
                const names = new Map<string, string>()
                for (const path of [...local.keys(), ...remote.keys()]) {
                    const key = path.toLowerCase()
                    if (names.has(key) && names.get(key) !== path) { throw new SyncError('case-collision') }
                    names.set(key, path)
                }
                return { local, remote, localExclusiveCreate: support.exclusiveCreate === true }
            })
            const changes = this.diff(pair)
            const result = Object.freeze({ complete: true, changes: Object.freeze(changes) })
            this.baseline ??= {
                schema: 1, localGrantIdentity: this.grant.grantId, localRoot: this.options.localRoot,
                remoteRoot: this.options.remoteRoot, direction: this.options.direction,
                sessionGeneration: this.generation, capturedAt: Date.now(), complete: true, entries: pair,
            }
            this.current = { pair, result }
            this.state = changes.some(change => change.kind === 'conflict') ? 'conflict' : 'dryRunReady'
            return result
        } catch (error) {
            this.failed(error)
            return Object.freeze({ complete: false, changes: Object.freeze([]), reason: this.reason(error) })
        } finally {
            this.active = false
        }
    }

    /** A one-shot approval is valid only for this exact completed dry-run in this engine. */
    approveAdditions (paths: readonly string[]): SyncApproval {
        this.check()
        const current = this.current
        if (this.active || !current?.result.complete || !paths.length || new Set(paths).size !== paths.length ||
            paths.some(path => !current.result.changes.some(change => change.relative === path && change.kind === 'new-file'))) {
            throw new SyncError('dry-run-required')
        }
        if (this.options.direction === 'two-way') {
            // No conditional publication adapter exists yet, even if a peer advertises CAS.
            throw new SyncError('two-way-execution-unsupported')
        }
        if (this.options.direction === 'local-to-remote' && !this.options.remote.capabilities.exclusiveCreate) {
            throw new SyncError('exclusive-create-unsupported')
        }
        const approval = Object.freeze({ scope: 'additions' as const })
        this.approvals.set(approval, { run: current.result, paths: paths.slice() })
        this.state = 'awaitingApproval'
        return approval
    }

    /** Explicit requests cannot fall back to upload/publishUpload or stat-then-overwrite.
     * Neither current provider supplies fingerprint revalidation AND backup-backed publication.
     */
    approveExisting (relative: string): never {
        this.check()
        relativePath(relative)
        if (!this.current?.result.complete) { throw new SyncError('dry-run-required') }
        throw new SyncError('approved-replacement-unsupported')
    }

    async execute (approval: SyncApproval): Promise<void> {
        const approved = this.approvals.get(approval)
        this.approvals.delete(approval)
        this.check()
        if (!approved || approved.run !== this.current?.result) { throw new SyncError('dry-run-required') }
        this.begin('running')
        try {
            if (this.options.direction === 'remote-to-local') {
                const support = await this.options.local.capabilities()
                if (!support.supported || support.exclusiveCreate !== true) {
                    throw new SyncError('local-capability-unsupported')
                }
            }
            for (const relative of approved.paths) {
                this.check()
                await this.copyNew(relative)
            }
            this.current = undefined
            this.state = 'completed'
        } catch (error) {
            this.current = undefined
            this.failed(error)
            throw error
        } finally {
            this.active = false
        }
    }

    /** Paused instances cannot resume with old permission; create a new engine and dry-run. */
    pause (): void {
        this.lifetime.abort()
        this.current = undefined
        this.baseline = undefined
        this.state = 'paused'
    }

    async revoke (): Promise<void> {
        this.pause()
        this.state = 'revoked'
        await this.options.local.revokeRoot(this.grant.grantId)
    }

    private localPath (relative: string): string {
        return [this.options.localRoot, relative].filter(Boolean).join('/')
    }

    private remotePath (relative: string): string {
        return `${this.options.remoteRoot === '/' ? '' : this.options.remoteRoot}/${relative}`
    }

    private async scan (side: 'local'|'remote', operation: SFTPOperation,
        counters: { entries: number, bytes: number, hashed: number }): Promise<Snapshot> {
        const result = new Map<string, SyncFingerprint>()
        const names = new Map<string, string>()
        const root = await this.stat(side, '', operation)
        if (!root || root.kind !== 'directory') { throw new SyncError('invalid-root') }
        const directories = ['']
        for (const parent of directories) {
            operation.check()
            const entries = side === 'local' ?
                await this.options.local.enumerate(this.grant, this.localPath(parent), {
                    maxEntries: Math.max(1, this.budget.maxEntries - counters.entries), signal: operation.signal,
                }) : await this.options.remote.enumerate(this.options.remoteRoot, parent,
                    Math.max(1, this.budget.maxEntries - counters.entries), operation)
            operation.check()
            for (const raw of entries) {
                let relative = raw.relative
                if (side === 'local' && this.options.localRoot) {
                    const prefix = `${this.options.localRoot}/`
                    if (!relative.startsWith(prefix)) { throw new SyncError('invalid-path') }
                    relative = relative.substring(prefix.length)
                }
                relativePath(relative)
                if (relative.split('/').slice(0, -1).join('/') !== parent || result.has(relative)) {
                    throw new SyncError('invalid-listing')
                }
                for (let depth = 1; depth <= relative.split('/').length; depth++) {
                    const path = relative.split('/').slice(0, depth).join('/')
                    const key = path.toLowerCase()
                    if (names.has(key) && names.get(key) !== path) { throw new SyncError('case-collision') }
                    names.set(key, path)
                }
                let entry = fingerprint({ ...raw, relative })
                counters.entries++
                counters.bytes += entry.size
                if (counters.entries > this.budget.maxEntries || counters.bytes > this.budget.maxBytes ||
                    relative.split('/').length > this.budget.maxDepth) { throw new SyncError('scan-budget-exceeded') }
                if (entry.kind === 'symlink') { throw new SyncError('symlink-unsupported') }
                if (entry.kind === 'directory') {
                    directories.push(relative)
                } else if (entry.size <= this.budget.fileBytes && counters.hashed + entry.size <= this.budget.hashBytes) {
                    const data = await this.read(side, relative, operation)
                    const after = await this.stat(side, relative, operation)
                    if (!after || !same(entry, after) || data.length !== entry.size) { throw new SyncError('source-changed') }
                    counters.hashed += data.length
                    entry = Object.freeze({ ...entry, contentHash: digest(data), fingerprintQuality: 'strong' })
                }
                result.set(relative, entry)
                operation.check()
            }
        }
        return result
    }

    private async stat (side: 'local'|'remote', relative: string, operation: SFTPOperation): Promise<SyncFingerprint|null> {
        operation.check()
        const entry = side === 'local' ?
            await this.options.local.lstat(this.grant, this.localPath(relative)) :
            await this.options.remote.lstat(this.options.remoteRoot, relative, operation)
        operation.check()
        return entry ? fingerprint({ ...entry, relative }) : null
    }

    private async read (side: 'local'|'remote', relative: string, operation: SFTPOperation): Promise<Uint8Array> {
        operation.check()
        const data = side === 'local' ?
            await this.options.local.readBounded(this.grant, this.localPath(relative), this.budget.fileBytes, operation.signal) :
            await this.options.remote.readBounded(this.options.remoteRoot, relative, this.budget.fileBytes, operation)
        operation.check()
        if (data.length > this.budget.fileBytes) { throw new SyncError('file-budget-exceeded') }
        return data
    }

    private diff (pair: Pair): SyncChange[] {
        const changes: SyncChange[] = []
        const previous = this.baseline?.entries
        const paths = new Set([...pair.local.keys(), ...pair.remote.keys(),
            ...(previous?.local.keys() ?? []), ...(previous?.remote.keys() ?? [])])
        for (const relative of paths) {
            const local = pair.local.get(relative), remote = pair.remote.get(relative)
            const oldLocal = previous?.local.get(relative), oldRemote = previous?.remote.get(relative)
            if (!local && !remote) {
                // Both sides deleting the same previously synchronized entry is
                // already converged and does not need an action or conflict.
                continue
            } else if ((oldLocal !== undefined && local === undefined) || (oldRemote !== undefined && remote === undefined)) {
                const otherChanged = local ? !same(local, oldLocal) : !same(remote, oldRemote)
                changes.push({ relative, kind: otherChanged ? 'conflict' : !local ? 'deleted-local' : 'deleted-remote' })
            } else if (!local || !remote) {
                const entry = local ?? remote
                if (!entry) { continue }
                const source = local ? 'local' : 'remote'
                const allowed = this.options.direction === 'two-way' || this.options.direction === `${source}-to-${source === 'local' ? 'remote' : 'local'}`
                const destination = source === 'local' ? pair.remote : pair.local
                const parentPaths = relative.split('/').slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join('/'))
                const missingParent = parentPaths.some(parent => destination.get(parent)?.kind !== 'directory')
                const weakFingerprint = !entry.contentHash || entry.fingerprintQuality !== 'strong'
                const localCreateUnavailable = source === 'remote' && !pair.localExclusiveCreate
                const supported = entry.kind === 'file' && allowed && !missingParent && !weakFingerprint && !localCreateUnavailable
                changes.push({ relative, kind: supported ? 'new-file' : 'unsupported', source,
                    reason: entry.kind !== 'file' ? 'directory-creation-unsupported' : !allowed ? 'opposite-direction' :
                        weakFingerprint ? 'strong-source-fingerprint-required' : missingParent ? 'destination-parent-unavailable' :
                            localCreateUnavailable ? 'local-capability-unsupported' : undefined })
            } else if (!same(local, remote)) {
                const bothChanged = !!previous && !same(local, oldLocal) && !same(remote, oldRemote)
                changes.push({ relative, kind: local.kind !== remote.kind || bothChanged || this.options.direction === 'two-way' && !previous ? 'conflict' :
                    !same(local, oldLocal) ? 'modified-local' : 'modified-remote' })
            }
        }
        // Rename hints require unique, actually-read strong content on the SAME side.
        for (const change of changes.filter(item => item.kind === 'new-file')) {
            const side = change.source!
            const entry = pair[side].get(change.relative)!
            if (!entry.contentHash || !previous) { continue }
            const matches = [...previous[side]].filter(([, old]) => old.kind === entry.kind && old.contentHash === entry.contentHash)
            const currentMatches = [...pair[side].values()].filter(item => item.kind === entry.kind && item.contentHash === entry.contentHash)
            if (matches.length === 1 && currentMatches.length === 1 && !pair[side].has(matches[0][0])) {
                changes[changes.indexOf(change)] = { ...change, kind: 'possible-rename', previousPath: matches[0][0] }
            }
        }
        return changes.map(change => Object.freeze(change))
    }

    private async copyNew (relative: string): Promise<void> {
        const source = this.options.direction === 'local-to-remote' ? 'local' : 'remote'
        const expected = this.current!.pair[source].get(relative)!
        if (!expected.contentHash || expected.fingerprintQuality !== 'strong') { throw new SyncError('strong-source-fingerprint-required') }
        await this.run('transfer', [this.remotePath(relative)], this.budget.taskMs, async operation => {
            // Revalidate the grant before ANY write, even for local-to-remote publication.
            await this.options.local.lstat(this.grant, this.options.localRoot)
            operation.check()
            const before = await this.stat(source, relative, operation)
            if (!before || !same(expected, before)) { throw new SyncError('source-changed') }
            const data = await this.read(source, relative, operation)
            const after = await this.stat(source, relative, operation)
            if (!after || !same(expected, after) || digest(data) !== expected.contentHash) { throw new SyncError('source-changed') }
            if (source === 'local') {
                if (!this.options.remote.capabilities.exclusiveCreate) { throw new SyncError('exclusive-create-unsupported') }
                const target = await this.stat('remote', relative, operation)
                if (target) { throw new SyncError('target-exists') }
                await this.options.local.lstat(this.grant, this.options.localRoot)
                operation.check()
                await this.options.remote.publishNewFile(this.options.remoteRoot, relative, this.chunks(data, operation), operation)
            } else {
                // Provider is authoritative: no local catch-all ENOENT conversion, no overwrite fallback.
                const handle = await this.options.local.createExclusive(this.grant, this.localPath(relative), operation.signal)
                const recoveryPath = this.localPath(relative)
                const close = operation.track(async () => {
                    try {
                        await handle.close()
                    } catch {
                        this.recoveryRequired = true
                        throw new SyncError('incomplete-new-file', recoveryPath)
                    }
                })
                try {
                    operation.check()
                    for await (const chunk of this.chunks(data, operation)) { await handle.write(chunk) }
                    operation.check()
                    await close()
                } catch {
                    this.recoveryRequired = true
                    throw new SyncError('incomplete-new-file', recoveryPath)
                } finally {
                    try {
                        await close()
                    } catch {
                        this.recoveryRequired = true
                        throw new SyncError('incomplete-new-file', recoveryPath)
                    }
                }
            }
            operation.check()
        })
        // Store exactly what was published, not an unverified post-write scan of the target.
        const entries = this.baseline!.entries
        const local = new Map(entries.local), remote = new Map(entries.remote)
        const copied = Object.freeze({ ...expected, identity: undefined })
        local.set(relative, source === 'local' ? expected : copied)
        remote.set(relative, source === 'remote' ? expected : copied)
        this.baseline = { ...this.baseline!, entries: { ...entries, local, remote } }
    }

    private async * chunks (data: Uint8Array, operation: SFTPOperation): AsyncIterable<Uint8Array> {
        const start = Date.now()
        for (let offset = 0; offset < data.length; offset += chunkSize) {
            operation.check()
            const end = Math.min(data.length, offset + chunkSize)
            const delay = start + end * 1000 / this.budget.bytesPerSecond - Date.now()
            if (delay > 0) {
                await new Promise<void>((resolve, reject) => {
                    let timer: ReturnType<typeof setTimeout>|undefined = undefined
                    const abort = () => { clearTimeout(timer); reject(new SyncError('cancelled')) }
                    timer = setTimeout(() => { operation.signal.removeEventListener('abort', abort); resolve() }, delay)
                    operation.signal.addEventListener('abort', abort, { once: true })
                    if (operation.signal.aborted) { abort() }
                })
            }
            operation.check()
            yield data.subarray(offset, end)
        }
    }

    private async run<T> (kind: 'listing'|'transfer', paths: string[], milliseconds: number,
        action: (operation: SFTPOperation) => Promise<T>): Promise<T> {
        this.check()
        const operation = await this.options.coordinator.acquire(kind, {
            owner: this.owner, generation: this.generation, signal: this.lifetime.signal,
            deadline: Date.now() + milliseconds, paths, queue: false,
        })
        const pending = Promise.resolve().then(() => { operation.check(); return action(operation) })
        // Retain the path lock until late callbacks settle; a timeout must NOT unlock a late write.
        operation.track(async () => { await pending.catch(() => undefined) })
        try {
            const value = await abortable(pending, operation)
            operation.check()
            return value
        } finally {
            let timer: ReturnType<typeof setTimeout>|undefined = undefined
            try {
                await Promise.race([
                    operation.release(),
                    new Promise<never>((resolve, reject) => {
                        timer = setTimeout(() => reject(new SyncError('cleanup-required')), 5_000)
                    }),
                ])
            } catch (error) {
                this.recoveryRequired = true
                throw error
            } finally {
                clearTimeout(timer)
            }
        }
    }

    private begin (state: SyncState): void {
        this.check()
        if (this.active) { throw new SyncError('busy') }
        this.active = true
        this.state = state
    }

    private check (): void {
        if (this.options.coordinator.generation !== this.generation) {
            this.current = undefined
            this.baseline = undefined
            this.state = 'stale'
            throw new SyncError('stale')
        }
        if (this.lifetime.signal.aborted || this.recoveryRequired) {
            throw new SyncError(this.recoveryRequired ? 'cleanup-required' : 'cancelled')
        }
    }

    private reason (error: unknown): string {
        return error instanceof Error && 'code' in error ? String(error.code) : 'scan-or-transfer-failed'
    }

    private failed (error: unknown): void {
        const reason = this.reason(error)
        const recoveryPath = error instanceof Error && 'recoveryPath' in error && typeof error.recoveryPath === 'string' ? error.recoveryPath : undefined
        this.lastProblem = Object.freeze({ code: reason, recoveryPath })
        if (reason === 'incomplete-new-file') { this.recoveryRequired = true }
        if (this.options.coordinator.generation !== this.generation || reason === 'stale') {
            this.current = undefined
            this.baseline = undefined
            this.state = 'stale'
        } else if (this.state === 'revoked') {
            return
        } else if (reason === 'invalid-local-grant') {
            this.baseline = undefined
            this.state = 'revoked'
        } else if (this.lifetime.signal.aborted) {
            this.state = 'paused'
        } else if (['target-exists', 'conflict', 'source-changed', 'local-file-exists', 'case-collision'].includes(reason)) {
            this.state = 'conflict'
        } else if (reason.includes('unsupported') || reason === 'strong-source-fingerprint-required') {
            this.state = 'unsupported'
        } else {
            this.state = 'partial'
        }
    }
}
