import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { MessageChannel } from 'node:worker_threads'
import * as rx from 'rxjs'
import ts from 'typescript'

// Load the real tab classes together without bootstrapping Angular or the renderer.
const storage = {}
const renderer = Object.assign(new EventTarget(), { localStorage: storage })
const document = {}
const bindings = { CommandProvider: class {}, CommandLocation: {}, Platform: {}, TAB_COLORS: [] }
const decorators = new Proxy({}, { get: (_, key) => key === 'EventEmitter' ? rx.Subject : () => () => {} })
function load (file, dependencies = {}) {
    const source = readFileSync(new URL(`../src/${file}.ts`, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, experimentalDecorators: true },
    })
    const resolve = name => dependencies[name] ?? (name === 'rxjs' ? rx : name.startsWith('@angular/') ? decorators : bindings)
    const exports = {}
    new Function('exports', 'require', 'window', 'setInterval', 'MouseEvent', 'document', outputText)(exports, resolve, renderer, () => {}, Event, document)
    Object.assign(bindings, exports)
    return exports
}
load('api/tabRecovery')
load('components/base.component')
load('api/hostApp')
const { BaseTabComponent } = load('components/baseTab.component')
load('services/tabHandoffValidation')
const { SplitTabComponent, SplitTabRecoveryProvider } = load('components/splitTab.component')
load('components/selfPositioning.component')
const { SplitTabDropZoneComponent } = load('components/splitTabDropZone.component')
const { ConfigProxy } = load('services/config.service', {
    'clone-deep': { default: structuredClone },
    'deep-equal': { default: isDeepStrictEqual },
})
const { TabRecoveryService } = load('services/tabRecovery.service')
const { TabHandoff } = load('services/tabHandoff')
bindings.TabHandoff = TabHandoff
const { AppService } = load('services/app.service')
const { TabHeaderComponent } = load('components/tabHeader.component')
const { tabDropIndex } = load('components/tabDropIndex')
const { AppRootComponent } = load('components/appRoot.component')
const { CoreCommandProvider } = load('commands')
const { WelcomeTabComponent, WelcomeTabRecoveryProvider } = load('components/welcomeTab.component', {
    '../services/locale.service': { LocaleService: { allLanguages: [] } },
})

async function fixture (main = false, detachedTab = undefined) {
    const config = { store: { appearance: {}, terminal: {}, recoverTabs: true }, ready$: rx.of(), enabledServices: x => x }
    const bootstrap = { isMainWindow: main, detachedTab }
    const host = { windowFocused$: rx.NEVER, becameMainWindow$: new rx.Subject(), windowCloseCancelled$: new rx.Subject(), setTitle () {}, closed: 0, close () { this.closed++ } }
    const injector = { get: type => type === AppService ? app : config }
    class Pane extends BaseTabComponent {
        constructor (title) {
            super(injector)
            this.title = title
            this.element = Object.assign(new EventTarget(), { classList: { toggle () {} }, style: {} })
        }
        insertIntoContainer () { return { rootNodes: [this.element] } }
        async getRecoveryToken () { return { type: 'pane' } }
    }
    const recovery = new TabRecoveryService([
        new SplitTabRecoveryProvider(),
        new WelcomeTabRecoveryProvider(),
        { applicableTo: token => token.type === 'pane', recover: () => ({ type: Pane }) },
    ], config, { create: () => console })
    function create ({ type, inputs }) {
        if (type === WelcomeTabComponent) {
            return Object.assign(new WelcomeTabComponent(config, {}, { instant: x => x }, injector), inputs)
        }
        return Object.assign(type === SplitTabComponent
            ? new SplitTabComponent({ hotkey$: rx.NEVER }, { create }, recovery, app, injector)
            : new Pane(), inputs)
    }
    const hostApp = {
        detachedSessionWindowClosed$: new rx.Subject(),
        tabReturned$: new rx.Subject(),
        incomingDetachedTab$: new rx.Subject(),
        releaseDetachedTab () {},
        rejectedHandoffs: [],
        rejectDetachedTab (id) { this.rejectedHandoffs.push(id) },
        async acceptDetachedTab (id) { return { id } },
    }
    const app = new AppService(config, hostApp, host, recovery, { create }, null, null, bootstrap)
    const commands = new CoreCommandProvider({}, { getRecentProfiles: () => [] }, { instant: x => x }, app)
    async function run (tab, id) {
        const command = (await commands.provide({ tab })).find(x => x.id === `core:${id}`)
        await command.run()
    }
    function add (name, pinned = false, index = null) {
        const tab = new Pane(name)
        tab.pinned = pinned
        app.addTabRaw(tab, index)
        return tab
    }
    async function split (...names) {
        const owner = app.wrapAndAddTab(new Pane(names[0]))
        await owner.ngAfterViewInit()
        for (const name of names.slice(1)) {
            await owner.addTab(new Pane(name), null, 'r')
        }
        await flush()
        return owner
    }
    await flush()
    return { app, host, hostApp, bootstrap, recovery, config, add, split, run }
}

test('pane commands respect refusal, pinned parents and undo, including the last pane', async () => {
    const { app, split, run } = await fixture()
    const owner = await split('a', 'b')
    const [a, b] = owner.getAllTabs()
    for (const id of ['close', 'close-pane']) {
        a.canClose = async () => false
        await run(a, id)
        assert.deepEqual(owner.getAllTabs(), [a, b])
        assert.equal(await app.reopenLastTab(), null)
    }
    a.canClose = async () => true
    app.pinTab(owner)
    await app.closeTab(a)
    assert.equal(owner.getAllTabs().length, 2)
    app.unpinTab(owner)
    await run(a, 'close-pane')
    assert.deepEqual(owner.getAllTabs(), [b])
    const restored = await app.reopenLastTab()
    assert.ok(restored instanceof SplitTabComponent)
    assert.equal(restored.getAllTabs()[0].title, 'a')
    owner.setCustomTitle('saved wrapper')
    await run(b, 'close')
    assert.equal(app.tabs.includes(owner), false)
    assert.equal((await app.reopenLastTab()).customTitle, 'saved wrapper')
})

test('concurrent close requests confirm and record only once, even across pane and tab commands', async () => {
    const { app, split, run } = await fixture()
    const owner = await split('a')
    const [pane] = owner.getAllTabs()
    let prompts = 0
    pane.canClose = async () => {
        prompts++
        await flush()
        return true
    }
    await Promise.all([run(pane, 'close'), run(owner, 'close-tab'), app.closeTab(owner)])
    assert.equal(prompts, 1)
    assert.equal(app.activeTab, null)
    assert.ok(await app.reopenLastTab())
    assert.equal(await app.reopenLastTab(), null)
})

test('recheck after a prompt, release the close guard on error, and do not record restarts', async () => {
    const { app, add } = await fixture()
    const a = add('a')
    a.canClose = async () => {
        app.pinTab(a)
        return true
    }
    await app.closeTab(a)
    assert.equal(app.activeTab, a)
    a.canClose = async () => { throw new Error('prompt failed') }
    await assert.rejects(app.restartTab(a), /prompt failed/)
    a.canClose = async () => true
    const restarted = await app.restartTab(a)
    assert.equal(restarted.pinned, true)
    assert.deepEqual(app.tabs, [restarted])
    assert.equal(await app.reopenLastTab(), null)
})

