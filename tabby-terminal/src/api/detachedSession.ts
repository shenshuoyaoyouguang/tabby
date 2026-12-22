import { firstValueFrom, ReplaySubject } from 'rxjs'
import type { Logger, SessionHandoff } from 'tabby-core'
import { BaseSession } from '../session'

export type { SessionHandoff }

interface Child { pid: number, ppid: number, command: string }
interface OwnerSession extends BaseSession { getChildProcesses?: () => Promise<Child[]>, getID?: () => string|null }

/** Queue output at the same boundary as the old frontend's write queue. */
export async function prepareHandoff (
    session: OwnerSession,
    snapshot: () => Promise<string>,
    releaseView: () => void,
    close: () => void,
): Promise<SessionHandoff> {
    let port: MessagePort|undefined = undefined
    let fail: ((error: Error) => void)|undefined = undefined
    let committed = false
    let cancelled = false
    let returned = false
    let returnedState = ''
    let resumed = false
    let ownerClosed = false
    let cleanup: () => void = () => undefined
    let cancel: () => void = () => undefined
    const queue: Buffer[] = []
    const returnInput: { id: number, data: Buffer }[] = []
    let queuedBytes = 0
    const output = session.binaryOutput$.subscribe(data => {
        if (committed && !returned) {
            port!.postMessage({ type: 'output', data })
        } else if (!cancelled && !resumed) {
            if (queuedBytes + data.length > 8 * 1024 * 1024) {
                if (committed && returned) {
                    // Abort the return transaction before the replay buffer loses data.
                    // Resume forwarding live output to the detached view and let its
                    // pending return resolve as unsuccessful.
                    returned = false
                    for (const input of returnInput.splice(0)) {
                        session.feedFromTerminal(input.data)
                        port!.postMessage({ type: 'return-input-queued', id: input.id })
                    }
                    for (const buffered of queue) {
                        port!.postMessage({ type: 'output', data: buffered })
                    }
                    queue.length = 0
                    queuedBytes = 0
                    port!.postMessage({ type: 'output', data })
                    port!.postMessage({ type: 'return-overflow' })
                } else {
                    cancel()
                }
            } else {
                queuedBytes += data.length
                queue.push(data)
            }
        }
    })
    const ended = session.destroyed$.subscribe(() => {
        if (committed) {
            port!.postMessage({ type: 'closed' })
            cleanup()
            if (!ownerClosed) {
                ownerClosed = true
                close()
            }
        } else {
            cancel()
        }
    })
    cleanup = () => {
        output.unsubscribe()
        ended.unsubscribe()
        queue.length = 0
        port?.close()
    }
    cancel = () => {
        if (!committed && !cancelled) {
            cancelled = true
            fail?.(new Error('Session handoff cancelled'))
            port?.postMessage({ type: 'closed' })
            cleanup()
        }
    }
    // Anything already queued in xterm is covered by the snapshot. Clear before the
    // asynchronous snapshot so subsequent output is retained for replay after attach.
    queue.length = 0
    queuedBytes = 0
    const terminalState = await snapshot().catch(error => {
        cancel()
        throw error
    })
    return {
        terminalState,
        isAlive: () => session.open && !cancelled,
        cancel,
        attach: async target => {
            if (cancelled || port !== undefined || !session.open) {
                target.close()
                throw new Error('Session no longer available for handoff')
            }
            port = target
            await new Promise<void>((resolve, reject) => {
                fail = reject
                target.onmessageerror = cancel
                target.onmessage = ({ data: message }) => {
                    if (message.type === 'attached') {
                        resolve()
                    } else if (message.type === 'close') {
                        if (committed) {
                            if (!ownerClosed) {
                                ownerClosed = true
                                close()
                            }
                        } else {
                            cancel()
                        }
                    } else if (message.type === 'cancel-return' && committed && returned) {
                        for (const input of returnInput.splice(0)) {
                            session.feedFromTerminal(input.data)
                            target.postMessage({ type: 'return-input-queued', id: input.id })
                        }
                        if (message.preserveOutput !== true) {
                            returned = false
                            returnedState = ''
                            for (const data of queue.splice(0)) {
                                target.postMessage({ type: 'output', data })
                            }
                            queuedBytes = 0
                        }
                        // A closing detached view cannot replay buffered output. Keep
                        // the owner in return mode until the host restores it and calls
                        // resume(), which transfers the snapshot and buffered output.
                        target.postMessage({ type: 'return-cancelled' })
                    } else if (message.type === 'cancel-return' && committed) {
                        target.postMessage({ type: 'return-cancelled' })
                    } else if (message.type === 'return' && committed) {
                        returned = true
                        target.postMessage({ type: 'return-ready' })
                    } else if (message.type === 'return-state' && committed && returned) {
                        returnedState = typeof message.state === 'string' ? message.state : terminalState
                        target.postMessage({ type: 'returned' })
                    } else if (message.type === 'return-input' && committed) {
                        const data = Buffer.from(message.data)
                        if (returned) {
                            returnInput.push({ id: message.id, data })
                        } else {
                            session.feedFromTerminal(data)
                        }
                        target.postMessage({ type: 'return-input-queued', id: message.id })
                    } else if (message.type === 'input' && committed) {
                        session.feedFromTerminal(Buffer.from(message.data))
                    } else if (committed && !returned) {
                        switch (message.type) {
                            case 'resize':
                                session.resize(message.columns, message.rows)
                                break
                            case 'getChildProcesses':
                            case 'getWorkingDirectory': {
                                const result = message.type === 'getChildProcesses' ? session.getChildProcesses?.() : session.getWorkingDirectory()
                                Promise.resolve(result).then(value => target.postMessage({ type: 'response', id: message.id, value }))
                                    .catch(() => target.postMessage({ type: 'response', id: message.id, value: null }))
                                break
                            }
                        }
                    }
                }
                target.postMessage({ type: 'state', state: terminalState, ptyId: session.getID?.(), supportsCWD: session.supportsWorkingDirectory() })
            })
        },
        commit: () => {
            if (!port || cancelled || committed || !session.open) {
                throw new Error('Session handoff no longer active')
            }
            committed = true
            releaseView()
            for (const data of queue) {
                port.postMessage({ type: 'output', data })
            }
            queue.length = 0
            queuedBytes = 0
            port.postMessage({ type: 'committed' })
        },
        resume: () => {
            if (!committed || resumed) {
                return { state: returnedState || terminalState, output: [] }
            }
            resumed = true
            const bufferedOutput = [...queue]
            const bufferedInput = returnInput.map(input => input.data)
            returnInput.length = 0
            queuedBytes = 0
            cleanup()
            return { state: returnedState || terminalState, output: bufferedOutput, input: bufferedInput }
        },
    }
}

