import { firstValueFrom, ReplaySubject } from 'rxjs'
import type { Logger } from 'tabby-core'
import type { SessionHandoff } from 'tabby-core/typings/api/hostApp'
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
    let returnedState: string|undefined = undefined
    let resumed = false
    let ownerClosed = false
    let cleanup: () => void = () => undefined
    let cancel: () => void = () => undefined
    const queue: Buffer[] = []
    let queuedBytes = 0
    const output = session.binaryOutput$.subscribe(data => {
        if (committed && !returned) {
            port!.postMessage({ type: 'output', data })
        } else if (!cancelled && !resumed) {
            queuedBytes += data.length
            if (queuedBytes > 8 * 1024 * 1024) {
                cancel()
            } else {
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
                        returned = false
                        returnedState = undefined
                        for (const data of queue.splice(0)) {
                            target.postMessage({ type: 'output', data })
                        }
                        queuedBytes = 0
                    } else if (message.type === 'return' && committed) {
                        returned = true
                        target.postMessage({ type: 'return-ready' })
                    } else if (message.type === 'return-state' && committed && returned && typeof message.state === 'string') {
                        returnedState = message.state
                        target.postMessage({ type: 'returned' })
                    } else if (committed && !returned) {
                        switch (message.type) {
                            case 'input':
                                session.feedFromTerminal(Buffer.from(message.data))
                                break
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
                return { state: returnedState ?? terminalState, output: [] }
            }
            resumed = true
            const bufferedOutput = [...queue]
            queuedBytes = 0
            cleanup()
            return { state: returnedState ?? terminalState, output: bufferedOutput }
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
    private committed = false
    private returningToOwner = false
    private closeResolve?: (returned?: boolean) => void
    private returnSnapshot?: () => Promise<string>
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
                    this.closeResolve?.(true)
                    break
                case 'return-ready':
                    void this.sendReturnState()
                    break
            }
        }
    }

    waitForState (): Promise<string> { return firstValueFrom(this.savedState) }
    acknowledgeAttached (): void { this.port.postMessage({ type: 'attached' }) }
    start (): Promise<void> { return Promise.resolve() }
    write (data: Buffer): void { this.port.postMessage({ type: 'input', data }) }
    kill (): void { void this.destroy() }
    getID (): string|null { return this.ptyId }
    isReturningToOwner (): boolean { return this.returningToOwner }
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

    private async finish (returned = false): Promise<void> {
        this.returningToOwner = returned
        this.savedState.complete()
        this.port.close()
        for (const resolve of this.requests.values()) {
            resolve(null)
        }
        await super.destroy()
        this.closeResolve?.(returned)
        this.closeResolve = undefined
    }

    private async sendReturnState (): Promise<void> {
        const request = this.closeResolve
        if (!request) {
            return
        }
        try {
            const state = await this.returnSnapshot?.()
            if (this.closeResolve === request) {
                this.port.postMessage({ type: 'return-state', state })
            }
        } catch {
            if (this.closeResolve === request) {
                this.port.postMessage({ type: 'return-state' })
            }
        }
    }

    async destroy (): Promise<void> {
        if (!this.open) {
            return
        }
        // Let the owner process the close request and destroy the actual live session
        // before tearing down this endpoint; closing immediately can drop the queued IPC.
        if (!this.committed) {
            const closed = new Promise<void>(resolve => { this.closeResolve = () => resolve() })
            this.port.postMessage({ type: 'close' })
            const timeout = new Promise<void>(resolve => {
                const timer = setTimeout(resolve, 2000)
                closed.then(() => clearTimeout(timer))
            })
            await Promise.race([closed, timeout])
            await this.finish()
            return
        }
        const closed = new Promise<void>(resolve => { this.closeResolve = () => resolve() })
        this.port.postMessage({ type: 'close' })
        const timeout = new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 2000)
            closed.then(() => clearTimeout(timer))
        })
        await Promise.race([closed, timeout])
        await this.finish()
    }

    // Keep the proxy alive until every pane in the dragged group is ready to return.
    async prepareReturn (snapshot?: () => Promise<string>): Promise<boolean> {
        if (this.open && !this.committed) {
            await Promise.race([this.committedAck, new Promise<void>(resolve => setTimeout(resolve, 2000))])
        }
        if (!this.committed || !this.open) {
            return false
        }
        this.returnSnapshot = snapshot
        return new Promise(resolve => {
            const timer = setTimeout(() => this.closeResolve?.(false), 2000)
            this.closeResolve = value => {
                clearTimeout(timer)
                this.closeResolve = undefined
                this.returnSnapshot = undefined
                resolve(!!value)
            }
            this.port.postMessage({ type: 'return' })
        })
    }

    cancelReturn (): void {
        if (this.open) {
            this.port.postMessage({ type: 'cancel-return' })
        }
    }

    async commitReturn (): Promise<void> {
        await this.finish(true)
    }

    async returnToOwner (snapshot?: () => Promise<string>): Promise<boolean> {
        const acknowledged = await this.prepareReturn(snapshot)
        if (!this.committed) {
            await this.destroy()
        } else {
            await this.finish(acknowledged)
        }
        return acknowledged
    }
}
