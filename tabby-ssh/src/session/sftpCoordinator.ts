export type SFTPOperationKind = 'transfer'|'listing'|'exec'

export interface SFTPOperationOptions {
    owner: object
    generation: number
    signal?: AbortSignal
    /** Absolute time in milliseconds. A finite default also applies to legacy callers. */
    deadline?: number
    /** Periodic callers should skip a sample rather than queue behind themselves. */
    key?: string
    /** Normalized remote paths held exclusively for the operation's lifetime. */
    paths?: string[]
    lane?: 'metrics'|'network'|'control'
    queue?: boolean
}

export class SFTPOperationError extends Error {
    readonly code: 'cancelled'|'stale'|'deadline'|'busy'

    constructor (code: SFTPOperationError['code'], message: string = code) {
        super(message)
        this.code = code
    }
}

export interface SFTPOperation {
    readonly signal: AbortSignal
    check: () => void
    track: (close: () => Promise<void>) => () => Promise<void>
    release: () => Promise<void>
}

interface Request {
    kind: SFTPOperationKind
    options: SFTPOperationOptions
    controller: AbortController
    resources: Set<() => Promise<void>>
    resolve: (operation: SFTPOperation) => void
    reject: (error: Error) => void
    done: Promise<void>
    finish: () => void
    dispose: () => void
    started: boolean
    closing?: Promise<void>
    failure?: Error
}

/** One instance per SSH connection, shared by all of its SFTP wrappers. */
export class SFTPCoordinator {
    get generation (): number { return this.currentGeneration }
    private currentGeneration = 0
    private requests = new Set<Request>()
    private queue: Request[] = []
    private active = { transfer: 0, listing: 0, exec: 0 }
    private readonly limits = { transfer: 2, listing: 1, exec: 3 }
    private invalidating?: Promise<void>
    private cleanupFailed = false
    private cancelledOwners = new WeakSet()

    async acquire (kind: SFTPOperationKind, options: SFTPOperationOptions): Promise<SFTPOperation> {
        const deadline = options.deadline ?? Date.now() + 300_000
        options = { ...options, paths: options.paths?.slice(), deadline }
        this.checkOptions(options)
        if (options.key && [...this.requests].some(request => request.options.owner === options.owner && request.options.key === options.key)) {
            throw new SFTPOperationError('busy')
        }
        const available = this.available(kind, options)
        if (!available && (options.queue === false || this.queue.length >= 4)) {
            throw new SFTPOperationError('busy')
        }
        return new Promise<SFTPOperation>((resolve, reject) => {
            let finish: () => void = () => undefined
            const done = new Promise<void>(r => { finish = r })
            const controller = new AbortController()
            const request: Request = {
                kind, options, controller, resources: new Set(), resolve, reject, done, finish,
                dispose: () => undefined, started: false,
            }
            const abort = () => this.cancel(request, new SFTPOperationError('cancelled'))
            const timeout = setTimeout(() => this.cancel(request, new SFTPOperationError('deadline')),
                Math.min(0x7fffffff, deadline - Date.now()))
            options.signal?.addEventListener('abort', abort, { once: true })
            request.dispose = () => {
                clearTimeout(timeout)
                options.signal?.removeEventListener('abort', abort)
            }
            this.requests.add(request)
            if (available) {
                this.start(request)
            } else {
                this.queue.push(request)
            }
        })
    }

    async run<T> (kind: SFTPOperationKind, options: SFTPOperationOptions, work: (operation: SFTPOperation) => Promise<T>): Promise<T> {
        const operation = await this.acquire(kind, options)
        try {
            operation.check()
            const result = await work(operation)
            operation.check()
            return result
        } finally {
            await operation.release()
        }
    }

    async cancelOwner (owner: object): Promise<void> {
        this.cancelledOwners.add(owner)
        const requests = [...this.requests].filter(request => request.options.owner === owner)
        for (const request of requests) {
            this.cancel(request, new SFTPOperationError('cancelled'))
        }
        await Promise.all(requests.map(request => request.done))
    }

