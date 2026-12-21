import { app, ipcMain, Menu, Tray, shell, screen, globalShortcut, MenuItemConstructorOptions, WebContents, MessageChannelMain, Point } from 'electron'
import promiseIpc from 'electron-promise-ipc'
import * as remote from '@electron/remote/main'
import { spawnSync } from 'child_process'
import { execFile } from 'mz/child_process'
import * as path from 'path'
import * as fs from 'fs'
import { Subject, Subscription, throttleTime } from 'rxjs'
import { isValidHandoffSplit, isWithinHandoffPayloadLimit, maxHandoffSessions } from '../../tabby-core/src/services/tabHandoffValidation'

import { saveConfig } from './config'
import { Window, WindowOptions } from './window'
import { pluginManager } from './pluginManager'
import { PTYManager } from './pty'
import { logMainError } from './errors'
import { TabDrag, detachedBounds } from './tabDrag'

interface TabHandoff {
    source: Window
    destination: Window|null
    sourceContents: WebContents
    accepted: boolean
    ownedDestination: boolean
    expectedSessions: Set<string>
    returnedSessions: Set<string>
    returning?: { point: Point, metadata: object }
    destinationClosed: boolean
    closeTimeout?: ReturnType<typeof setTimeout>
    closedSubscription: Subscription
}

function getHandoffSessions (sessions: any, handoffId: string): Set<string>|null {
    if (sessions === undefined) {
        return new Set([handoffId])
    }
    if (!Array.isArray(sessions) || !sessions.length || sessions.length > maxHandoffSessions) {
        return null
    }
    const ids = new Set<string>()
    for (const session of sessions) {
        if (!session || Array.isArray(session) || typeof session.id !== 'string' || session.id.length > 256 ||
            !session.id.trim() || ids.has(session.id) || typeof session.terminalState !== 'string') {
            return null
        }
        ids.add(session.id)
    }
    return ids
}

function isValidTabReturnMetadata (metadata: any, sessionCount: number): boolean {
    return !!metadata && !Array.isArray(metadata) && typeof metadata.tabTitle === 'string' &&
        typeof metadata.tabCustomTitle === 'string' && typeof metadata.tabPinned === 'boolean' &&
        (metadata.tabColor === null || typeof metadata.tabColor === 'string') &&
        (metadata.tabIcon === null || typeof metadata.tabIcon === 'string') &&
        (metadata.split === undefined || isValidHandoffSplit(metadata.split, sessionCount))
}