/** The detached renderer only displays output already processed by the owner's middleware. */
export class DetachedTerminalSession extends BaseSession {
    private savedState = new ReplaySubject<string>(1)
    private nextRequestId = 0
    private requests = new Map<number, (value: unknown) => void>()
    private ptyId: string|null = null
    private supportsCWD = false
    private lastSize?: { columns: number, rows: number }
    private pendingInput: Buffer[] = []
    private pendingReturnInput = new Map<number, Buffer>()
    private committed = false
    private isHandoffTeardownValue = false
    private returnPhase = false
    private destroyResolve?: () => void
    private returnResolve?: (returned: boolean) => void
    private returnTimer?: ReturnType<typeof setTimeout>
    private returnSnapshot?: () => Promise<string>
    private returnInputAccepted?: () => void
    private returnCancelAccepted?: () => void
    private committedResolve!: () => void
    private committedAck = new Promise<void>(resolve => { this.committedResolve = resolve })

    constructor (logger: Logger, private port: MessagePort) {
        super(logger)
        this.open = true
        port.onmessage = ({ data: message }) => {
            switch (message.type) {
                case 'state':
                    this.ptyId = message.ptyId ?? null
                    this.supportsCWD = message.supportsCWD
                    this.savedState.next(message.state)
                    this.savedState.complete()
                    break
                case 'committed':
                    this.committed = true
                    this.committedResolve()
                    if (this.lastSize) {
                        this.resize(this.lastSize.columns, this.lastSize.rows)
                    }
                    for (const data of this.pendingInput.splice(0)) {
                        this.port.postMessage({ type: 'input', data })
                    }
                    break
                case 'response':
                    this.requests.get(message.id)?.(message.value)
                    break
                case 'output': {
                    const data = Buffer.from(message.data)
                    this.output.next(data.toString())
                    this.binaryOutput.next(data)
                    break
                }
                case 'closed':
                    void this.finish()
                    break
                case 'returned':
                    this.returnResolve?.(true)
                    break
                case 'return-ready':
                    void this.sendReturnState()
                    break
                case 'return-overflow':
                    this.returnResolve?.(false)
                    break
                case 'return-cancelled':
                    this.returnPhase = false
                    this.returnResolve?.(false)
                    this.returnCancelAccepted?.()
                    this.returnCancelAccepted = undefined
                    break
                case 'return-input-queued':
                    this.pendingReturnInput.delete(message.id)
                    if (!this.pendingReturnInput.size) {
                        this.returnInputAccepted?.()
                        this.returnInputAccepted = undefined
                    }
                    break
            }
        }
    }

    waitForState (): Promise<string> { return firstValueFrom(this.savedState) }
    acknowledgeAttached (): void { this.port.postMessage({ type: 'attached' }) }
    start (): Promise<void> { return Promise.resolve() }
    write (data: Buffer): void {
        if (this.committed) {
            if (this.returnPhase) {
                const id = ++this.nextRequestId
                this.pendingReturnInput.set(id, Buffer.from(data))
                this.port.postMessage({ type: 'return-input', id, data })
            } else {
                this.port.postMessage({ type: 'input', data })
            }
        } else {
            this.pendingInput.push(Buffer.from(data))
        }
    }

    get isHandoffTeardown (): boolean { return this.isHandoffTeardownValue }
    kill (): void { void this.destroy() }
    getID (): string|null { return this.ptyId }
    supportsWorkingDirectory (): boolean { return this.supportsCWD }
    gracefullyKillProcess (): Promise<void> { return Promise.resolve() }

