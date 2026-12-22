import { Injectable, NgZone, Injector } from '@angular/core'
import { isWindowsBuild, WIN_BUILD_FLUENT_BG_SUPPORTED, HostAppService, Platform, CLIHandler, DetachedTabLaunch, TabDragDrop, TabReturn, TabDragPoint } from 'tabby-core'
import { ElectronService } from '../services/electron.service'


@Injectable({ providedIn: 'root' })
export class ElectronHostAppService extends HostAppService {
    private pendingHandoffs = new Map<string, {
        source: boolean
        accept: (port: MessagePort) => Promise<void>
        reject: (error: Error) => void
    }>()

    get platform (): Platform {
        return this.configPlatform
    }

    get configPlatform (): Platform {
        return {
            win32: Platform.Windows,
            darwin: Platform.macOS,
            linux: Platform.Linux,
        }[process.platform]
    }

    constructor (
        private zone: NgZone,
        private electron: ElectronService,
        injector: Injector,
    ) {
        super(injector)

        for (const channel of ['host:detached-session-port', 'host:tab-handoff-source']) {
            electron.ipcRenderer.on(channel, (event, data: { handoffId: string }) => {
                const port = (event as any).ports?.[0] as MessagePort|undefined
                if (!port) {
                    return
                }
                const handoff = this.pendingHandoffs.get(data.handoffId)
                if (!handoff) {
                    port.close()
                    return
                }
                handoff.accept(port).catch(handoff.reject)
            })
        }
        electron.ipcRenderer.on('host:detached-session-window-closed', (_event, handoffId: string) => {
            const handoff = this.pendingHandoffs.get(handoffId)
            if (handoff?.source) {
                handoff.reject(new Error('Detached tab window was closed'))
            }
            this.zone.run(() => this.detachedSessionWindowClosed.next(handoffId))
        })
        electron.ipcRenderer.on('host:tab-returned', (_event, returned: TabReturn) => {
            this.zone.run(() => this.tabReturned.next(returned))
        })
        electron.ipcRenderer.on('host:detached-session-failed', (_event, handoffId: string) => {
            this.pendingHandoffs.get(handoffId)?.reject(new Error('Detached tab window closed before handoff completed'))
        })
        electron.ipcRenderer.on('host:preferences-menu', () => this.zone.run(() => this.settingsUIRequest.next()))
        electron.ipcRenderer.on('host:tab-drag-over', (_event, point) => this.zone.run(() => this.tabDragOver.next(point)))
        electron.ipcRenderer.on('host:incoming-detached-tab', (_event, launch: DetachedTabLaunch) => {
            this.zone.run(() => this.incomingDetachedTab.next(launch))
        })

        electron.ipcRenderer.on('cli', (_$event, argv: any, cwd: string, secondInstance: boolean) => this.zone.run(async () => {
            const event = { argv, cwd, secondInstance }
            this.logger.info('CLI arguments received:', event)

            const cliHandlers = injector.get(CLIHandler) as unknown as CLIHandler[]
            cliHandlers.sort((a, b) => b.priority - a.priority)

            let handled = false
            for (const handler of cliHandlers) {
                if (handled && handler.firstMatchOnly) {
                    continue
                }
                if (await handler.handle(event)) {
                    this.logger.info('CLI handler matched:', handler.constructor.name)
                    handled = true
                }
            }
        }))

        electron.ipcRenderer.on('host:config-change', () => this.zone.run(() => {
            this.configChangeBroadcast.next()
        }))

        if (isWindowsBuild(WIN_BUILD_FLUENT_BG_SUPPORTED)) {
            electron.ipcRenderer.send('window-set-disable-vibrancy-while-dragging', true)
        }
    }

    newWindow (): void {
        this.electron.ipcRenderer.send('app:new-window')
    }

    startTabDrag (rect: { x: number, y: number, width: number, height: number }, title: string, onlyTab: boolean): void {
        this.electron.ipcRenderer.send('app:tab-drag-start', rect, title, onlyTab)
    }

    moveTabDrag (outside: boolean): void {
        this.electron.ipcRenderer.send('app:tab-drag-move', outside)
    }

    endTabDrag (): void {
        this.electron.ipcRenderer.send('app:tab-drag-end')
    }