export class Application {
    private tray?: Tray
    private ptyManager = new PTYManager()
    private windows: Window[] = []
    private tabDrag: TabDrag
    private tabHandoffs = new Map<string, TabHandoff>()
    private pendingTabHandoffs = new Set<string>()
    private cachedPlasmaVersion?: [number, number] | null
    private globalHotkey$ = new Subject<void>()
    private quitRequested = false
    userPluginsPath: string

    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types
    constructor (private configStore: any) {
        remote.initialize()
        this.ptyManager.init(this)
        this.tabDrag = new TabDrag(() => this.windows)

        ipcMain.handle('app:tab-drag-drop', (event, position, onlyTab) => {
            try {
                return this.tabDrag.drop(event.sender, position, onlyTab)
            } finally {
                this.tabDrag.endDrag(event.sender)
            }
        })

        app.on('child-process-gone', (_event, details) => {
            if (details.type === 'GPU' && details.reason !== 'clean-exit') {
                logMainError('GPU process exited', JSON.stringify(details))
            }
        })

        ipcMain.handle('app:open-detached-tab', async (event, data) => this.openDetachedTab(event.sender, data))
        ipcMain.handle('app:accept-detached-tab', async (event, handoffId: string) => this.acceptDetachedTab(event.sender, handoffId))
        ipcMain.on('app:reject-detached-tab', (event, handoffId: string) => this.rejectDetachedTab(event.sender, handoffId))
        ipcMain.on('app:detached-session-closed', (event, handoffId: string) => this.releaseTabHandoff(event.sender, handoffId))
        ipcMain.handle('app:begin-tab-return', (event, id, sessions: string[], target, metadata) => {
            const handoff = this.tabHandoffs.get(id)
            if (!handoff?.accepted || !!handoff.returning || handoff.destinationClosed || handoff.destination?.webContents !== event.sender ||
                handoff.sourceContents.isDestroyed() || handoff.sourceContents.id !== target?.targetId ||
                !Number.isFinite(target.point?.x) || !Number.isFinite(target.point?.y) ||
                !Array.isArray(sessions) || sessions.length !== handoff.expectedSessions.size ||
                new Set(sessions).size !== sessions.length || ![...sessions].every(session => handoff.expectedSessions.has(session)) ||
                !isValidTabReturnMetadata(metadata, sessions.length) || !isWithinHandoffPayloadLimit(metadata)) {
                return false
            }
            handoff.returning = { point: target.point, metadata }
            return true
        })
        ipcMain.on('app:cancel-tab-return', (event, id: string) => {
            const handoff = this.tabHandoffs.get(id)
            if (handoff?.destination?.webContents === event.sender && handoff.returning) {
                handoff.returning = undefined
            }
        })
        ipcMain.on('app:detached-session-returned', (event, handoffId: string, sessionId: string) => this.returnDetachedSession(event.sender, handoffId, sessionId))
        ipcMain.on('app:cancel-detached-tab', (event, handoffId: string) => this.cancelTabHandoff(event.sender, handoffId))
        ipcMain.handle('app:save-config', async (event, config) => {
            await saveConfig(config)
            this.broadcastExcept('host:config-change', event.sender, config)
        })

        ipcMain.on('app:register-global-hotkey', (_event, specs) => {
            globalShortcut.unregisterAll()
            if (!this.shouldRegisterGlobalHotkeys()) {
                return
            }
            for (const spec of specs) {
                // One invalid accelerator must not prevent the remaining hotkeys from registering
                try {
                    globalShortcut.register(spec, () => this.globalHotkey$.next())
                } catch (error) {
                    console.error(`Could not register the global hotkey ${spec}:`, error)
                }
            }
        })

        this.globalHotkey$.pipe(throttleTime(100)).subscribe(() => {
            this.onGlobalHotkey()
        })

        ;(promiseIpc as any).on('plugin-manager:install', (name, version) => {
            return pluginManager.install(this.userPluginsPath, name, version)
        })

        ;(promiseIpc as any).on('plugin-manager:uninstall', (name) => {
            return pluginManager.uninstall(this.userPluginsPath, name)
        })

        ;(promiseIpc as any).on('get-default-mac-shell', async () => {
            try {
                return (await execFile('/usr/bin/dscl', ['.', '-read', `/Users/${process.env.LOGNAME}`, 'UserShell']))[0].toString().split(' ')[1].trim()
            } catch {
                return '/bin/bash'
            }
        })

        if (process.platform === 'linux') {
            app.commandLine.appendSwitch('no-sandbox')
            if ((this.configStore.appearance?.opacity || 1) !== 1) {
                app.commandLine.appendSwitch('enable-transparent-visuals')
                app.disableHardwareAcceleration()
            }
        }
        if (this.configStore.hacks?.disableGPU) {
            app.commandLine.appendSwitch('disable-gpu')
            app.disableHardwareAcceleration()
        }

        this.userPluginsPath = path.join(
            app.getPath('userData'),
            'plugins',
        )

        if (!fs.existsSync(this.userPluginsPath)) {
            fs.mkdirSync(this.userPluginsPath)
        }

        app.commandLine.appendSwitch('disable-http-cache')
        app.commandLine.appendSwitch('max-active-webgl-contexts', '9000')
        app.commandLine.appendSwitch('lang', 'EN')

        // Leave adapter selection to the OS unless the user supplies a flag
        for (const flag of this.configStore.electronFlags || []) {
            app.commandLine.appendSwitch(flag[0], flag[1])
        }

        app.on('before-quit', () => {
            this.quitRequested = true
        })

        app.on('window-all-closed', () => {
            if (this.quitRequested || process.platform !== 'darwin') {
                app.quit()
            }
        })
    }

    init (): void {
        screen.on('display-metrics-changed', () => this.broadcast('host:display-metrics-changed'))
        screen.on('display-added', () => this.broadcast('host:displays-changed'))
        screen.on('display-removed', () => this.broadcast('host:displays-changed'))
    }

