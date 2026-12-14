import { app, BrowserWindow, ipcMain, Point, Rectangle, screen, WebContents } from 'electron'
import type { Window } from './window'

interface Drag {
    source: WebContents
    preview?: BrowserWindow
    ready?: boolean
    outside?: boolean
    target?: WebContents
}

function contains (bounds: Rectangle, point: Point): boolean {
    return point.x >= bounds.x && point.x < bounds.x + bounds.width &&
        point.y >= bounds.y && point.y < bounds.y + bounds.height
}

export class TabDrag {
    private drag?: Drag
    private focusOrder = new WeakMap<BrowserWindow, number>()
    private sequence = 0

    constructor (private getWindows: () => Window[]) {
        app.on('browser-window-focus', (_event, window) => this.focusOrder.set(window, ++this.sequence))
        ipcMain.on('app:tab-drag-start', ({ sender }, rect: Rectangle) => {
            if (!this.getWindows().some(window => window.webContents === sender)) {
                return
            }
            this.end()
            this.drag = { source: sender }
            sender.once('destroyed', this.end)
            sender.once('render-process-gone', this.end)
            sender.once('did-start-loading', this.end)
            const drag = this.drag
            void this.capture(drag, rect).catch(() => {
                if (this.drag === drag) {
                    console.warn('Could not render tab preview')
                }
            })
        })
        ipcMain.on('app:tab-drag-move', ({ sender }, outside: boolean) => {
            if (this.drag?.source === sender) {
                this.drag.outside = outside
                this.move(this.drag)
            }
        })
        ipcMain.on('app:tab-drag-end', ({ sender }) => {
            if (this.drag?.source === sender) {
                this.end()
            }
        })
    }

    drop (source: WebContents, position: Point|undefined, onlyTab: boolean): { targetId?: number, point?: Point, position?: Point }|null {
        if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y) || source.isDestroyed()) {
            return null
        }
        const window = BrowserWindow.fromWebContents(source)
        if (!window || contains(window.getBounds(), position)) {
            return null
        }
        const { workArea } = screen.getDisplayNearestPoint(position)
        if (!contains(workArea, position)) {
            return null
        }
        const target = this.targetAt(position)
        if (target) {
            return { targetId: target.contents.id, point: target.point }
        }
        if (!onlyTab) {
            return { position }
        }
        if (window.isMaximized()) {
            window.unmaximize()
        }
        window.setPosition(Math.max(workArea.x, position.x - 40), Math.max(workArea.y, position.y - 20))
        return null
    }

    endDrag (source: WebContents): void {
        if (this.drag?.source === source) {
            this.end()
        }
    }

    private targetAt (position: Point) {
        const windows = this.getWindows()
            .filter(window => !window.webContents.isDestroyed())
            .map(window => BrowserWindow.fromWebContents(window.webContents))
            .filter((window): window is BrowserWindow => !!window && window.isVisible() && !window.isMinimized() && contains(window.getBounds(), position))
        // Electron exposes no native z-order. Prefer the most recently focused visible window.
        windows.sort((a, b) => (this.focusOrder.get(b) ?? 0) - (this.focusOrder.get(a) ?? 0))
        const target = windows.shift()
        if (!target) {
            return null
        }
        const { x, y } = target.getContentBounds()
        const zoom = target.webContents.getZoomFactor()
        return { contents: target.webContents, point: { x: (position.x - x) / zoom, y: (position.y - y) / zoom } }
    }

    private async capture (drag: Drag, rect?: Rectangle) {
        const zoom = drag.source.getZoomFactor()
        if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) {
            return
        }
        // capturePage and BrowserWindow use DIP. Keep enough pixels for the highest-DPI display.
        const image = await drag.source.capturePage({
            x: Math.round(rect.x * zoom), y: Math.round(rect.y * zoom),
            width: Math.ceil(rect.width * zoom), height: Math.ceil(rect.height * zoom),
        })
        if (this.drag !== drag || image.isEmpty()) {
            return
        }
        const scale = Math.max(...screen.getAllDisplays().map(display => display.scaleFactor))
        const size = rect.width / rect.height > 240 / 135 ? { width: Math.ceil(240 * scale) } : { height: Math.ceil(135 * scale) }
        const thumbnail = image.resize({ ...size, quality: 'best' }).toDataURL()
        const preview = drag.preview = new BrowserWindow({
            width: 240, height: 135, show: false, frame: false, focusable: false, alwaysOnTop: true,
            skipTaskbar: true, transparent: true, hasShadow: false, resizable: false,
            webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
        })
        preview.setIgnoreMouseEvents(true)
        const html = `<body style="margin:0;opacity:.75;background:transparent"><img style="width:100%;height:100%;object-fit:contain;background:#111" src="${thumbnail}">`
        await preview.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
        if (this.drag === drag) {
            drag.ready = true
            this.move(drag)
        }
    }

    private move (drag: Drag) {
        const position = screen.getCursorScreenPoint()
        const target = drag.outside ? this.targetAt(position) : null
        const contents = target?.contents === drag.source ? undefined : target?.contents
        if (drag.target !== contents) {
            this.clearTarget(drag)
            drag.target = contents
        }
        contents?.send('host:tab-drag-over', target?.point)
        if (drag.ready && drag.preview && !drag.preview.isDestroyed()) {
            if (drag.outside) {
                drag.preview.setPosition(position.x - 40, position.y - 20)
                if (!drag.preview.isVisible()) {
                    drag.preview.showInactive()
                }
            } else {
                drag.preview.hide()
            }
        }
    }

    private clearTarget (drag: Drag) {
        if (drag.target && !drag.target.isDestroyed()) {
            drag.target.send('host:tab-drag-over', null)
        }
    }

    private end = () => {
        const drag = this.drag
        if (drag) {
            this.drag = undefined
            drag.source.off('destroyed', this.end)
            drag.source.off('render-process-gone', this.end)
            drag.source.off('did-start-loading', this.end)
            this.clearTarget(drag)
            if (drag.preview && !drag.preview.isDestroyed()) {
                drag.preview.destroy()
            }
        }
    }
}
