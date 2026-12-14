import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises'
import * as rx from 'rxjs'
import ts from 'typescript'

// Load the real tab classes together without bootstrapping Angular or the renderer.
const storage = {}
const bindings = { CommandProvider: class {}, CommandLocation: {}, Platform: {}, TAB_COLORS: [] }
const decorators = new Proxy({}, { get: () => () => () => {} })
function load (file) {
    const source = readFileSync(new URL(`../src/${file}.ts`, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, experimentalDecorators: true },
    })
    const resolve = name => name === 'rxjs' ? rx : name.startsWith('@angular/') ? decorators : bindings
    const exports = {}
    new Function('exports', 'require', 'window', 'setInterval', outputText)(exports, resolve, { localStorage: storage }, () => {})
    Object.assign(bindings, exports)
    return exports
}
load('api/tabRecovery')
load('components/base.component')
const { BaseTabComponent } = load('components/baseTab.component')
const { SplitTabComponent, SplitTabRecoveryProvider } = load('components/splitTab.component')
const { TabRecoveryService } = load('services/tabRecovery.service')
const { AppService } = load('services/app.service')
const { AppRootComponent } = load('components/appRoot.component')
const { CoreCommandProvider } = load('commands')

async function fixture (main = false) {
    const config = { store: { appearance: {}, terminal: {}, recoverTabs: true }, ready$: rx.of(), enabledServices: x => x }
    const bootstrap = { isMainWindow: main }
    const host = { windowFocused$: rx.NEVER, becameMainWindow$: new rx.Subject(), setTitle () {}, closed: 0, close () { this.closed++ } }
    const injector = { get: () => config }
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
        { applicableTo: token => token.type === 'pane', recover: () => ({ type: Pane }) },
    ], config, { create: () => console })
    const create = ({ type, inputs }) => Object.assign(type === SplitTabComponent
        ? new SplitTabComponent({ hotkey$: rx.NEVER }, { create }, recovery, app, injector)
        : new Pane(), inputs)
    const app = new AppService(config, {}, host, recovery, { create }, null, null, bootstrap)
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
    return { app, host, bootstrap, recovery, config, add, split, run }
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
    AppRootComponent.prototype.onTabsReordered.call({ app }, { item: { data: pane }, currentIndex: 0 })
    const target = pane.parent
    assert.deepEqual(app.tabs, [pinned, target, other, source])
    await target.ngAfterViewInit()
    await flush()
    pane.element.dispatchEvent(new Event('click'))
    assert.equal(source.getFocusedTab(), remaining)
    assert.equal(target.getFocusedTab(), pane)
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

test('dragging the only pane reorders the original tab without closing or losing its metadata', async () => {
    const { app, add, split, host, config } = await fixture()
    config.store.appearance.lastTabClosesWindow = true
    const other = add('other')
    const owner = await split('one')
    owner.setCustomTitle('original')
    const [pane] = owner.getAllTabs()
    AppRootComponent.prototype.onTabsReordered.call({ app }, { item: { data: pane }, currentIndex: 0 })
    assert.deepEqual(app.tabs, [owner, other])
    assert.equal(owner.customTitle, 'original')
    assert.equal(host.closed, 0)
})
