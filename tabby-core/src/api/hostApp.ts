import { Observable, Subject } from 'rxjs'
import { Injector } from '@angular/core'
import type { SplitHandoffLayout } from '../components/splitTab.component'
import { Logger, LogService } from '../services/log.service'
import type { DetachedTabLaunch, TabDragPoint } from './mainProcess'
export type { DetachedTabLaunch, TabDragPoint } from './mainProcess'

export enum Platform {
    Linux = 'Linux',
    macOS = 'macOS',
    Windows = 'Windows',
    Web = 'Web',
}

export interface SessionHandoff {
    terminalState: string
    isAlive: () => boolean
    attach: (port: MessagePort) => Promise<void>
    commit: () => void
    cancel: () => void
    resume: () => { state: string, output: Buffer[], input?: Buffer[] }
}

export interface TabReturn {
    handoffId: string
    point: TabDragPoint
    metadata: {
        tabTitle: string
        tabCustomTitle: string
        tabPinned: boolean
        tabColor: string|null
        tabIcon: string|null
        split?: { layout: SplitHandoffLayout, order: number[], focused: number, maximized: number }
    }
}

export interface TabDragDrop {
    targetId?: number
    point?: TabDragPoint
    position?: TabDragPoint
}

// 同一窗口的所有分屏共用一个物理端口，由最后一个分屏负责关闭。
const handoffPortUsers = new WeakMap<MessagePort, number>()

class SessionHandoffPort extends EventTarget {
    private closed = false
    private messageHandler: MessagePort['onmessage'] = null
    private messageErrorHandler: MessagePort['onmessageerror'] = null
    private hasMessageListener = false
    private readonly pending: MessageEvent[] = []

    private readonly message = (event: MessageEvent) => {
        if (event.data?.sessionId !== this.id) {
            return
        }
        const sessionEvent = new MessageEvent('message', {
            data: event.data.message,
            origin: event.origin,
            lastEventId: event.lastEventId,
            source: event.source,
            ports: [...event.ports],
        })
        if (this.hasMessageListener) {
            this.dispatchEvent(sessionEvent)
        } else {
            this.pending.push(sessionEvent)
        }
    }

    private readonly messageError = (event: MessageEvent) => {
        if (this.closed) {
            return
        }
        this.dispatchEvent(new MessageEvent('messageerror', {
            data: event.data,
            origin: event.origin,
            lastEventId: event.lastEventId,
            source: event.source,
            ports: [...event.ports],
        }))
    }

    constructor (private port: MessagePort, private id: string) {
        super()
        handoffPortUsers.set(port, (handoffPortUsers.get(port) ?? 0) + 1)
        port.addEventListener('message', this.message)
        port.addEventListener('messageerror', this.messageError)
        port.start()
    }

    override addEventListener (type: string, callback: EventListenerOrEventListenerObject|null,
        options?: boolean|AddEventListenerOptions): void {
        super.addEventListener(type, callback, options)
        if (type === 'message' && callback) {
            this.hasMessageListener = true
            this.flushPending()
        }
    }

    override removeEventListener (type: string, callback: EventListenerOrEventListenerObject|null,
        options?: boolean|EventListenerOptions): void {
        super.removeEventListener(type, callback, options)
    }

    postMessage (data: unknown, transfer?: Transferable[]): void {
        if (!this.closed) {
            this.port.postMessage({ sessionId: this.id, message: data }, transfer ?? [])
        }
    }

    close (): void {
        if (this.closed) {
            return
        }
        this.closed = true
        this.pending.length = 0
        this.onmessage = null
        this.onmessageerror = null
        this.port.removeEventListener('message', this.message)
        this.port.removeEventListener('messageerror', this.messageError)
        const remaining = handoffPortUsers.get(this.port)! - 1
        if (remaining) {
            handoffPortUsers.set(this.port, remaining)
        } else {
            handoffPortUsers.delete(this.port)
            this.port.close()
        }
    }

    start (): void {
        this.port.start()
    }

    get onmessage (): MessagePort['onmessage'] { return this.messageHandler }
    set onmessage (handler: MessagePort['onmessage']) {
        if (this.messageHandler) {
            super.removeEventListener('message', this.messageHandler)
        }
        this.messageHandler = handler
        if (handler) {
            this.hasMessageListener = true
            super.addEventListener('message', handler)
            this.flushPending()
        }
    }

    get onmessageerror (): MessagePort['onmessageerror'] { return this.messageErrorHandler }
    set onmessageerror (handler: MessagePort['onmessageerror']) {
        if (this.messageErrorHandler) {
            super.removeEventListener('messageerror', this.messageErrorHandler)
        }
        this.messageErrorHandler = handler
        if (handler) {
            super.addEventListener('messageerror', handler)
        }
    }

    private flushPending (): void {
        for (const event of this.pending.splice(0)) {
            this.dispatchEvent(event)
        }
    }
}

export function createSessionHandoffPort (port: MessagePort, id: string): MessagePort {
    return new SessionHandoffPort(port, id) as MessagePort
}

/** Provides interaction with the main process */
export abstract class HostAppService {
    abstract get platform (): Platform
    abstract get configPlatform (): Platform

    protected settingsUIRequest = new Subject<void>()
    protected configChangeBroadcast = new Subject<void>()
    protected detachedSessionWindowClosed = new Subject<string>()
    protected tabReturned = new Subject<TabReturn>()
    protected tabDragOver = new Subject<TabDragPoint|null>()
    protected incomingDetachedTab = new Subject<DetachedTabLaunch>()
    protected logger: Logger

    /**
     * Fired when Preferences is selected in the macOS menu
     */
    get settingsUIRequest$ (): Observable<void> { return this.settingsUIRequest }

    /**
     * Fired when another window modified the config file
     */
    get configChangeBroadcast$ (): Observable<void> { return this.configChangeBroadcast }
    get detachedSessionWindowClosed$ (): Observable<string> { return this.detachedSessionWindowClosed }
    get tabReturned$ (): Observable<TabReturn> { return this.tabReturned }
    get tabDragOver$ (): Observable<TabDragPoint|null> { return this.tabDragOver }
    get incomingDetachedTab$ (): Observable<DetachedTabLaunch> { return this.incomingDetachedTab }

    constructor (
        injector: Injector,
    ) {
        this.logger = injector.get(LogService).create('hostApp')
    }

    abstract newWindow (): void

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    async openDetachedTab (_tab: DetachedTabLaunch, _onPort: (port: MessagePort) => Promise<void>): Promise<boolean> { return false }

    async beginTabReturn (_handoffId: string, _sessionIds: string[], _target: { targetId: number, point: TabDragPoint }, _metadata: TabReturn['metadata']): Promise<boolean> { return false }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    cancelTabReturn (_handoffId: string): void { }

    async acceptDetachedTab (_handoffId: string): Promise<MessagePort> { throw new Error('Detached tabs are not supported') }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    rejectDetachedTab (_handoffId: string): void { }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    startTabDrag (_rect: { x: number, y: number, width: number, height: number }, _title: string, _onlyTab: boolean): void { }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    moveTabDrag (_outside: boolean): void { }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    endTabDrag (): void { }

    async dropTabDrag (_position: TabDragPoint, _onlyTab: boolean): Promise<TabDragDrop|null> { return null }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    releaseDetachedTab (_handoffId: string): void { }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    returnDetachedSession (_handoffId: string, _sessionId: string): void { }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    emitReady (): void { }

    abstract relaunch (): void

    abstract quit (): void
}