test('batch close waits for each confirmation and keeps the last five in close order', async () => {
    const { app, add, run } = await fixture()
    const keep = add('keep')
    let pending = 0
    for (const name of 'abcdef') {
        add(name).canClose = async () => {
            assert.equal(++pending, 1)
            await flush()
            pending--
            return true
        }
    }
    await run(keep, 'close-tabs-to-the-right')
    assert.deepEqual(app.tabs, [keep])
    for (const name of 'fedcb') {
        assert.equal((await app.reopenLastTab()).title, name)
    }
    assert.equal(await app.reopenLastTab(), null)
})

test('cancelling a secondary window keeps recovery disabled, promotion saves its own tabs without replay', async () => {
    storage.tabsRecovery = JSON.stringify([{ type: 'pane', tabTitle: 'old' }])
    const { app, host, bootstrap, recovery, add } = await fixture()
    const a = add('secondary')
    a.canClose = async () => false
    await app.closeWindow()
    assert.equal(host.closed, 0)
    assert.equal(recovery.enabled, false)
    assert.equal(JSON.parse(storage.tabsRecovery)[0].tabTitle, 'old')
    bootstrap.isMainWindow = true
    host.becameMainWindow$.next()
    await flush()
    assert.equal(recovery.enabled, true)
    assert.deepEqual(app.tabs, [a])
    a.setCustomTitle('after promotion')
    await delay(1100) // Wait for the debounced autosave without closing the window.
    assert.equal(JSON.parse(storage.tabsRecovery)[0].tabCustomTitle, 'after promotion')
    a.canClose = async () => true
    await Promise.all([app.closeWindow(), app.closeWindow()])
    assert.equal(host.closed, 1)
    assert.equal(JSON.parse(storage.tabsRecovery)[0].tabTitle, 'secondary')
    assert.equal(recovery.enabled, false)
})

test('a slow autosave cannot overwrite the final snapshot or a newer empty session', async () => {
    storage.tabsRecovery = '[]'
    const { app, recovery, add } = await fixture(true)
    const a = add('a')
    a.getRecoveryToken = async () => {
        await flush()
        return { type: 'pane' }
    }
    const slow = recovery.saveTabs(app.tabs)
    await recovery.saveTabs([])
    await slow
    assert.equal(storage.tabsRecovery, '[]')
    a.canClose = async () => false
    await app.closeWindow()
    assert.equal(recovery.enabled, true)
    assert.equal(app.activeTab, a)
    a.canClose = async () => true
    await app.closeWindow()
    assert.equal(JSON.parse(storage.tabsRecovery)[0].tabTitle, 'a')
})

test('a disabled save request invalidates an older in-flight recovery snapshot', async () => {
    storage.tabsRecovery = '[{"type":"previous"}]'
    const before = storage.tabsRecovery
    const { app, recovery, add } = await fixture(true)
    await flush()
    const tab = add('pending')
    const token = Promise.withResolvers()
    tab.getRecoveryToken = async () => token.promise
    const pending = recovery.saveTabs(app.tabs)
    recovery.enabled = false
    await recovery.saveTabs([])
    recovery.enabled = true
    token.resolve({ type: 'newer' })
    await pending
    assert.equal(storage.tabsRecovery, before)
})

test('toggle uses tab identity after reorder, removal and MRU traversal', async () => {
    const { app, add } = await fixture()
    const a = add('a'), b = add('b'), c = add('c')
    app.removeTab(a)
    app.toggleLastTab()
    assert.equal(app.activeTab, b)
    app.moveTabToIndex(c, 0)
    app.toggleLastTab()
    assert.equal(app.activeTab, c)
    app.nextMRUTab()
    assert.equal(app.activeTab, b)
    app.commitMRUTraversal()
    app.toggleLastTab()
    assert.equal(app.activeTab, c)
    app.toggleLastTab()
    assert.equal(app.activeTab, b)
})

test('removing an earlier MRU entry keeps the current preview and next step aligned', async () => {
    const { app, add } = await fixture()
    const a = add('a'), b = add('b'), c = add('c'), d = add('d')
    app.nextMRUTab()
    app.removeTab(d)
    assert.equal(app.activeTab, c)
    app.nextMRUTab()
    assert.equal(app.activeTab, b)
    app.previousMRUTab()
    app.commitMRUTraversal()
    assert.deepEqual(app.mruTabs, [c, b, a])
})

test('selecting a pane activates its owner and ignores stale notification targets', async () => {
    const { app, add, split } = await fixture()
    const owner = await split('one', 'two')
    const [pane] = owner.getAllTabs()
    const other = add('other')
    app.selectTab(pane)
    await flush()
    assert.equal(app.activeTab, owner)
    assert.equal(owner.getFocusedTab(), pane)
    assert.deepEqual(app.mruTabs, [owner, other])
    await app.closeTab(owner)
    app.selectTab(pane)
    app.selectTab(owner)
    assert.equal(app.activeTab, other)
    assert.deepEqual(app.mruTabs, [other])
})

test('insert, reopen and move keep pinned tabs together', async () => {
    const { app, add } = await fixture()
    const a = add('a', true), b = add('b', true), c = add('c', false, 0)
    const d = add('d', true, 99)
    assert.deepEqual(app.tabs, [a, b, d, c])
    await app.closeTab(c)
    app.selectTab(a)
    const reopened = await app.reopenLastTab()
    app.moveTabToIndex(reopened, 0)
    app.moveTabToIndex(a, 50)
    assert.deepEqual(app.tabs, [b, d, a, reopened])
    app.unpinTab(b)
    assert.deepEqual(app.tabs, [d, a, b, reopened])
})

test('dragging a pane to the tab bar positions the new wrapper and detaches old handlers', async () => {
    const { app, add, split } = await fixture()
    const pinned = add('pinned', true), other = add('other')
    const source = await split('one', 'two')
    const [pane, remaining] = source.getAllTabs()
    AppRootComponent.prototype.onTabsReordered.call({ app }, { item: { data: pane }, currentIndex: 0, isPointerOverContainer: true })
    const target = pane.parent
    assert.deepEqual(app.tabs, [pinned, target, other, source])
    await target.ngAfterViewInit()
    await flush()
    pane.element.dispatchEvent(new Event('click'))
    assert.equal(source.getFocusedTab(), remaining)
    assert.equal(target.getFocusedTab(), pane)
})

test('a release outside the drop list uses the pointer position in the tab bar', async () => {
    const { app, add } = await fixture()
    const tab = add('dragged')
    add('second')
    add('third')
    const headers = [0, 1, 2].map(index => ({
        getBoundingClientRect: () => ({ left: index * 100, right: (index + 1) * 100, top: 0, bottom: 38 }),
    }))
    document.querySelector = () => ({
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 300, bottom: 38 }),
        closest: () => null,
        querySelectorAll: () => headers,
    })
    const moved = []
    app.moveTabToIndex = (target, index) => moved.push([target, index])
    AppRootComponent.prototype.onTabsReordered.call({ app }, {
        event: {}, item: { data: tab }, currentIndex: 0,
        isPointerOverContainer: false, dropPoint: { x: 225, y: 20 },
    })
    assert.deepEqual(moved, [[tab, 2]])
})