    private async openDetachedTab (sourceContents: WebContents, data: any): Promise<boolean> {
        if (
            !data || typeof data.handoffId !== 'string' || data.handoffId.length > 128 || !data.handoffId.trim() ||
            data.position && (!Number.isFinite(data.position.x) || !Number.isFinite(data.position.y)) ||
            !data.recoveryToken || typeof data.recoveryToken.type !== 'string' ||
            typeof data.terminalState !== 'string' ||
            !isWithinHandoffPayloadLimit([data.recoveryToken, data.terminalState, data.sessions]) ||
            this.tabHandoffs.has(data.handoffId) || this.pendingTabHandoffs.has(data.handoffId)
        ) {
            return false
        }
        const expectedSessions = getHandoffSessions(data.sessions, data.handoffId)
        if (!expectedSessions) {
            return false
        }
        const source = this.windows.find(window => window.webContents === sourceContents)
        if (!source) {
            return false
        }
        const requestedTarget = data.targetId === undefined ? null : this.windows.find(window => window.webContents.id === data.targetId)
        if (data.targetId !== undefined && (!requestedTarget || requestedTarget === source || !data.point ||
            !Number.isFinite(data.point.x) || !Number.isFinite(data.point.y))) {
            return false
        }
        this.pendingTabHandoffs.add(data.handoffId)
        const handoff: TabHandoff = {
            source, destination: requestedTarget ?? null, sourceContents, accepted: false, ownedDestination: !requestedTarget,
            expectedSessions, returnedSessions: new Set(), destinationClosed: false,
            closedSubscription: source.closed$.subscribe(() => this.cancelTabHandoff(sourceContents, data.handoffId)),
        }
        this.tabHandoffs.set(data.handoffId, handoff)
        try {
            const ready = requestedTarget ? Promise.resolve(requestedTarget) : this.newWindow({
                detachedTab: data,
                initialBounds: data.position && detachedBounds(sourceContents, data.position),
            })
            const destination = requestedTarget ?? this.windows[this.windows.length - 1]!
            handoff.destination = destination
            const onDestinationClosed = () => {
                handoff.destinationClosed = true
                this.finishTabReturn(data.handoffId, handoff)
            }
            handoff.closedSubscription.add(destination.closed$.subscribe(onDestinationClosed))
            destination.webContents.once('render-process-gone', onDestinationClosed)
            handoff.closedSubscription.add(() => destination.webContents.off('render-process-gone', onDestinationClosed))
            await ready
            if (this.tabHandoffs.get(data.handoffId) !== handoff) {
                return false
            }
            if (requestedTarget) {
                destination.webContents.send('host:incoming-detached-tab', data)
            }
            return true
        } catch (error) {
            this.releaseTabHandoff(sourceContents, data.handoffId)
            console.error('Could not create detached tab window:', error)
            return false
        } finally {
            this.pendingTabHandoffs.delete(data.handoffId)
        }
    }

    private acceptDetachedTab (destinationContents: WebContents, handoffId: string): boolean {
        const handoff = this.tabHandoffs.get(handoffId)
        if (!handoff || handoff.accepted || handoff.destination?.webContents !== destinationContents) {
            return false
        }
        try {
            handoff.destination.focus()
            const { port1, port2 } = new MessageChannelMain()
            handoff.source.acquireHandoff()
            handoff.accepted = true
            handoff.sourceContents.postMessage('host:tab-handoff-source', { handoffId }, [port1])
            destinationContents.postMessage('host:detached-session-port', { handoffId }, [port2])
            return true
        } catch (error) {
            this.rejectDetachedTab(destinationContents, handoffId)
            throw error
        }
    }

    private rejectDetachedTab (destinationContents: WebContents, handoffId: string): void {
        const handoff = this.tabHandoffs.get(handoffId)
        if (!handoff || handoff.destination?.webContents !== destinationContents) {
            return
        }
        try {
            if (!handoff.sourceContents.isDestroyed()) {
                handoff.sourceContents.send('host:detached-session-failed', handoffId)
            }
        } finally {
            this.cancelTabHandoff(handoff.sourceContents, handoffId)
        }
    }

    private cancelTabHandoff (sourceContents: WebContents, handoffId: string): void {
        const handoff = this.tabHandoffs.get(handoffId)
        if (!handoff || handoff.sourceContents !== sourceContents) {
            return
        }
        this.releaseTabHandoff(sourceContents, handoffId)
        if (handoff.ownedDestination) {
            handoff.destination?.close()
        }
    }

    private returnDetachedSession (destinationContents: WebContents, handoffId: string, sessionId: string): void {
        const handoff = this.tabHandoffs.get(handoffId)
        if (!handoff?.accepted || handoff.destination?.webContents !== destinationContents || !handoff.expectedSessions.has(sessionId)) {
            return
        }
        handoff.returnedSessions.add(sessionId)
        this.finishTabReturn(handoffId, handoff)
    }

