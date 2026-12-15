import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

function compile (file: string) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, experimentalDecorators: true },
    })
    return compileFunction(outputText, ['exports', 'require'])
}

const loadTabDrag = compile('../../app/lib/tabDrag.ts')

function fixture () {
    const ipcMain = new EventEmitter()
    const app = new EventEmitter()
    const previews: BrowserWindow[] = []
    const cursor = { x: -760, y: 110 }
    const screen = {
        getDisplayNearestPoint: () => ({ workArea: { x: -1000, y: 0, width: 2000, height: 960 } }),
        getAllDisplays: () => [{ scaleFactor: 1 }, { scaleFactor: 2 }],
        getCursorScreenPoint: () => cursor,
    }
    const captures: unknown[] = []
    const thumbnailSizes: unknown[] = []
    const sent: unknown[] = []
    const moves: unknown[] = []
    const image = {
        isEmpty: () => false,
        resize (size) {
            thumbnailSizes.push(size)
            return { toDataURL: () => 'data:image/png;base64,AA==' }
        },
    }
    function makeWindow (id: number, x: number) {
        return {
            webContents: Object.assign(new EventEmitter(), {
                id,
                isDestroyed: () => false,
                getZoomFactor: () => 1.5,
                getTitle: () => 'Shell <1> & Tabby',
                capturePage: async rect => { captures.push(rect); return image },
                send: (...args) => sent.push(args),
            }),
            isVisible: () => true,
            isMinimized: () => false,
            isMaximized: () => false,
            unmaximize: () => moves.push('unmaximize'),
            setBounds: bounds => moves.push(bounds),
            getNormalBounds: () => ({ x, y: 0, width: 600, height: 700 }),
            getBounds: () => ({ x, y: 0, width: 600, height: 700 }),
            getContentBounds: () => ({ x, y: 20 }),
        }
    }
    const windows = [makeWindow(1, 0), makeWindow(2, -910)]
    class BrowserWindow {
        static fromWebContents (contents) { return windows.find(window => window.webContents === contents) }
        visible = false
        destroyed = false
        ignoresMouse = false
        constructor (public options) { previews.push(this) }
        setIgnoreMouseEvents (ignore) { this.ignoresMouse = ignore }
        html = ''
        async loadURL (url) { this.html = decodeURIComponent(url) }
        setPosition (...args) { moves.push(args) }
        isDestroyed () { return this.destroyed }
        isVisible () { return this.visible }
        showInactive () { this.visible = true }
        hide () { this.visible = false }
        destroy () { this.destroyed = true }
    }

    const bindings: any = {}
    loadTabDrag(bindings, () => ({ BrowserWindow, ipcMain, screen, app }))
    const controller = new bindings.TabDrag(() => windows)
    const sender = windows[0].webContents
    const emit = (event, ...args) => ipcMain.emit('app:tab-drag-' + event, { sender }, ...args)
    const start = () => emit('start', { x: 10, y: 50, width: 800, height: 400 })
    return { controller, sender, cursor, emit, start, previews, moves, captures, thumbnailSizes, sent, windows,
        detachedBounds: bindings.detachedBounds, screen, BrowserWindow, app, makeWindow }
}

test('existing window receives CSS coordinates, including negative screen origin, frame and page zoom', () => {
    const { controller, sender, cursor, windows } = fixture()
    assert.deepEqual(controller.drop(sender, cursor, true), { targetId: 2, point: { x: 100, y: 60 } })
    windows[1].isMinimized = () => true
    assert.deepEqual(controller.drop(sender, cursor, false), { position: cursor })
})

test('重叠目标优先选择最近聚焦的窗口，跳过已最小化的窗口', () => {
    const { app, controller, sender, cursor, windows, makeWindow } = fixture()
    const other = makeWindow(3, -850)
    windows.push(other)
    app.emit('browser-window-focus', {}, windows[1])
    app.emit('browser-window-focus', {}, other)
    assert.equal(controller.drop(sender, cursor, false).targetId, 3)
    app.emit('browser-window-focus', {}, windows[1])
    assert.equal(controller.drop(sender, cursor, false).targetId, 2)
    windows[1].isMinimized = () => true
    assert.equal(controller.drop(sender, cursor, false).targetId, 3)
})

test('ElectronHostAppService.dropTabDrag 转发落点和 onlyTab 并返回目标窗口的 CSS 坐标', async () => {
    const { controller, sender, cursor, moves } = fixture()
    const bindings: any = {}
    compile('../src/services/hostApp.service.ts')(bindings, () => ({
        Injectable: () => value => value, HostAppService: class {}, isWindowsBuild: () => false,
    }))
    const ipcRenderer = Object.assign(new EventEmitter(), {
        async invoke (channel, position, onlyTab) {
            assert.equal(channel, 'app:tab-drag-drop')
            return controller.drop(sender, position, onlyTab)
        },
    })
    const host = new bindings.ElectronHostAppService(null, { ipcRenderer }, null)
    assert.deepEqual(await host.dropTabDrag(cursor, false), { targetId: 2, point: { x: 100, y: 60 } })
    const desktop = { x: 800, y: 100 }
    assert.deepEqual(await host.dropTabDrag(desktop, false), { position: desktop })
    assert.equal(await host.dropTabDrag(desktop, true), null)
    assert.deepEqual(moves, [{ x: 400, y: 80, width: 600, height: 700 }])
})

