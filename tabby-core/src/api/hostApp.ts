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

export function createSessionHandoffPort (port: MessagePort, id: string): MessagePort {
    let onmessage: ((event: MessageEvent) => void)|null = null
    let onmessageerror: ((event: MessageEvent) => void)|null = null
    const pending: MessageEvent[] = []
    const message = (event: MessageEvent) => {
        if (event.data?.sessionId === id) {
            const sessionEvent = { ...event, data: event.data.message } as MessageEvent
            if (onmessage) {
                onmessage(sessionEvent)
            } else {
                pending.push(sessionEvent)
            }
        }
    }
    const messageError = (event: MessageEvent) => onmessageerror?.(event)
    port.addEventListener('message', message)
    port.addEventListener('messageerror', messageError)
    port.start()
    return {
        postMessage: (data: unknown, transfer?: Transferable[]) => port.postMessage({ sessionId: id, message: data }, transfer ?? []),
        close: () => {
            port.removeEventListener('message', message)
            port.removeEventListener('messageerror', messageError)
        },
        start: () => undefined,
        get onmessage () { return onmessage as any },
        set onmessage (handler: any) {
            onmessage = handler
            if (handler) {
                for (const event of pending.splice(0)) {
                    handler(event)
                }
            }
        },
        get onmessageerror () { return onmessageerror as any },
        set onmessageerror (handler: any) { onmessageerror = handler },
    } as MessagePort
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