test('recovery keeps the matching ratios for surviving panes without changing saved profiles', async () => {
    const { split } = await fixture()
    const owner = await split('placeholder')
    const state = {
        orientation: 'h', ratios: [0.1, 0.2, 0.1, 0.2, 0.4],
        children: [null, { type: 'pane' }, { type: 'unsupported' },
            { type: 'app:split-tab', children: [null], ratios: [1] }, { type: 'pane' }],
    }
    const original = JSON.stringify(state)
    await owner.recoverContainer(owner.root, state)
    assert.equal(JSON.stringify(state), original)
    assert.equal(owner.getAllTabs().length, 2)
    assert.equal(owner.root.ratios.length, 2)
    assert.ok(Math.abs(owner.root.ratios[0] - 1 / 3) < 1e-12)
    assert.ok(Math.abs(owner.root.ratios[1] - 2 / 3) < 1e-12)
})

test('background split recovery keeps saved focused and maximized panes', async () => {
    const { app, split, add } = await fixture()
    const owner = await split('placeholder')
    const other = add('other')
    app.selectTab(other)
    owner._recoveredState = {
        focusedPane: 1,
        maximizedPane: 0,
        orientation: 'h',
        ratios: [0.5, 0.5],
        children: [{ type: 'pane' }, { type: 'pane' }],
    }
    await owner.ngAfterViewInit()
    await delay(120)
    const panes = owner.getAllTabs()
    assert.equal(owner.hasFocus, false)
    assert.equal(owner.getFocusedTab(), panes[1])
    assert.equal(owner.getMaximizedTab(), panes[0])
    assert.deepEqual(owner.getPaneGeometry(panes[0]), { x: 5, y: 5, w: 90, h: 90 })
})

test('a pane added during the window close confirmation is not destroyed', async () => {
    const { app, host, split } = await fixture()
    const owner = await split('a')
    const [pane] = owner.getAllTabs()
    pane.canClose = async () => {
        await owner.addTab(new pane.constructor('new'), pane, 'r')
        return true
    }
    await app.closeWindow()
    assert.equal(host.closed, 0)
    assert.equal(owner.getAllTabs().length, 2)
    assert.equal(app.activeTab, owner)
})

test('a tab added while detached sessions return survives the confirmed close', async () => {
    const { app, host, add } = await fixture()
    const original = add('original')
    let late
    original.returnSessionToOwner = async () => {
        await flush()
        late = add('late')
    }

    await app.closeWindow()
    assert.deepEqual(app.tabs, [late])
    assert.equal(app.tabs.includes(original), false)
    assert.equal(host.closed, 0)
})

test('a pane removed during the window close confirmation invalidates the close snapshot', async () => {
    const { app, host, split } = await fixture()
    const owner = await split('first', 'second')
    const [first, second] = owner.getAllTabs()
    first.canClose = async () => {
        owner.removeTab(second)
        return true
    }
    await app.closeWindow()
    assert.equal(host.closed, 0)
    assert.deepEqual(owner.getAllTabs(), [first])
    assert.ok(app.tabs.includes(owner))
})

test('showing a window whose close was deferred restores tab recovery', async () => {
    const secondary = await fixture(false)
    await flush()
    secondary.recovery.enabled = false
    secondary.host.windowCloseCancelled$.next()
    await flush()
    assert.equal(secondary.recovery.enabled, false)

    const main = await fixture(true)
    await flush()
    main.recovery.enabled = false
    main.host.windowCloseCancelled$.next()
    await flush()
    assert.equal(main.recovery.enabled, true)
})

test('undo retains split ratios through destruction and the next autosave before view initialization', async () => {
    const { app, split } = await fixture()
    const owner = await split('a', 'b')
    owner.root.ratios = [0.3, 0.7]
    await app.closeTab(owner)
    const reopened = await app.reopenLastTab()
    assert.deepEqual((await reopened.getRecoveryToken({ includeState: true })).ratios, [0.3, 0.7])
    await reopened.ngAfterViewInit()
    assert.deepEqual(reopened.root.ratios, [0.3, 0.7])
    assert.deepEqual(reopened.getAllTabs().map(t => t.title), ['a', 'b'])
})

test('closing Welcome saves its settings and keeps a recoverable undo entry', async () => {
    const { app, config } = await fixture()
    config.store.enableAnalytics = true
    config.store.enableWelcomeTab = true
    config.store.pluginBlacklist = ['old']
    config.store.hotkeys = { 'toggle-window': ['Ctrl+Shift+T'] }
    const saved = []
    config.save = async () => {
        await flush()
        saved.push(structuredClone(config.store))
    }
    const welcome = app.openNewTabRaw({ type: WelcomeTabComponent })
    welcome.enableAnalytics = false
    welcome.enableGlobalHotkey = false
    const savesAtClose = []
    app.tabClosed$.subscribe(() => savesAtClose.push(saved.length))

    await welcome.closeAndDisable()

    assert.deepEqual(savesAtClose, [1])
    assert.equal(app.tabs.length, 0)
    assert.equal(saved[0].enableWelcomeTab, false)
    assert.equal(saved[0].enableAnalytics, false)
    assert.deepEqual(saved[0].pluginBlacklist, [])
    assert.deepEqual(saved[0].hotkeys['toggle-window'], [])
    const reopened = await app.reopenLastTab()
    assert.ok(reopened instanceof WelcomeTabComponent)
    assert.equal(reopened.enableAnalytics, false)
    assert.equal(reopened.enableGlobalHotkey, false)
    await app.closeTab(reopened)
    assert.equal(await app.reopenLastTab(), null)
})

test('the Welcome analytics toggle updates config before the tab closes normally', async () => {
    const { app, config } = await fixture()
    config.store.enableAnalytics = true
    const welcome = app.openNewTabRaw({ type: WelcomeTabComponent })
    welcome.enableAnalytics = false
    welcome.updateEnableAnalytics(false)
    await app.closeTab(welcome)
    assert.equal(config.store.enableAnalytics, false)
})

test('Welcome stays out of autosave and window recovery even during close and after undo', async () => {
    storage.tabsRecovery = '[]'
    const { app, config, recovery } = await fixture(true)
    const welcome = app.openNewTabRaw({ type: WelcomeTabComponent })
    config.save = async () => {}
    await recovery.saveTabs(app.tabs)
    assert.equal(storage.tabsRecovery, '[]')
    assert.equal(await app.restartTab(welcome), null)
    welcome.canClose = async () => {
        await recovery.saveTabs(app.tabs)
        return true
    }
    await welcome.closeAndDisable()
    assert.equal(storage.tabsRecovery, '[]')
    assert.ok(await app.reopenLastTab() instanceof WelcomeTabComponent)
    await app.closeWindow()
    assert.equal(storage.tabsRecovery, '[]')
})

test('固定的欢迎页也能通过关闭并禁用按钮关闭和撤销', async () => {
    const { app, config } = await fixture()
    config.save = async () => {}
    const welcome = app.openNewTabRaw({ type: WelcomeTabComponent })
    app.pinTab(welcome)
    await welcome.closeAndDisable()
    assert.equal(config.store.enableWelcomeTab, false)
    assert.equal(app.tabs.length, 0)
    const restored = await app.reopenLastTab()
    assert.ok(restored instanceof WelcomeTabComponent)
    assert.equal(restored.pinned, true)
})