test('invalid drops cancel and only-tab desktop drop repositions the original window', () => {
    const { controller, sender, moves } = fixture()
    for (const point of [{ x: NaN, y: 0 }, { x: 900, y: 980 }]) {
        assert.equal(controller.drop(sender, point, true), null)
    }
    assert.deepEqual(moves, [])
    assert.equal(controller.drop(sender, { x: 800, y: 100 }, true), null)
    assert.deepEqual(moves, [{ x: 400, y: 80, width: 600, height: 700 }])
})

test('detachment and maximized only-tab moves fit normal bounds to the target work area', () => {
    const { controller, sender, moves, windows, screen, detachedBounds } = fixture()
    const workArea = { x: -1600, y: -960, width: 1200, height: 900 }
    screen.getDisplayNearestPoint = () => ({ workArea })
    windows[0].isMaximized = () => true
    windows[0].getBounds = () => workArea
    assert.deepEqual(detachedBounds(sender, { x: -1599, y: -959 }), { x: -1600, y: -960, width: 600, height: 700 })
    const point = { x: -401, y: -61 }
    const bounds = detachedBounds(sender, point)
    assert.deepEqual(bounds, { x: -1000, y: -760, width: 600, height: 700 })
    assert.equal(controller.drop(sender, point, true), null)
    assert.deepEqual(moves, ['unmaximize', bounds])
    windows[0].getNormalBounds = () => ({ x: 0, y: 0, width: 1600, height: 1200 })
    assert.deepEqual(detachedBounds(sender, point), workArea)
})

test('a release beyond the tab bar but inside the source window can still detach', () => {
    const { controller, sender, cursor } = fixture()
    cursor.x = 100
    cursor.y = 80
    assert.deepEqual(controller.drop(sender, cursor, false), { position: cursor })
})

test('preview is non-interactive, scales the snapshot and clears hover on cancellation', async () => {
    const { start, emit, captures, previews, sent, thumbnailSizes, moves } = fixture()
    start()
    emit('move', true)
    await flush()
    assert.deepEqual(captures, [{ x: 15, y: 75, width: 1200, height: 600 }])
    assert.deepEqual(thumbnailSizes, [{ width: 480, quality: 'best' }])
    const [preview] = previews
    assert.match(preview.html, /Shell &lt;1&gt; &amp; Tabby/)
    assert.match(preview.html, /data:image\/png/)
    assert.equal(preview.options.focusable, false)
    assert.ok(preview.ignoresMouse && preview.visible)
    emit('move', true) // setPosition can itself trigger a synthetic mousemove on X11.
    assert.deepEqual(moves, [[-800, 90]])
    assert.deepEqual(sent[0], ['host:tab-drag-over', { x: 100, y: 60 }])
    emit('move', false)
    assert.equal(preview.visible, false)
    assert.deepEqual(sent.at(-1), ['host:tab-drag-over', null])
    emit('move', true)
    emit('end')
    assert.ok(preview.destroyed)
    assert.deepEqual(sent.at(-1), ['host:tab-drag-over', null])
})

test('failed captures still show a click-through title', async () => {
    const { start, emit, sender, previews } = fixture()
    sender.capturePage = async () => { throw new Error('capture failed') }
    start()
    emit('move', true)
    await flush()
    const [preview] = previews
    assert.ok(preview.visible && preview.ignoresMouse)
    assert.match(preview.html, /Shell &lt;1&gt; &amp; Tabby/)
    assert.doesNotMatch(preview.html, /<img/)
    emit('end')
    assert.ok(preview.destroyed)
})

test('a preview cancelled during loading never reappears', async () => {
    const { start, emit, previews, BrowserWindow } = fixture()
    let finish: () => void
    BrowserWindow.prototype.loadURL = () => new Promise<void>(resolve => { finish = resolve })
    start()
    emit('move', true)
    await flush()
    emit('end')
    finish!()
    await flush()
    assert.ok(previews[0].destroyed && !previews[0].visible)
})

test('late captures and crashed renderers cannot leave a preview behind', async () => {
    const { start, emit, sender, previews } = fixture()
    start()
    emit('end')
    await flush()
    assert.equal(previews.length, 0)
    start()
    await flush()
    sender.emit('render-process-gone')
    assert.ok(previews[0].destroyed)
    assert.equal(sender.listenerCount('destroyed'), 0)
})
