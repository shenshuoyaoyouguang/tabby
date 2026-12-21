import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import * as path from 'node:path'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import * as rx from 'rxjs'
import ts from 'typescript'
import * as validation from '../../tabby-core/src/services/tabHandoffValidation.ts'

function compile (file: string) {
    const source = readFileSync(new URL(`../../app/lib/${file}.ts`, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
    })
    return compileFunction(outputText, ['exports', 'require'])
}

const loadApplication = compile('app')
const loadWindow = compile('window')
const point = { x: -12.5, y: 7 }
const metadata = { tabTitle: 'shell', tabCustomTitle: '', tabPinned: false, tabColor: null, tabIcon: null }
const sessions = ['a', 'b'].map(id => ({ id, terminalState: 'screen' }))
const split = {
    layout: { orientation: 'v', ratios: [0.4, 0.6], children: [0, 1] },
    order: [1, 0], focused: 1, maximized: -1,
}

function fixture () {
    const ipcMain = Object.assign(new EventEmitter(), { handle: (name, handler) => handlers.set(name, handler) })
    const handlers = new Map()
    const app = Object.assign(new EventEmitter(), {
        commandLine: { appendSwitch () {} }, getPath: () => '', getAppPath: () => '',
    })
    const bindings: any = {}
    const dependencies = {
        electron: { app, ipcMain, MessageChannelMain: class {}, nativeImage: { createFromPath () {} } },
        'electron-promise-ipc': { default: new EventEmitter() },
        '@electron/remote/main': { initialize () {} },
        'macos-release': { default: () => ({}) },
        'compare-versions': { compare: () => false },
        './windows': { isWindowsBuild: () => false },
        './pty': { PTYManager: class { init () {} } },
        './tabDrag': { TabDrag: class {} },
        './window': bindings,
        '../../tabby-core/src/services/tabHandoffValidation': validation,
        fs: { existsSync: () => true }, path, rxjs: rx,
    }
    const resolve = name => dependencies[name] ?? {}
    loadWindow(bindings, resolve)
    loadApplication(bindings, resolve)
    const application = new bindings.Application({})
    const messages: any[] = []
    const source = Object.assign(Object.create(bindings.Window.prototype), {
        handoffCount: 0, closed: new rx.Subject(), visible: new rx.Subject(), windowConfig: { set () {} },
        webContents: { id: 1, isDestroyed: () => !source.window, postMessage () {},
            send: (...args) => messages.push(args), setWindowOpenHandler () {} },
    })
    const native = Object.assign(new EventEmitter(), {
        webContents: source.webContents, hidden: false, isMaximized: () => false, focus () {},
        hide () { this.hidden = true },
        close () {
            let prevented = false
            this.emit('close', { preventDefault () { prevented = true } })
            if (!prevented) {
                this.emit('closed')
            }
        },
    })
    source.window = native
    source.setupWindowManagement()
    const incoming: any[] = []
    const destination = {
        webContents: Object.assign(new EventEmitter(), { id: 2, postMessage () {}, send: (...args) => incoming.push(args) }),
        closed$: new rx.Subject(), focus () {},
    }
    application.windows.push(source, destination)
    const sender = { sender: source.webContents }
    const receiver = { sender: destination.webContents }
    const open = (overrides = {}) => handlers.get('app:open-detached-tab')(sender, {
        handoffId: 'move', targetId: 2, point, recoveryToken: { type: 'pane' }, terminalState: '', sessions, ...overrides,
    })
    const accept = () => handlers.get('app:accept-detached-tab')(receiver, 'move')
    const begin = (ids: unknown, data: unknown, at = point) => handlers.get('app:begin-tab-return')(
        receiver, 'move', ids, { targetId: 1, point: at }, data,
    )
    const returned = id => ipcMain.emit('app:detached-session-returned', receiver, 'move', id)
    const release = () => ipcMain.emit('app:detached-session-closed', sender, 'move')
    return { application, source, destination, native, messages, incoming, open, accept, begin, returned, release }
}

test('目标关闭后等待所有窗格确认，源窗口收到恢复通知后立即释放也只处理一次', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { application, source, destination, messages, open, accept, returned, release } = fixture()
    assert.ok(await open())
    assert.ok(await accept())
    source.webContents.send = (...args) => {
        messages.push(args)
        release()
    }
    source.acquireHandoff() // 另一个活跃的 handoff 不应被重复释放。
    destination.closed$.next()
    returned('a')
    returned('a')
    returned('unknown')
    assert.deepEqual(messages, [])
    assert.equal(source.handoffCount, 2)
    returned('b')
    t.mock.timers.tick(30000)
    assert.deepEqual(messages, [['host:detached-session-window-closed', 'move']])
    assert.equal(application.tabHandoffs.size, 0)
    assert.equal(source.handoffCount, 1)
})