test('a failed undo recovery keeps the closed tab available for retry', async () => {
    const { app, add, recovery } = await fixture()
    await app.closeTab(add('retry me'))
    const recoverTab = recovery.recoverTab.bind(recovery)
    let attempts = 0
    recovery.recoverTab = async token => ++attempts === 1 ? null : recoverTab(token)

    assert.equal(await app.reopenLastTab(), null)
    assert.equal((await app.reopenLastTab())?.title, 'retry me')
    assert.equal(attempts, 2)
    assert.equal(await app.reopenLastTab(), null)
})

test('concurrent undo requests restore each closed tab only once in reverse close order', async () => {
    const { app, add } = await fixture()
    await app.closeTab(add('first'))
    await app.closeTab(add('second'))

    const reopened = await Promise.all([app.reopenLastTab(), app.reopenLastTab(), app.reopenLastTab()])
    assert.deepEqual(reopened.map(tab => tab?.title), ['second', 'first', undefined])
    assert.equal(app.tabs.length, 2)
    assert.equal(await app.reopenLastTab(), null)
})

test('undo leaves a newer close made during recovery at the top of the stack', async () => {
    const { app, add, recovery } = await fixture()
    await app.closeTab(add('older'))
    const newer = add('newer')
    const recoverTab = recovery.recoverTab.bind(recovery)
    recovery.recoverTab = async token => {
        recovery.recoverTab = recoverTab
        await app.closeTab(newer)
        return recoverTab(token)
    }

    assert.equal((await app.reopenLastTab())?.title, 'older')
    assert.equal((await app.reopenLastTab())?.title, 'newer')
    assert.equal(await app.reopenLastTab(), null)
})

test('历史已满时，撤销期间新增的关闭记录不会提前挤掉第一条', async () => {
    const { app, add, recovery } = await fixture()
    for (const title of 'abcde') {
        await app.closeTab(add(title))
    }
    const recover = recovery.recoverTab.bind(recovery)
    recovery.recoverTab = async token => {
        recovery.recoverTab = recover
        await app.closeTab(add('f'))
        return recover(token)
    }
    for (const title of 'efdcba') {
        assert.equal((await app.reopenLastTab())?.title, title)
    }
    assert.equal(await app.reopenLastTab(), null)
})

test('undo preserves the original history order when tab creation throws', async () => {
    const { app, add } = await fixture()
    await app.closeTab(add('first'))
    await app.closeTab(add('second'))
    const create = app.tabsService.create
    app.tabsService.create = () => { throw new Error('creation failed') }

    await assert.rejects(app.reopenLastTab(), /creation failed/)
    app.tabsService.create = create
    assert.equal((await app.reopenLastTab())?.title, 'second')
    assert.equal((await app.reopenLastTab())?.title, 'first')
    assert.equal(await app.reopenLastTab(), null)
})

test('adopting an entire split does not emit tabClosed for the moved wrapper', async () => {
    const { app, split } = await fixture()
    const target = await split('target')
    const source = await split('source one', 'source two')
    const panes = [...target.getAllTabs(), ...source.getAllTabs()]
    const adopted = [], removed = [], destroyed = []
    const closed = []
    target.tabAdopted$.subscribe(tab => adopted.push(tab))
    app.tabRemoved$.subscribe(tab => removed.push(tab))
    source.destroyed$.subscribe(() => destroyed.push(source))
    for (const pane of panes) {
        pane.destroyed$.subscribe(() => destroyed.push(pane))
    }
    app.tabClosed$.subscribe(tab => closed.push(tab))

    target.onTabDropped(source, { type: 'relative', relativeTo: target.getAllTabs()[0], side: 'r' })
    await flush()

    assert.deepEqual(closed, [])
    assert.deepEqual(adopted, [source])
    assert.deepEqual(removed, [source])
    assert.equal(destroyed.length, 1)
    assert.equal(destroyed[0], source)
    assert.deepEqual(app.tabs, [target])
    assert.deepEqual(target.getAllTabs(), panes)
    assert.ok(panes.every(tab => tab.parent === target))
    assert.equal(await app.reopenLastTab(), null)

    await app.closeTab(target)
    assert.deepEqual(removed, [source, target])
    assert.deepEqual(closed, [target])
    assert.deepEqual(destroyed, [source, ...panes])
})

test('dragging the only pane reorders the original tab without closing or losing its metadata', async () => {
    const { app, add, split, host, config } = await fixture()
    config.store.appearance.lastTabClosesWindow = true
    const other = add('other')
    const owner = await split('one')
    owner.setCustomTitle('original')
    const [pane] = owner.getAllTabs()
    AppRootComponent.prototype.onTabsReordered.call({ app }, { item: { data: pane }, currentIndex: 0, isPointerOverContainer: true })
    assert.deepEqual(app.tabs, [owner, other])
    assert.equal(owner.customTitle, 'original')
    assert.equal(host.closed, 0)
})

test('incoming tabs use horizontal or vertical header midpoints and ignore points outside the bar', () => {
    let vertical = false
    const headers = [0, 1].map(i => ({
        getBoundingClientRect: () => ({ left: i * 100, right: (i + 1) * 100, top: i * 40, bottom: (i + 1) * 40 }),
    }))
    document.querySelector = () => ({
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 400, bottom: 200 }),
        closest: () => vertical,
        querySelectorAll: () => headers,
    })
    assert.deepEqual([0, 50, 150, 350, 400].map(x => tabDropIndex(x, 0)), [0, 1, 2, 2, null])
    vertical = true
    assert.deepEqual([0, 20, 60, 150, 200].map(y => tabDropIndex(0, y)), [0, 1, 2, 2, null])
    document.querySelector = () => null
    assert.equal(tabDropIndex(0, 0), null)
})