    async dropTabDrag (position: { x: number, y: number }, onlyTab: boolean): Promise<TabDragDrop|null> {
        return this.electron.ipcRenderer.invoke('app:tab-drag-drop', position, onlyTab)
    }

    async openDetachedTab (tab: DetachedTabLaunch, onPort: (port: MessagePort) => Promise<void>): Promise<boolean> {
        try {
            const port = await this.handoffPortPromise(tab.handoffId, () =>
                this.electron.ipcRenderer.invoke('app:open-detached-tab', tab), onPort)
            return !!port
        } catch (error) {
            this.electron.ipcRenderer.send('app:cancel-detached-tab', tab.handoffId)
            throw error
        }
    }

    releaseDetachedTab (handoffId: string): void {
        this.electron.ipcRenderer.send('app:detached-session-closed', handoffId)
    }

    async beginTabReturn (handoffId: string, sessionIds: string[], target: { targetId: number, point: TabDragPoint }, metadata: TabReturn['metadata']): Promise<boolean> {
        return this.electron.ipcRenderer.invoke('app:begin-tab-return', handoffId, sessionIds, target, metadata)
    }

    cancelTabReturn (handoffId: string): void {
        this.electron.ipcRenderer.send('app:cancel-tab-return', handoffId)
    }

    returnDetachedSession (handoffId: string, sessionId: string): void {
        this.electron.ipcRenderer.send('app:detached-session-returned', handoffId, sessionId)
    }

    async acceptDetachedTab (handoffId: string): Promise<MessagePort> {
        const port = await this.handoffPortPromise(handoffId, () =>
            this.electron.ipcRenderer.invoke('app:accept-detached-tab', handoffId))
        if (!port) {
            throw new Error('Detached tab handoff is not available')
        }
        return port
    }

    rejectDetachedTab (handoffId: string): void {
        this.electron.ipcRenderer.send('app:reject-detached-tab', handoffId)
    }

    private async handoffPortPromise (
        handoffId: string,
        invoke: () => Promise<boolean>,
        onPort?: (port: MessagePort) => Promise<void>,
    ): Promise<MessagePort|null> {
        let rejectHandoff: (error: Error) => void = () => undefined
        const failed = new Promise<never>((_, reject) => { rejectHandoff = reject })
        const pending: { port?: MessagePort, cancelled: boolean, attachment?: Promise<void> } = { cancelled: false }
        const cancel = (error: Error) => {
            pending.cancelled = true
            rejectHandoff(error)
        }
        const attached = new Promise<MessagePort>(resolve => {
            this.pendingHandoffs.set(handoffId, {
                source: !!onPort,
                reject: cancel,
                accept: async port => {
                    if (pending.cancelled || pending.port) {
                        port.close()
                        return
                    }
                    pending.port = port
                    const attaching = onPort?.(port)
                    if (attaching) {
                        pending.attachment = Promise.resolve(attaching)
                        await pending.attachment
                    }
                    resolve(port)
                },
            })
        })
        const timeout = setTimeout(() => cancel(new Error('Detached tab handoff timed out')), 30000)
        let delivered: MessagePort|null = null
        try {
            // 端口和失败通知都可能先于 invoke 返回，超时覆盖整个交接。
            delivered = await Promise.race([failed, invoke().then(ok => ok ? attached : null)])
            return delivered
        } finally {
            clearTimeout(timeout)
            this.pendingHandoffs.delete(handoffId)
            if (!delivered) {
                if (pending.port && pending.attachment) {
                    const port = pending.port
                    void pending.attachment.then(() => port.close(), () => port.close())
                } else {
                    pending.port?.close()
                }
            }
        }
    }

    async saveConfig (data: string): Promise<void> {
        await this.electron.ipcRenderer.invoke('app:save-config', data)
    }

    emitReady (): void {
        this.electron.ipcRenderer.send('app:ready')
    }

    relaunch (): void {
        const isPortable = !!process.env.PORTABLE_EXECUTABLE_FILE
        if (isPortable) {
            this.electron.app.relaunch({ execPath: process.env.PORTABLE_EXECUTABLE_FILE })
        } else {
            let args: string[] = []
            if (this.platform === Platform.Linux) {
                args = ['--no-sandbox']
            }
            this.electron.app.relaunch({ args })
        }
        this.electron.app.exit()
    }

    quit (): void {
        this.logger.info('Quitting')
        this.electron.app.quit()
    }
}