    resize (columns: number, rows: number): void {
        this.lastSize = { columns, rows }
        if (this.committed) {
            this.port.postMessage({ type: 'resize', columns, rows })
        }
    }

    private async request<T> (type: string, fallback: T): Promise<T> {
        if (!this.committed || !this.open) {
            return fallback
        }
        return new Promise(resolve => {
            const id = ++this.nextRequestId
            let timer: ReturnType<typeof setTimeout>|undefined = undefined
            const finish = (value: unknown) => {
                if (timer) {
                    clearTimeout(timer)
                }
                this.requests.delete(id)
                resolve((value ?? fallback) as T)
            }
            timer = setTimeout(() => finish(null), 5000)
            this.requests.set(id, finish)
            this.port.postMessage({ type, id })
        })
    }

    getChildProcesses (): Promise<Child[]> { return this.request('getChildProcesses', []) }
    getWorkingDirectory (): Promise<string|null> { return this.request('getWorkingDirectory', null) }

    private waitForReturnInput (): Promise<void> {
        if (!this.pendingReturnInput.size) {
            return Promise.resolve()
        }
        return new Promise(resolve => { this.returnInputAccepted = resolve })
    }

    private async finish (returned = false): Promise<void> {
        this.savedState.complete()
        this.pendingInput = []
        this.pendingReturnInput.clear()
        this.returnInputAccepted?.()
        this.returnInputAccepted = undefined
        this.returnCancelAccepted?.()
        this.returnCancelAccepted = undefined
        if (this.returnTimer) {
            clearTimeout(this.returnTimer)
            this.returnTimer = undefined
        }
        this.port.close()
        for (const resolve of this.requests.values()) {
            resolve(null)
        }
        await super.destroy()
        this.destroyResolve?.()
        this.destroyResolve = undefined
        const resolveReturn = this.returnResolve
        this.returnResolve = undefined
        resolveReturn?.(returned)
    }

    private async sendReturnState (): Promise<void> {
        const request = this.returnResolve
        if (!request) {
            return
        }
        try {
            const state = await this.returnSnapshot?.()
            if (this.returnResolve === request) {
                this.port.postMessage({ type: 'return-state', state })
            }
        } catch {
            if (this.returnResolve === request) {
                this.port.postMessage({ type: 'return-state' })
            }
        }
    }

    async destroy (): Promise<void> {
        if (!this.open) {
            return
        }
        this.isHandoffTeardownValue = true
        // Let the owner process the close request and destroy the actual live session
        // before tearing down this endpoint; closing immediately can drop the queued IPC.
        if (!this.committed) {
            this.port.postMessage({ type: 'close' })
            await this.finish()
            return
        }
        const closed = new Promise<void>(resolve => { this.destroyResolve = resolve })
        this.port.postMessage({ type: 'close' })
        const timeout = new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 2000)
            closed.then(() => clearTimeout(timer))
        })
        await Promise.race([closed, timeout])
        await this.finish()
    }

    // Keep the proxy alive until every pane in the dragged group is ready to return.
    async prepareReturn (snapshot?: () => Promise<string>, preserveOutputOnFailure = false): Promise<boolean> {
        if (this.open && !this.committed) {
            await Promise.race([this.committedAck, new Promise<void>(resolve => setTimeout(resolve, 2000))])
        }
        if (!this.committed || !this.open) {
            return false
        }
        if (this.returnResolve) {
            return false
        }
        this.returnSnapshot = snapshot
        this.returnPhase = true
        return new Promise(resolve => {
            const finish = (value: boolean) => {
                if (this.returnTimer) {
                    clearTimeout(this.returnTimer)
                    this.returnTimer = undefined
                }
                if (this.returnResolve === finish) {
                    this.returnResolve = undefined
                }
                this.returnSnapshot = undefined
                if (!value) {
                    this.returnPhase = false
                }
                resolve(value)
            }
            this.returnTimer = setTimeout(() => {
                this.port.postMessage({ type: 'cancel-return', preserveOutput: preserveOutputOnFailure })
            }, 2000)
            this.returnResolve = finish
            this.port.postMessage({ type: 'return' })
        })
    }

    async cancelReturn (): Promise<void> {
        if (!this.open || !this.returnPhase) {
            return
        }
        this.returnPhase = false
        await new Promise<void>(resolve => {
            this.returnCancelAccepted = resolve
            this.port.postMessage({ type: 'cancel-return' })
        })
    }

    async commitReturn (): Promise<void> {
        this.isHandoffTeardownValue = true
        await this.waitForReturnInput()
        this.returnPhase = false
        await this.finish(true)
    }

    async returnToOwner (snapshot?: () => Promise<string>): Promise<boolean> {
        const acknowledged = await this.prepareReturn(snapshot, true)
        if (!this.committed) {
            await this.destroy()
        } else {
            if (!acknowledged) {
                // False is reported only after the owner has cancelled return or
                // rolled back an output-overflow. Its queued input is now safe.
            }
            this.isHandoffTeardownValue = true
            await this.waitForReturnInput()
            this.returnPhase = false
            await this.finish()
        }
        return acknowledged
    }
}