test('a direct tab drag previews only outside the bar, restores on re-entry and respects split targets', async () => {
    const { app, add } = await fixture()
    const tab = add('one'), active = add('two')
    const calls = []
    app.handoff = {
        canTearOffTab: () => true,
        tearOffTab: async (...args) => { calls.push(args); return false },
    }
    const bar = { left: 20, top: 0, right: 800, bottom: 38 }
    document.querySelector = () => ({ getBoundingClientRect: () => bar })
    let overSplit = false
    document.elementFromPoint = () => overSplit ? { closest: () => ({}) } : null
    const preview = { style: {} }
    const headerElement = {
        closest: selector => selector === '.tab-bar' && { getBoundingClientRect: () => bar },
        ownerDocument: { querySelector: () => preview },
    }
    const source = { getRootElement: () => headerElement, getPlaceholderElement: () => headerElement }
    const rect = { x: 0, y: 38, width: 800, height: 600 }
    const classes = new Set()
    const body = { classList: { add: name => classes.add(name), remove: name => classes.delete(name), toggle: (name, on) => on ? classes.add(name) : classes.delete(name) } }
    tab.hostView = { rootNodes: [{
        closest: () => body,
        querySelector: selector => selector === '.xterm-screen' && { getBoundingClientRect: () => rect },
    }] }
    let previews = 0
    let drop = position => ({ position })
    const drops = []
    const host = {
        platform: 'Linux',
        startTabDrag (bounds, title, onlyTab) {
            assert.deepEqual(bounds, rect)
            assert.equal(title, tab.title)
            assert.equal(onlyTab, false)
            assert.ok(classes.has('tab-drag-preview'))
            previews++
        },
        moveTabDrag (outside) { assert.equal(preview.style.visibility, outside ? 'hidden' : '') },
        endTabDrag () { previews-- },
        async dropTabDrag (position, onlyTab) {
            drops.push([position, onlyTab])
            const result = drop(position)
            if (previews) previews--
            return result
        },
    }
    const header = new TabHeaderComponent(app, null, host, null, null, null, { pointerUp: new rx.Subject() })
    header.tab = tab
    async function drag (x, y, { cancel, held = 0, button = 0, index = 1, excursion = false, split = false, quick = false } = {}) {
        header.onMouseDown({ button: 0, timeStamp: 100 })
        header.onTabDragStart({ source, event: { type: 'mousemove', clientX: bar.left + 10, clientY: bar.top + 10, timeStamp: 100 + held } })
        assert.equal(previews, 0)
        if (excursion) {
            renderer.dispatchEvent(Object.assign(new Event('mousemove'), { clientX: 890, clientY: 900 }))
            assert.equal(previews, 1)
            assert.equal(preview.style.visibility, 'hidden')
        }
        overSplit = split
        if (!quick) {
            renderer.dispatchEvent(Object.assign(new Event('mousemove'), { clientX: x, clientY: y }))
        }
        if (excursion) {
            assert.equal(preview.style.visibility, '')
            assert.equal(classes.size, 0)
        }
        if (cancel) {
            renderer.dispatchEvent(Object.assign(new Event(cancel), { key: 'Escape' }))
        }
        const event = { type: 'mouseup', button, screenX: x - 1000, screenY: y }
        const ended = header.onTabDragEnd({ event, source, dropPoint: { x, y } })
        AppRootComponent.prototype.onTabsReordered.call({ app }, {
            event, item: { data: tab }, currentIndex: index, dropPoint: { x, y },
            isPointerOverContainer: x >= bar.left && x < bar.right && y >= bar.top && y < bar.bottom,
        })
        await ended
        if (split) {
            assert.equal(app.consumedTabDrops.has(event), false)
        }
        overSplit = false
        assert.equal(previews, 0)
        assert.equal(classes.size, 0)
        assert.equal(app.activeTab, active)
    }
    await drag(790, 30, { excursion: true }) // Still on the toolbar past the last tab.
    assert.deepEqual(app.tabs, [active, tab])
    await drag(100, 180, { split: true, excursion: true })
    await drag(30, 57, { index: 0 })
    await drag(100, 90, { button: 2, index: 0 })
    for (const cancel of ['keydown', 'pointercancel']) {
        await drag(100, 90, { cancel, index: 0 })
    }
    assert.deepEqual(calls, [])
    assert.deepEqual(app.tabs, [active, tab])
    assert.deepEqual(drops, [])
    drop = () => null
    await drag(100, 58, { index: 0 })
    drop = () => ({ targetId: 3, point: { x: 10, y: 10 } })
    await drag(100, 58, { index: 0 })
    drop = () => { throw new Error('Host unavailable') }
    await drag(100, 58, { index: 0 })
    assert.deepEqual(calls, [[tab, undefined, { targetId: 3, point: { x: 10, y: 10 } }]])
    assert.deepEqual(app.tabs, [active, tab])
    drop = () => ({ position: { x: -890, y: 68 } })
    await drag(100, 58)
    assert.deepEqual(drops.at(-1), [{ x: -900, y: 58 }, false])
    assert.deepEqual(calls, [
        [tab, undefined, { targetId: 3, point: { x: 10, y: 10 } }],
        [tab, { x: -890, y: 68 }, undefined],
    ])
    await flush()
    Object.assign(bar, { left: 0, right: 150, top: 38, bottom: 800 })
    await drag(90, 600)
    await drag(169, 600)
    await drag(170, 600)
    assert.equal(calls.length, 3)
    await flush()
    await drag(70, 100, { held: 199, index: 0 })
    assert.deepEqual(app.tabs, [tab, active])
    await drag(200, 100, { held: 1 })
    assert.deepEqual(app.tabs, [tab, active])
    assert.equal(calls.length, 4)
    await drag(200, 100, { held: 400 })
    assert.equal(calls.length, 5)
    await drag(300, 100, { quick: true })
    assert.equal(calls.length, 6)
    const dropsBeforeBlur = drops.length
    await drag(300, 100, { cancel: 'blur' })
    assert.equal(drops.length, dropsBeforeBlur + 1)
    assert.equal(calls.length, 7)
    header.ngOnDestroy()
})

test('handoff waits for the destination, blocks duplicate/close requests and retains only the detached owner', async () => {
    const { app, add, split, hostApp } = await fixture()
    const other = add('other'), tab = await split('shell')
    tab.setCustomTitle('deploy')
    const releases = []
    hostApp.releaseDetachedTab = id => releases.push(id)
    let resolveReady
    const ready = new Promise(resolve => { resolveReady = resolve })
    let requests = 0
    app.handoff = {
        canTearOffTab: () => true,
        async tearOffTab (owner) {
            requests++
            await ready
            app.releaseTab(owner, 'transfer')
            return true
        },
    }
    const transfer = app.tearOffTab(tab)
    assert.equal(await app.tearOffTab(tab), false)
    await app.closeTab(tab)
    assert.equal(await app.closeAllTabs(), false)
    assert.equal(requests, 1)
    assert.equal(app.activeTab, tab)
    assert.deepEqual(app.tabs, [other, tab])
    resolveReady()
    assert.equal(await transfer, true)
    assert.equal(app.activeTab, other)
    assert.deepEqual(app.mruTabs, [other])
    assert.equal(tab.customTitle, 'deploy')
    assert.equal(tab.getAllTabs().length, 1)
    assert.equal(await app.reopenLastTab(), null)
    assert.deepEqual(releases, [])
    hostApp.detachedSessionWindowClosed$.next('transfer')
    hostApp.detachedSessionWindowClosed$.next('transfer')
    assert.deepEqual(releases, ['transfer'])
    assert.deepEqual(app.tabs, [other])
})

test('跨窗口多次往返后，标题只更新一次，关闭时不重复释放已归还的会话', async () => {
    const { app, hostApp, host, split } = await fixture()
    const tab = await split('one')
    const released = []
    hostApp.releaseDetachedTab = id => released.push(id)
    for (const id of ['first', 'second']) {
        app.releaseTab(tab, id, async () => true)
        hostApp.detachedSessionWindowClosed$.next(id)
        await flush()
        assert.equal(app.activeTab, tab)
    }
    const titles = []
    host.setTitle = title => titles.push(title)
    tab.setTitle('updated')
    assert.deepEqual(titles, ['updated'])
    await app.closeTab(tab)
    assert.deepEqual(released, [])
})

test('tab handoff commits and releases the source only after target attach acknowledgement', async () => {
    const tab = { prepareSessionHandoff: async () => ({
        terminalState: 'screen', isAlive: () => true, attached: false, committed: false, cancelled: false,
        async attach () { this.attached = true },
        commit () { assert.equal(this.attached, true); this.committed = true },
        cancel () { this.cancelled = true },
    }), restoreSessionHandoff: async () => { await Promise.resolve() } }
    const app = { tabs: [tab], released: null, releaseTab (item, id) { this.released = [item, id] } }
    const hostApp = { async openDetachedTab (launch, attach) {
        assert.equal(launch.terminalState, 'screen')
        const channel = new MessageChannel()
        await attach(channel.port1)
        channel.port1.close()
        channel.port2.close()
        return true
    } }
    const recovery = { async getFullRecoveryToken () { return { type: 'terminal' } } }
    const coordinator = new TabHandoff(app, hostApp, recovery)
    assert.equal(await coordinator.tearOffTab(tab, { x: 10, y: 20 }), true)
    assert.equal(app.released[0], tab)
    assert.equal(app.released[1].startsWith('tab-'), true)
})