test('显式返回在最后一个窗格确认后保留布局和落点，关闭通知不会抢先恢复', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { destination, messages, open, accept, begin, returned } = fixture()
    assert.ok(await open())
    assert.ok(await accept())
    const data = { ...metadata, split }
    assert.ok(begin(['b', 'a'], data))
    returned('b')
    destination.closed$.next()
    assert.deepEqual(messages, [])
    returned('a')
    t.mock.timers.tick(30000)
    assert.deepEqual(messages, [['host:tab-returned', { handoffId: 'move', point, metadata: data }]])
})

test('源窗口关闭时保留活跃会话，目标关闭后无响应也会有界释放', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { application, source, native, destination, messages, open, accept } = fixture()
    assert.ok(await open())
    assert.ok(await accept())
    source.close()
    t.mock.timers.tick(60000)
    assert.ok(native.hidden)
    assert.equal(source.window, native)
    assert.equal(source.handoffCount, 1)
    destination.closed$.next()
    assert.deepEqual(messages, [])
    assert.equal(source.window, native)
    t.mock.timers.tick(30000)
    assert.equal(source.window, undefined)
    assert.equal(application.tabHandoffs.size, 0)
    assert.deepEqual(messages, [['host:detached-session-window-closed', 'move']])
})

test('目标渲染进程退出但窗口仍在时，恢复源会话并清理关闭监听', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { source, destination, open, accept, messages } = fixture()
    assert.ok(await open())
    assert.ok(await accept())
    destination.webContents.emit('render-process-gone')
    t.mock.timers.tick(30000)
    assert.equal(source.handoffCount, 0)
    assert.equal(destination.closed$.observed, false)
    destination.closed$.next()
    assert.deepEqual(messages, [['host:detached-session-window-closed', 'move']])
})

test('目标聚焦抛错时不遗留源窗口引用，失败只通知一次', async () => {
    const { source, destination, open, accept, messages } = fixture()
    assert.ok(await open())
    destination.focus = () => { throw new Error('目标已退出') }
    await assert.rejects(accept(), /目标已退出/)
    assert.equal(source.handoffCount, 0)
    assert.equal(destination.webContents.listenerCount('render-process-gone'), 0)
    destination.closed$.next()
    assert.deepEqual(messages, [['host:detached-session-failed', 'move']])
})

test('目标关闭中途被取消，已全部归还的会话不会让源窗口永久隐藏', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { application, source, native, open, accept, returned, messages } = fixture()
    assert.ok(await open())
    assert.ok(await accept())
    source.close()
    returned('a')
    t.mock.timers.tick(60000)
    assert.equal(source.window, native)
    returned('b')
    t.mock.timers.tick(30000)
    assert.equal(source.window, undefined)
    assert.equal(application.tabHandoffs.size, 0)
    assert.deepEqual(messages, [['host:detached-session-window-closed', 'move']])
})

test('新窗口先接受再就绪也只获取一次源窗口引用', async () => {
    const { application, source, destination, open, accept, release } = fixture()
    let ready
    application.newWindow = () => new Promise(resolve => { ready = resolve })
    const opening = open({ targetId: undefined })
    assert.ok(await accept())
    assert.equal(source.handoffCount, 1)
    ready(destination)
    assert.ok(await opening)
    release()
    assert.equal(source.handoffCount, 0)
})

test('所有窗格先归还、目标随后关闭时只恢复一次', async () => {
    const { source, destination, messages, open, accept, returned } = fixture()
    assert.ok(await open())
    assert.ok(await accept())
    returned('b')
    returned('a')
    assert.deepEqual(messages, [])
    destination.closed$.next()
    assert.deepEqual(messages, [['host:detached-session-window-closed', 'move']])
    assert.equal(source.handoffCount, 0)
})

test('未接受的目标关闭时立即失败，源窗口销毁时清除未完成的传递', async () => {
    const { application, destination, messages, open, source } = fixture()
    assert.ok(await open())
    destination.closed$.next()
    assert.deepEqual(messages, [['host:detached-session-failed', 'move']])
    assert.ok(await open())
    source.close()
    assert.equal(application.tabHandoffs.size, 0)
    assert.equal(destination.closed$.observed, false)
})