    private finishTabReturn (handoffId: string, handoff: TabHandoff, timedOut = false): void {
        const complete = handoff.returnedSessions.size === handoff.expectedSessions.size
        if (!handoff.destinationClosed && !complete) {
            return
        }
        const source = handoff.sourceContents
        // 普通恢复通知会消耗源窗口的记录。关闭与全部确认可以乱序，只在其中一方已到达后计时。
        const ready = complete && (handoff.destinationClosed || !!handoff.returning)
        if (handoff.accepted && !ready && !timedOut && !source.isDestroyed()) {
            handoff.closeTimeout ??= setTimeout(() => this.finishTabReturn(handoffId, handoff, true), 2000)
            return
        }
        try {
            if (source.isDestroyed()) {
                return
            }
            if (complete && handoff.returning) {
                source.send('host:tab-returned', { handoffId, ...handoff.returning })
                handoff.source.focus()
            } else {
                source.send(handoff.accepted ? 'host:detached-session-window-closed' : 'host:detached-session-failed', handoffId)
            }
        } finally {
            this.releaseTabHandoff(source, handoffId)
        }
    }

    private releaseTabHandoff (sourceContents: WebContents, handoffId: string): void {
        const handoff = this.tabHandoffs.get(handoffId)
        if (!handoff || handoff.sourceContents !== sourceContents) {
            return
        }
        this.tabHandoffs.delete(handoffId)
        handoff.closedSubscription.unsubscribe()
        clearTimeout(handoff.closeTimeout)
        if (handoff.accepted) {
            handoff.source.releaseHandoff()
        }
    }

    async newWindow (options?: WindowOptions): Promise<Window> {
        const window = new Window(this, this.configStore, options)
        this.windows.push(window)
        if (this.windows.length === 1) {
            window.makeMain()
        }
        window.visible$.subscribe(visible => {
            if (visible) {
                this.disableTray()
            } else {
                this.enableTray()
            }
        })
        window.closed$.subscribe(() => {
            this.windows = this.windows.filter(x => x !== window)
            if (!this.windows.some(x => x.isMainWindow)) {
                this.windows[0]?.makeMain()
                this.windows[0]?.present()
            }
        })
        if (process.platform === 'darwin') {
            this.setupMenu()
        }
        if (options?.detachedTab) {
            try {
                await new Promise<void>((resolve, reject) => {
                    const timeout = setTimeout(() => reject(new Error('Detached tab window startup timed out')), 30000)
                    window.ready.then(() => {
                        clearTimeout(timeout)
                        resolve()
                    }, error => {
                        clearTimeout(timeout)
                        reject(error)
                    })
                })
            } catch (error) {
                window.close()
                throw error
            }
        } else {
            await window.ready
        }
        return window
    }

    onGlobalHotkey (): void {
        let isPresent = this.windows.some(x => x.isFocused() && x.isVisible())
        const isDockedOnTop = this.windows.some(x => x.isDockedOnTop())
        if (isDockedOnTop) {
            // if docked and on top, hide even if not focused right now
            isPresent = this.windows.some(x => x.isVisible())
        }

        if (isPresent) {
            for (const window of this.windows) {
                window.hide()
            }
        } else {
            for (const window of this.windows) {
                window.present()
            }
        }
    }

    presentAllWindows (): void {
        for (const window of this.windows) {
            window.present()
        }
    }

    broadcast (event: string, ...args: any[]): void {
        for (const window of this.windows) {
            window.send(event, ...args)
        }
    }

    broadcastExcept (event: string, except: WebContents, ...args: any[]): void {
        for (const window of this.windows) {
            if (window.webContents.id !== except.id) {
                window.send(event, ...args)
            }
        }
    }

    async send (event: string, ...args: any[]): Promise<void> {
        if (!this.hasWindows()) {
            await this.newWindow()
        }
        this.windows.filter(w => !w.isDestroyed())[0].send(event, ...args)
    }

    enableTray (): void {
        if (!!this.tray || process.platform === 'linux' || (this.configStore.hideTray ?? false) === true) {
            return
        }

        if (process.platform === 'darwin') {
            this.tray = new Tray(`${app.getAppPath()}/assets/tray-darwinTemplate.png`)
            this.tray.setPressedImage(`${app.getAppPath()}/assets/tray-darwinHighlightTemplate.png`)
        } else {
            this.tray = new Tray(`${app.getAppPath()}/assets/tray.png`)
        }

        this.tray.on('click', () => setTimeout(() => this.focus()))

        const contextMenu = Menu.buildFromTemplate([{
            label: 'Show',
            click: () => this.focus(),
        }])

        if (process.platform !== 'darwin') {
            this.tray.setContextMenu(contextMenu)
        }

        this.tray.setToolTip(`Tabby ${app.getVersion()}`)
    }