test('failed tab handoff cancels without releasing the source session', async () => {
    let cancelled = false
    let committed = false
    const tab = { prepareSessionHandoff: async () => ({
        terminalState: 'screen', isAlive: () => true, async attach () {}, commit () { committed = true }, cancel () { cancelled = true },
    }), restoreSessionHandoff: async () => { await Promise.resolve() } }
    const app = { tabs: [tab], released: false, releaseTab () { this.released = true } }
    const hostApp = { async openDetachedTab () { return false } }
    const recovery = { async getFullRecoveryToken () { return { type: 'terminal' } } }
    const coordinator = new TabHandoff(app, hostApp, recovery)
    assert.equal(await coordinator.tearOffTab(tab), false)
    assert.equal(cancelled, true)
    assert.equal(committed, false)
    assert.equal(app.released, false)
})

test('目标接受后源分屏发生变化，撤销交接并释放主进程引用', async () => {
    const { app, split, hostApp } = await fixture()
    const tab = await split('source')
    const [pane] = tab.getAllTabs()
    let cancelled = 0
    let launchId
    const releases = []
    pane.prepareSessionHandoff = async () => ({
        terminalState: '', isAlive: () => true, async attach () {},
        commit () { assert.fail('不应提交旧布局') }, cancel () { cancelled++ },
    })
    pane.restoreSessionHandoff = async () => {}
    hostApp.releaseDetachedTab = id => releases.push(id)
    hostApp.openDetachedTab = async (launch, attach) => {
        launchId = launch.handoffId
        const { port1, port2 } = new MessageChannel()
        await attach(port1)
        port1.close()
        port2.close()
        await tab.addTab(new pane.constructor('another'), pane, 'r')
        return true
    }
    assert.equal(await app.tearOffTab(tab), false)
    assert.equal(cancelled, 1)
    assert.deepEqual(releases, [launchId])
    assert.deepEqual(tab.getAllTabs().map(child => child.title), ['source', 'another'])
    assert.equal(app.activeTab, tab)
})

test('split drop zones replay an ongoing drag only after Angular sets the inputs', () => {
    const tabDragActive$ = new rx.BehaviorSubject({})
    const zone = new SplitTabDropZoneComponent({}, { tabDragActive$ })
    assert.equal(tabDragActive$.observed, false)
    zone.parent = { getAllTabs: () => [] }
    zone.dropZone = { type: 'relative', relativeTo: {}, x: 10, y: 20, w: 30, h: 40 }
    zone.ngOnChanges()
    zone.ngOnInit()
    assert.equal(zone.cssLeft, '10%')
    assert.equal(zone.isActive, true)
    tabDragActive$.next(null)
    assert.equal(zone.isActive, false)
    zone.ngOnDestroy()
    assert.equal(tabDragActive$.observed, false)
})

test('profile helpers still update nested defaults and remove redundant overrides', () => {
    const stored = { options: { cwd: '/work' } }
    const profile = new ConfigProxy(stored, { options: { cwd: '/home' } })
    profile.__setDefaults({ options: { cwd: '/work' } })
    profile.__cleanup()
    assert.deepEqual(stored.options, {})
    assert.equal(profile.options.cwd, '/work')
    profile.options.cwd = '/tmp'
    assert.equal(stored.options.cwd, '/tmp')
})

test('split handoff preserves every pane and transfers a dedicated channel per live session', async () => {
    const { app, split, recovery } = await fixture()
    const tab = await split('left', 'right')
    const panes = tab.getAllTabs()
    const profile = new ConfigProxy({ name: 'shell' }, { name: '', options: { cwd: '/home' } })
    panes[0].getRecoveryToken = async () => ({ type: 'app:local-tab', profile: { ...profile, options: { ...profile.options, cwd: '/work' } } })
    panes[1].getRecoveryToken = async () => ({ type: 'app:ssh-tab', profile })
    const handoffs = panes.map(() => ({
        terminalState: 'screen', isAlive: () => true, attached: false, committed: false,
        async attach (port) { this.attached = !!port },
        commit () { this.committed = this.attached },
        cancel () {},
    }))
    panes.forEach((pane, index) => {
        pane.prepareSessionHandoff = async () => handoffs[index]
        pane.restoreSessionHandoff = async () => { await Promise.resolve() }
    })
    tab.focus(panes[0])
    tab.maximize(panes[0])
    let channels
    const coordinator = new TabHandoff({
        tabs: app.tabs,
        releaseTab () {},
    }, {
        async openDetachedTab (launch, attach) {
            const { sessions, recoveryToken } = structuredClone(launch)
            assert.equal(sessions.length, 2)
            assert.equal(recoveryToken.focusedPane, 0)
            assert.equal(recoveryToken.maximizedPane, 0)
            assert.deepEqual(recoveryToken.children.map(child => child.sessionHandoffIndex), [0, 1])
            assert.deepEqual(recoveryToken.children.map(child => child.profile), [
                { name: 'shell', options: { cwd: '/work' } },
                { name: 'shell', options: { cwd: '/home' } },
            ])
            channels = new MessageChannel()
            await attach(channels.port1)
            return true
        },
    }, recovery)
    assert.equal(coordinator.canTearOffTab(tab), true)
    assert.equal(await coordinator.tearOffTab(tab), true)
    assert.deepEqual(handoffs.map(item => [item.attached, item.committed]), [[true, true], [true, true]])
    channels.port1.close()
    channels.port2.close()
})

test('分屏全员确认后有窗格缓冲超限，不提前释放任何源视图', async t => {
    const { prepareHandoff } = load('../../tabby-terminal/src/api/detachedSession', { '../session': { BaseSession: class {} } })
    const { app, split, hostApp } = await fixture()
    const tab = await split('left', 'right')
    const sessions = tab.getAllTabs().map(() => ({
        open: true, binaryOutput$: new rx.Subject(), destroyed$: new rx.Subject(), supportsWorkingDirectory: () => false,
    }))
    const released = []
    tab.getAllTabs().forEach((pane, i) => {
        pane.prepareSessionHandoff = () => prepareHandoff(sessions[i], async () => '', () => released.push(i), () => {})
        pane.restoreSessionHandoff = async () => {}
    })
    hostApp.openDetachedTab = async (_launch, attach) => {
        const { port1, port2 } = new MessageChannel()
        t.after(() => { port1.close(); port2.close() })
        port2.on('message', ({ sessionId, message }) => {
            if (message.type === 'state') {
                port2.postMessage({ sessionId, message: { type: 'attached' } })
            }
        })
        await attach(port1)
        sessions[1].binaryOutput$.next(Buffer.alloc(8 * 1024 * 1024 + 1))
        return true
    }
    assert.equal(await app.tearOffTab(tab), false)
    assert.deepEqual(released, [])
    assert.equal(app.activeTab, tab)
    assert.ok(sessions.every(session => session.open && !session.binaryOutput$.observed))
})