test('单会话和 viewOnly 可以省略 sessions', async () => {
    for (const viewOnly of [false, true]) {
        const { application, open, accept, release, returned, destination, messages } = fixture()
        assert.ok(await open({ sessions: undefined, viewOnly }))
        assert.ok(await accept())
        if (viewOnly) {
            release()
        } else {
            returned('move')
            destination.closed$.next()
            assert.deepEqual(messages, [['host:detached-session-window-closed', 'move']])
        }
        assert.equal(application.tabHandoffs.size, 0)
    }
})

test('非法 sessions 不创建 handoff、不占用 ID、不向目标投递', async () => {
    const { application, open, incoming } = fixture()
    const invalid = [null, 'a', [], [null], Array(1), [{}], [{ id: 'a' }], [sessions[0], sessions[0]],
        ...['', '  ', 1, 'x'.repeat(257)].map(id => [{ id, terminalState: '' }]),
        Array.from({ length: 1025 }, (_, i) => ({ id: String(i), terminalState: '' })),
    ]
    for (const sessions of invalid) {
        assert.equal(await open({ sessions }), false)
        assert.equal(application.tabHandoffs.size, 0)
        assert.equal(application.pendingTabHandoffs.size, 0)
        assert.deepEqual(incoming, [])
    }
    assert.ok(await open())
    assert.equal(validation.isWithinHandoffPayloadLimit('x'.repeat(validation.maxHandoffPayloadBytes - 2)), true)
    assert.equal(validation.isWithinHandoffPayloadLimit('x'.repeat(validation.maxHandoffPayloadBytes - 1)), false)
    assert.equal(validation.isWithinHandoffPayloadLimit('界'.repeat(validation.maxHandoffPayloadBytes / 3)), false)
    assert.equal(validation.isWithinHandoffPayloadLimit('\x1b'.repeat(validation.maxHandoffPayloadBytes / 2)), true)
    assert.equal(validation.isWithinHandoffPayloadLimit('\x1b'.repeat(validation.maxHandoffPayloadBytes)), false)
    const cyclic: any = {}
    cyclic.self = cyclic
    assert.equal(validation.isWithinHandoffPayloadLimit(cyclic), false)

    const singlePane = fixture()
    assert.equal(await singlePane.open({
        terminalState: '',
        sessions: [{ id: 'single', terminalState: 'x'.repeat(9 * 1024 * 1024) }],
    }), true)
    singlePane.release()

    const oversized = fixture()
    let destinationOpens = 0
    oversized.application.newWindow = async () => {
        destinationOpens++
        throw new Error('must not open')
    }
    assert.equal(await oversized.open({
        targetId: undefined,
        recoveryToken: { type: 'pane', state: 'x'.repeat(validation.maxHandoffPayloadBytes) },
    }), false)
    assert.equal(destinationOpens, 0)
    assert.equal(oversized.application.tabHandoffs.size, 0)
    assert.deepEqual(oversized.incoming, [])
})

test('返回前检查会话集合、坐标、标签字段和完整布局，拒绝后仍可重试', async () => {
    const { application, open, accept, begin } = fixture()
    assert.ok(await open())
    assert.ok(await accept())
    const ids = ['a', 'b']
    const data = { ...metadata, split }
    for (const sessions of [null, 'a', ['a'], ['b', 'a', 'b'], ['a', 'c'], ['b', 'b']]) {
        assert.equal(begin(sessions, data), false)
    }
    for (const at of [{ x: Infinity, y: 0 }, { x: 1, y: NaN }]) {
        assert.equal(begin(ids, data, at), false)
    }
    for (const invalid of [null, true, [], {}, { ...data, tabTitle: null }, { ...data, tabCustomTitle: [] },
        { ...data, tabPinned: 'false' }, { ...data, tabIcon: 1 }, { ...data, tabColor: {} },
        { ...data, split: null }, { ...data, split: { ...split, order: [0, 0] } },
        { ...data, split: { ...split, layout: { ...split.layout, ratios: '12' } } },
        { ...data, split: { ...split, layout: { orientation: 'h', ratios: [0.2, 0.3, 0.5], children: [0, 1, 0] } } },
        { ...data, tabCustomTitle: 'x'.repeat(validation.maxHandoffPayloadBytes) },
    ]) {
        assert.equal(begin(ids, invalid), false)
        assert.equal(application.tabHandoffs.get('move').returning, undefined)
    }
    assert.ok(begin(ids, data))
})