    disableTray (): void {
        if (process.platform === 'linux') {
            return
        }
        this.tray?.destroy()
        this.tray = undefined
    }

    hasWindows (): boolean {
        return !!this.windows.length
    }

    private shouldRegisterGlobalHotkeys (): boolean {
        const hotkeyMode = this.configStore.hacks?.globalHotkey
        if (hotkeyMode != null) {
            return !hotkeyMode
        }

        if (process.platform !== 'linux' || !this.isWaylandSession() || !this.isPlasmaSession()) {
            return true
        }

        const plasmaVersion = this.getPlasmaVersion()
        return plasmaVersion ? this.compareVersions(plasmaVersion, [6, 6]) >= 0 : false
    }

    private isWaylandSession (): boolean {
        return (process.env.XDG_SESSION_TYPE ?? '').toLowerCase() === 'wayland' || !!process.env.WAYLAND_DISPLAY
    }

    private isPlasmaSession (): boolean {
        const sessionInfo = [
            process.env.XDG_CURRENT_DESKTOP,
            process.env.DESKTOP_SESSION,
            process.env.GDMSESSION,
        ].join(':').toLowerCase()

        return process.env.KDE_FULL_SESSION === 'true' || sessionInfo.includes('kde') || sessionInfo.includes('plasma')
    }

    private getPlasmaVersion (): [number, number] | null {
        if (this.cachedPlasmaVersion !== undefined) {
            return this.cachedPlasmaVersion
        }
        try {
            const result = spawnSync('plasmashell', ['--version'], { encoding: 'utf8' })
            const output = result.stdout + result.stderr
            const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output)
            this.cachedPlasmaVersion = match ? [
                parseInt(match[1], 10),
                parseInt(match[2], 10),
            ] : null
        } catch {
            this.cachedPlasmaVersion = null
        }
        return this.cachedPlasmaVersion ?? null
    }

    private compareVersions (a: [number, number], b: [number, number]): number {
        for (let i = 0; i < 2; i++) {
            if (a[i] !== b[i]) {
                return a[i] - b[i]
            }
        }
        return 0
    }

    focus (): void {
        for (const window of this.windows) {
            window.present()
        }
    }

    async handleSecondInstance (argv: string[], cwd: string): Promise<void> {
        if (!this.windows.length) {
            await this.newWindow()
        }
        this.presentAllWindows()
        this.windows[this.windows.length - 1].passCliArguments(argv, cwd, true)
    }

    private setupMenu () {
        const template: MenuItemConstructorOptions[] = [
            {
                label: 'Application',
                submenu: [
                    { role: 'about', label: 'About Tabby' },
                    { type: 'separator' },
                    {
                        label: 'Preferences',
                        accelerator: 'Cmd+,',
                        click: async () => {
                            if (!this.hasWindows()) {
                                await this.newWindow()
                            }
                            this.windows[0].send('host:preferences-menu')
                        },
                    },
                    { type: 'separator' },
                    { role: 'services', submenu: [] },
                    { type: 'separator' },
                    { role: 'hide' },
                    { role: 'hideOthers' },
                    { role: 'unhide' },
                    { type: 'separator' },
                    {
                        label: 'Quit',
                        accelerator: 'Cmd+Q',
                        click: () => {
                            this.quitRequested = true
                            app.quit()
                        },
                    },
                ],
            },
            {
                label: 'Edit',
                submenu: [
                    { role: 'undo' },
                    { role: 'redo' },
                    { type: 'separator' },
                    { role: 'cut' },
                    { role: 'copy' },
                    { role: 'paste' },
                    { role: 'pasteAndMatchStyle' },
                    { role: 'delete' },
                    { role: 'selectAll' },
                ],
            },
            {
                label: 'View',
                submenu: [
                    { role: 'toggleDevTools' },
                    { type: 'separator' },
                    { role: 'togglefullscreen' },
                ],
            },
            {
                role: 'window',
                submenu: [
                    { role: 'minimize' },
                    { role: 'zoom' },
                    { type: 'separator' },
                    { role: 'front' },
                ],
            },
            {
                role: 'help',
                submenu: [
                    {
                        label: 'Website',
                        click () {
                            shell.openExternal('https://eugeny.github.io/tabby')
                        },
                    },
                ],
            },
        ]

        if (process.env.TABBY_DEV) {
            template[2].submenu!['unshift']({ role: 'reload' })
        }

        Menu.setApplicationMenu(Menu.buildFromTemplate(template))
    }
}