test('returning a split restores surviving sessions when another pane has exited', async () => {
    const { app, split, hostApp } = await fixture()
    const tab = await split('left', 'right')
    const panes = tab.getAllTabs()
    const alive = [true, true]
    const restored = [0, 0]
    panes.forEach((pane, index) => {
        pane.prepareSessionHandoff = async () => ({
            terminalState: `screen-${index}`, isAlive: () => alive[index],
            async attach () {}, commit () {}, cancel () {}, resume: () => ({ state: `returned-${index}`, output: [] }),
        })
        pane.restoreSessionHandoff = async () => { restored[index]++ }
    })
    hostApp.openDetachedTab = async (_launch, attach) => {
        const channel = new MessageChannel()
        await attach(channel.port1)
        channel.port1.close()
        channel.port2.close()
        return true
    }
    await app.tearOffTab(tab)
    const [handoffId] = app.detachedOwners.keys()
    alive[0] = false
    hostApp.detachedSessionWindowClosed$.next(handoffId)
    await flush()
    assert.deepEqual(restored, [0, 1])
    assert.deepEqual(app.tabs, [tab])
})

test('detached window opens a single selected tab with its original title and live port before initialization', async () => {
    const { app, recovery } = await fixture(true, {
        handoffId: 'transfer', terminalState: 'live screen',
        recoveryToken: { type: 'pane', tabTitle: 'shell', tabCustomTitle: 'deploy', tabPinned: true },
    })
    assert.equal(recovery.enabled, false)
    assert.equal(app.tabs.length, 1)
    const owner = app.tabs[0]
    const [tab] = owner.getAllTabs()
    assert.equal(app.activeTab, owner)
    assert.equal(tab.title, 'shell')
    assert.equal(tab.displayTitle, 'deploy')
    assert.equal(tab.pinned, true)
    assert.equal(tab.savedState, 'live screen')
    assert.equal(tab.savedStateIsLive, true)
    assert.deepEqual(tab.sessionHandoffPort, { id: 'transfer' })
})

test('existing-window handoff failure policy reaches recovered split panes', async () => {
    const { split } = await fixture()
    const owner = await split('placeholder')
    owner.sessionHandoffCloseWindowOnFailure = false
    owner.sessionHandoffSessions = [{ id: 'pane-id', terminalState: 'screen', port: { id: 'port' } }]
    await owner.recoverContainer(owner.root, {
        orientation: 'h', ratios: [1], children: [{ type: 'pane', sessionHandoffIndex: 0 }],
    })
    assert.equal(owner.getAllTabs()[0].sessionHandoffCloseWindowOnFailure, false)
    assert.equal(owner.getAllTabs()[0].sessionHandoffId, owner.sessionHandoffId)
    assert.equal(owner.getAllTabs()[0].sessionHandoffSessionId, 'pane-id')
})

test('分屏拆开后在新标签重组，仍按原会话顺序直接归还', async () => {
    const { app, split, hostApp } = await fixture()
    const owner = await split('placeholder')
    owner.sessionHandoffId = 'original'
    owner.sessionHandoffSessions = ['left', 'right'].map(id => ({ id, terminalState: '', port: {} }))
    await owner.recoverContainer(owner.root, {
        orientation: 'h', ratios: [0.5, 0.5],
        children: [0, 1].map(sessionHandoffIndex => ({ type: 'pane', sessionHandoffIndex })),
    })
    const [regrouped] = app.explodeTab(owner)
    await regrouped.ngAfterViewInit()
    regrouped.onTabDropped(owner, { type: 'relative', relativeTo: regrouped.getAllTabs()[0], side: 'r' })
    await flush()
    for (const pane of regrouped.getAllTabs()) {
        Object.assign(pane, {
            prepareSessionReturn: async () => true, cancelSessionReturn () {}, async returnSessionToOwner () {},
            async prepareSessionHandoff () { assert.fail('不应再次创建代理') }, async restoreSessionHandoff () {},
        })
    }
    let order
    hostApp.beginTabReturn = async (id, sessions, target, metadata) => {
        order = metadata.split.order
        return true
    }
    assert.equal(await app.tearOffTab(regrouped, undefined, { targetId: 5, point: { x: 1, y: 2 } }), true)
    assert.deepEqual(order, [1, 0])
})

test('a failed pane return cancels the pending host return transaction', async () => {
    const { app, add, hostApp } = await fixture()
    const pane = add('pane')
    let paneReturnCancelled = 0
    Object.assign(pane, {
        sessionHandoffId: 'original',
        sessionHandoffSessionId: 'pane-id',
        async prepareSessionHandoff () { assert.fail('direct return should not create a proxy') },
        async restoreSessionHandoff () {},
        async prepareSessionReturn () { return true },
        cancelSessionReturn () { paneReturnCancelled++ },
        async returnSessionToOwner () { throw new Error('return failed') },
    })
    let cancelled = []
    hostApp.beginTabReturn = async () => true
    hostApp.cancelTabReturn = id => cancelled.push(id)
    assert.equal(await app.tearOffTab(pane, undefined, { targetId: 5, point: { x: 1, y: 2 } }), false)
    assert.deepEqual(cancelled, ['original'])
    assert.equal(paneReturnCancelled, 1)
    assert.ok(app.tabs.includes(pane))
})

test('existing-window handoff is rejected when its recovery provider is unavailable', async () => {
    const { hostApp } = await fixture()
    hostApp.incomingDetachedTab$.next({ targetId: 42, handoffId: 'missing-provider', recoveryToken: { type: 'unknown' } })
    await flush()
    assert.deepEqual(hostApp.rejectedHandoffs, ['missing-provider'])
})

test('returning a resized split preserves the new pane order, ratios, focus and maximize state', async () => {
    const { split } = await fixture()
    const original = await split('a', 'b')
    const [a, b] = original.getAllTabs()
    const detached = await split('b', 'a')
    detached.root.orientation = 'v'
    detached.root.ratios = [0.3, 0.7]
    original.restoreHandoffLayout(detached.getHandoffLayout(), [1, 0], 0, 0)
    assert.deepEqual(original.getAllTabs(), [b, a])
    assert.equal(original.root.orientation, 'v')
    assert.deepEqual(original.root.ratios, [0.3, 0.7])
    assert.equal(original.getFocusedTab(), b)
    assert.equal(original.getMaximizedTab(), b)
})