    async whenReady (): Promise<void> {
        await this.invalidating
        if (this.cleanupFailed) {
            throw new SFTPOperationError('stale', 'SFTP resource cleanup failed; a new SSH connection is required')
        }
    }

    /** New work remains blocked until every old-generation operation has settled. */
    invalidate (): Promise<void> {
        if (this.invalidating) {
            return this.invalidating
        }
        this.currentGeneration++
        const requests = [...this.requests]
        // Publish the barrier before dispatching abort events, whose handlers can re-enter.
        this.invalidating = Promise.all(requests.map(request => request.done)).then(() => {
            if (this.cleanupFailed) {
                throw new SFTPOperationError('stale', 'SFTP resource cleanup failed; a new SSH connection is required')
            }
        }).finally(() => {
            this.invalidating = undefined
        })
        for (const request of requests) {
            this.cancel(request, new SFTPOperationError('stale'))
        }
        return this.invalidating
    }

    private checkOptions (options: SFTPOperationOptions): void {
        if (this.invalidating) { throw new SFTPOperationError('stale') }
        if (this.cleanupFailed) { throw new SFTPOperationError('stale') }
        if (options.generation !== this.generation) { throw new SFTPOperationError('stale') }
        if (options.signal?.aborted) { throw new SFTPOperationError('cancelled') }
        if (this.cancelledOwners.has(options.owner)) { throw new SFTPOperationError('cancelled') }
        if (options.deadline !== undefined && (!Number.isFinite(options.deadline) || options.deadline <= Date.now())) {
            throw new SFTPOperationError('deadline')
        }
    }

    private available (kind: SFTPOperationKind, options: SFTPOperationOptions): boolean {
        return this.active[kind] < this.limits[kind] && ![...this.requests].some(request =>
            request.started && ((request.options.paths?.some(path => options.paths?.includes(path)) ?? false) ||
                (kind === 'exec' && request.kind === 'exec' && (request.options.lane ?? 'control') === (options.lane ?? 'control'))),
        )
    }

    private start (request: Request): void {
        request.started = true
        this.active[request.kind]++
        request.resolve({
            signal: request.controller.signal,
            check: () => {
                if (request.failure) {
                    throw request.failure
                }
                this.checkOptions(request.options)
            },
            track: close => {
                let closing: Promise<void>|undefined = undefined
                const cleanup = () => {
                    closing ??= Promise.resolve().then(close)
                    return closing
                }
                request.resources.add(cleanup)
                if (request.controller.signal.aborted) {
                    void cleanup().catch(() => undefined)
                }
                return cleanup
            },
            release: () => {
                request.closing ??= Promise.resolve().then(() => this.release(request))
                return request.closing
            },
        })
    }

    private cancel (request: Request, error: Error): void {
        if (request.failure) {
            return
        }
        request.failure = error
        request.controller.abort()
        for (const close of request.resources) {
            void close().catch(() => undefined)
        }
        if (!request.started) {
            this.queue = this.queue.filter(item => item !== request)
            request.reject(error)
            this.complete(request)
        }
    }

    private async release (request: Request): Promise<void> {
        try {
            // Preserve cleanup errors, but still await every resource and release the slot.
            const results = await Promise.allSettled([...request.resources].map(close => close()))
            const failed = results.find(result => result.status === 'rejected')
            if (failed?.status === 'rejected') {
                this.cleanupFailed = true
                for (const other of this.requests) {
                    if (other !== request) {
                        this.cancel(other, new SFTPOperationError('stale'))
                    }
                }
                throw failed.reason
            }
        } finally {
            this.active[request.kind]--
            this.complete(request)
            for (const next of [...this.queue]) {
                if (this.available(next.kind, next.options)) {
                    this.queue.splice(this.queue.indexOf(next), 1)
                    this.start(next)
                }
            }
        }
    }

    private complete (request: Request): void {
        request.dispose()
        this.requests.delete(request)
        request.finish()
    }
}