test('非法返回布局不会替换原树或更改窗格、焦点和最大化状态', async () => {
    const { split } = await fixture()
    const owner = await split('a', 'b')
    const [a] = owner.getAllTabs()
    owner.root.ratios = [0.3, 0.7]
    owner.focus(a)
    owner.maximize(a)
    const originalRoot = owner.root
    const originalTabs = owner.getAllTabs()
    const valid = { orientation: 'v', ratios: [0.5, 0.5], children: [0, 1] }
    const cyclic = { ...valid, children: [0] }
    cyclic.children.push(cyclic)
    const invalid = [
        null, cyclic,
        { orientation: 'x', ratios: [0.5, 0.5], children: [0, 1] },
        { orientation: 'h', ratios: [1], children: [0, 1] },
        { orientation: 'h', ratios: [NaN, 1], children: [0, 1] },
        { ...valid, ratios: [0, 1] }, { ...valid, ratios: [-1, 2] }, { ...valid, ratios: [0.6, 0.6] },
        { ...valid, ratios: [Infinity, 0.5] }, { ...valid, ratios: '12' }, { ...valid, ratios: Array(2) },
        { ...valid, children: [0, null] }, { ...valid, children: [0, 0.5] }, { ...valid, children: [] },
        { orientation: 'h', ratios: [0.5, 0.5], children: [0, 0] },
        { orientation: 'h', ratios: [0.5, 0.5], children: [0, 2] },
        { ...valid, children: [0, { ...valid, children: [1, 0] }] },
    ]
    for (const args of [
        ...invalid.map(layout => [layout, [1, 0], 0, -1]),
        ...[null, [0], [0, 0], [0, 2], ['0', 1], Array(2)].map(order => [valid, order, 0, 0]),
        [valid, [0, 1], 2, -1], [valid, [0, 1], 0, -2], [valid, [0, 1], NaN, 0], [valid, [1, 0], 0, 0.5],
    ]) {
        owner.restoreHandoffLayout(...args)
        assert.ok(owner.root === originalRoot)
        assert.deepEqual(owner.getAllTabs(), originalTabs)
        assert.deepEqual(owner.root.ratios, [0.3, 0.7])
        assert.equal(owner.getFocusedTab(), a)
        assert.equal(owner.getMaximizedTab(), a)
    }
})

test('嵌套布局按返回顺序恢复，并接受未指定焦点或最大化窗格的 -1', async () => {
    const { split } = await fixture()
    const owner = await split('a', 'b', 'c')
    const layout = { orientation: 'v', ratios: [0.4, 0.6], children: [0, {
        orientation: 'h', ratios: [0.25, 0.75], children: [1, 2],
    }] }
    owner.restoreHandoffLayout(layout, [2, 0, 1], -1, -1)
    assert.deepEqual(owner.getHandoffLayout(), layout)
    assert.deepEqual(owner.getAllTabs().map(tab => tab.title), ['c', 'a', 'b'])
    assert.equal(owner.getFocusedTab(), null)
    assert.equal(owner.getMaximizedTab(), null)
})

test('returning a group to its owner cancels all panes together or closes only the empty proxy window', async () => {
    const { app, hostApp, host, split, config } = await fixture()
    config.store.appearance.lastTabClosesWindow = true
    const tab = await split('left', 'right')
    const target = { targetId: 5, point: { x: 31, y: 12 } }
    let ready = false, cancelled = 0, committed = 0, rollbacks = 0
    tab.getAllTabs().forEach((pane, i) => Object.assign(pane, {
        sessionHandoffId: 'original', sessionHandoffSessionId: `p${i}`,
        async prepareSessionHandoff () { assert.fail('must not layer a second proxy') },
        async restoreSessionHandoff () {},
        async prepareSessionReturn () { return i === 0 || ready },
        cancelSessionReturn () { cancelled++ },
        async returnSessionToOwner (prepared) { assert.ok(prepared); committed++ },
    }))
    hostApp.beginTabReturn = async (id, sessions, drop) => {
        assert.equal(id, 'original')
        assert.deepEqual(sessions, ['p0', 'p1'])
        assert.deepEqual(drop, target)
        return true
    }
    hostApp.cancelTabReturn = () => { rollbacks++ }
    assert.equal(await app.tearOffTab(tab, undefined, target), false)
    assert.deepEqual([cancelled, committed, rollbacks, host.closed], [2, 0, 1, 0])
    assert.equal(app.activeTab, tab)
    ready = true
    assert.equal(await app.tearOffTab(tab, undefined, target), true)
    await flush()
    assert.deepEqual([cancelled, committed, rollbacks, host.closed], [2, 2, 1, 1])
    assert.deepEqual(app.tabs, [])
})

test('explicit return selects the original tab at the cursor even when return on close is off', async () => {
    const { app, hostApp, config, add } = await fixture()
    config.store.appearance.returnDetachedTabsOnClose = false
    const other = add('other'), tab = add('original')
    document.querySelector = () => ({
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 38 }),
        closest: () => null,
        querySelectorAll: () => [{ getBoundingClientRect: () => ({ left: 0, right: 120 }) }],
    })
    let restores = 0
    app.releaseTab(tab, 'original', async () => { restores++; return true })
    hostApp.tabReturned$.next({ handoffId: 'original', point: { x: 22, y: 8 }, metadata: {
        tabTitle: 'updated', tabCustomTitle: 'renamed', tabPinned: false,
    } })
    hostApp.detachedSessionWindowClosed$.next('original')
    await flush()
    assert.deepEqual(app.tabs, [tab, other])
    assert.equal(app.activeTab, tab)
    assert.equal(tab.displayTitle, 'renamed')
    assert.equal(restores, 1)
})

test('returning a split restores its tab icon and color with the saved pane layout', async () => {
    const { app, hostApp, split } = await fixture()
    const tab = await split('left', 'right')
    const layout = tab.getHandoffLayout()
    app.releaseTab(tab, 'original', async () => true)
    document.querySelector = () => ({
        getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 38 }),
        closest: () => null,
        querySelectorAll: () => [{ getBoundingClientRect: () => ({ left: 0, right: 120 }) }],
    })
    hostApp.tabReturned$.next({ handoffId: 'original', point: { x: 22, y: 8 }, metadata: {
        tabTitle: 'split', tabCustomTitle: '', tabPinned: false,
        tabIcon: 'terminal', tabColor: '#123456',
        split: { layout, order: [0, 1], focused: 0, maximized: -1 },
    } })
    await flush()
    assert.equal(tab.icon, 'terminal')
    assert.equal(tab.color, '#123456')
    assert.equal(app.tabs.includes(tab), true)
})

test('transient pages preserve drafts without saving them and move only after acknowledgement', async () => {
    storage.tabsRecovery = '[]'
    const { app, hostApp, host, add, recovery } = await fixture(true)
    const page = add('settings', true)
    page.getHandoffToken = async () => ({ type: 'view', draft: 'unsaved changes' })
    page.getRecoveryToken = async () => null
    await recovery.saveTabs([page])
    assert.equal(storage.tabsRecovery, '[]')
    const target = { targetId: 6, point: { x: 22, y: 12 } }
    hostApp.openDetachedTab = async () => false
    assert.equal(await app.tearOffTab(page, undefined, target), false)
    assert.equal(app.activeTab, page)
    assert.equal(host.closed, 0)
    const destination = await fixture()
    const other = destination.add('keep')
    destination.recovery.recoverTab = async token => ({ type: other.constructor, inputs: {
        title: token.tabTitle, pinned: token.tabPinned, draft: token.draft, getHandoffToken: page.getHandoffToken,
    } })
    const channel = new MessageChannel()
    destination.hostApp.acceptDetachedTab = async () => channel.port2
    hostApp.openDetachedTab = async (launch, attach) => {
        assert.equal(launch.viewOnly, true)
        const acknowledged = attach(channel.port1)
        destination.hostApp.incomingDetachedTab$.next(launch)
        assert.equal(app.activeTab, page)
        await acknowledged
        assert.equal(destination.app.activeTab.draft, 'unsaved changes')
        assert.equal(destination.app.activeTab.pinned, true)
        assert.equal(destination.app.activeTab.title, 'settings')
        return true
    }
    assert.equal(await app.tearOffTab(page, undefined, target), true)
    assert.equal(host.closed, 1)
    assert.equal(destination.app.tabs.length, 2)
    assert.equal(app.detachedOwners.size, 0)
})
