import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { Subject, Subscription } from 'rxjs'
import ts from 'typescript'
import type { SFTPPanelComponent } from '../src/components/sftpPanel.component'
import type { SFTPFile } from '../src/session/sftp'
import { SFTPOperationError } from '../src/session/sftpCoordinator'
import { PreviewError, previewFollowSeconds, supportsTextPreview } from '../src/session/sftpPreview'

const source = readFileSync(new URL('../src/components/sftpPanel.component.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true,
} })
const componentModule: { exports: { SFTPPanelComponent?: typeof SFTPPanelComponent } } = { exports: {} }
const decorator = () => () => undefined
const require = createRequire(import.meta.url)
// Exercise the real polling component with Angular decorators, the host view, and SFTP replaced at the boundaries.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
new Function('require', 'module', 'exports', outputText)((name: string) => {
    switch (name) {
        case '@angular/core': return {
            Component: decorator, Input: decorator, Output: decorator, HostListener: decorator,
            Inject: decorator, forwardRef: (factory: unknown) => factory,
            EventEmitter: class {
                emit (): void { return undefined }
                next (): void { return undefined }
            },
        }
        case 'rxjs': return { Subscription }
        case 'russh': return { OPEN_READ: 1 }
        case '../session/sftpPreview': return { PreviewError, previewFollowSeconds, supportsTextPreview }
        case '../session/sftpCoordinator': return { SFTPOperationError }
        case './sshTab.component':
        case './sftpCreateDirectoryModal.component':
        case './sftpPreviewModal.component':
        case 'tabby-core': return {}
        default: return require(name)
    }
}, componentModule, componentModule.exports)

const drain = () => new Promise<void>(resolve => setImmediate(resolve))
const item = (name: string, parent = '/') : SFTPFile => ({
    name, fullPath: `${parent.replace(/\/$/, '')}/${name}`, size: 5, mode: 0o100644,
    modified: new Date(0), isDirectory: false, isRegularFile: true, isSymlink: false,
})

function createPanel () {
    const closed$ = new Subject<void>()
    const errors: string[] = []
    const calls: { path: string, signal: AbortSignal, queue: boolean, resolve: (files: SFTPFile[]) => void, reject: (error: Error) => void }[] = []
    const sftp = {
        coordinator: { generation: 1 }, owner: {}, closed$,
        close: async () => { closed$.next() },
        readdir: (path: string, { signal, queue }: { signal: AbortSignal, queue: boolean }) => new Promise<SFTPFile[]>((resolve, reject) => {
            calls.push({ path, signal, queue, resolve, reject })
        }),
    }
    const session = { openSFTP: async () => sftp }
    const split = { parent: null }
    const tab = { parent: split, sshSession: session }
    const otherTab = { parent: null, sshSession: session }
    const app = { activeTab: split as typeof split|typeof otherTab, activeTabChange$: new Subject<void>() }
    const frames: (() => void)[] = []
    const body = { scrollTop: 79 }
    const document = { hidden: false, defaultView: { requestAnimationFrame: (cb: () => void) => frames.push(cb) } }
    const host = { nativeElement: { ownerDocument: document, querySelector: () => body } }
    const config = { store: { ssh: {} }, changed$: new Subject<void>() }
    const notifications = { error: (message: string) => errors.push(message) }
    const panel = new componentModule.exports.SFTPPanelComponent!({} as never, notifications as never, {} as never, {} as never,
        config as never, app as never, host as never, {} as never, tab as never)
    panel.session = session as never
    const init = panel.ngOnInit()
    return { panel, init, calls, errors, app, tab, otherTab, split, frames, body }
}

test('visible split-pane polling retains filters and scroll, and coalesces manual refreshes', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { panel, init, calls, frames, body } = createPanel()
    t.after(() => panel.ngOnDestroy())
    await drain()
    assert.equal(calls.length, 1)
    calls[0].resolve([item('keep.log'), item('ignore.txt')])
    await init
    frames.shift()?.()
    panel.showFilter = true
    panel.filterText = '.log'
    panel.onFilterChange()
    panel.setAutoRefresh(true)

    t.mock.timers.tick(4999)
    assert.equal(calls.length, 1)
    t.mock.timers.tick(1)
    await drain()
    assert.equal(calls.length, 2)
    assert.equal(calls[1].queue, false)
    panel.refreshDirectory()
    panel.refreshDirectory()
    t.mock.timers.tick(5000)
    assert.equal(calls.length, 2)
    calls[1].resolve([item('new.log'), item('ignore.txt'), item('keep.log')])
    await drain()
    assert.equal(panel.filterText, '.log')
    assert.deepEqual(panel.filteredFileList.map(f => f.name), ['keep.log', 'new.log'])
    body.scrollTop = 34
    assert.equal(frames.length, 1)
    frames.shift()?.()
    assert.equal(body.scrollTop, 79)
    t.mock.timers.tick(100)
    await drain()
    assert.equal(calls.length, 3)
    assert.equal(calls[2].queue, true)
    calls[2].resolve([])
    await drain()
})

test('switching to another tab sharing the SSH connection aborts work without launching a queued refresh', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { panel, init, calls, app, otherTab, split, frames, body } = createPanel()
    t.after(() => panel.ngOnDestroy())
    await drain()
    calls[0].resolve([item('kept.txt')])
    await init
    frames.shift()?.()
    panel.setAutoRefresh(true)
    t.mock.timers.tick(5000)
    await drain()
    panel.refreshDirectory()
    app.activeTab = otherTab
    app.activeTabChange$.next()
    assert.equal(calls[1].signal.aborted, true)
    calls[1].resolve([item('hidden.txt')])
    await drain()
    t.mock.timers.tick(60_000)
    assert.equal(calls.length, 2)
    assert.equal(panel.fileList?.[0].name, 'kept.txt')

    app.activeTab = split
    app.activeTabChange$.next()
    t.mock.timers.tick(100)
    await drain()
    calls[2].resolve([item('shown.txt')])
    await drain()
    const navigation = panel.navigate('/next')
    await drain()
    body.scrollTop = 25
    assert.equal(frames.length, 1)
    frames.shift()?.()
    assert.equal(body.scrollTop, 25, 'a completed refresh must not restore scroll after navigation')
    assert.equal(calls[3].path, '/next')
    calls[3].resolve([item('next.txt', '/next')])
    await navigation
})

test('uploads completed while hidden dirty the listing for the next visible transition', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { panel, init, calls, app, otherTab, split } = createPanel()
    t.after(() => panel.ngOnDestroy())
    await drain()
    calls[0].resolve([])
    await init
    const sftp = panel.sftp as unknown as { upload: (path: string) => Promise<void> }
    sftp.upload = async () => undefined
    app.activeTab = otherTab
    app.activeTabChange$.next()
    await panel.uploadOne({ getName: () => 'new.txt' } as never)
    assert.equal(calls.length, 1)

    app.activeTab = split
    app.activeTabChange$.next()
    assert.equal(calls.length, 1)
    t.mock.timers.tick(100)
    await drain()
    assert.equal(calls.length, 2)
    assert.equal(calls[1].path, '/')
    calls[1].resolve([item('new.txt')])
    await drain()
    assert.deepEqual(panel.fileList?.map(file => file.name), ['new.txt'])
})

test('manual listing failures notify, while automatic polling failures stay quiet', async t => {
    const { panel, init, calls, errors } = createPanel()
    t.after(() => panel.ngOnDestroy())
    await drain()
    calls[0].reject(new Error('permission denied'))
    await init
    assert.deepEqual(errors, ['permission denied'])

    const polling = (panel as unknown as { readDirectory: (automatic: boolean) => Promise<void> }).readDirectory(true)
    await drain()
    calls[1].reject(new Error('temporary polling failure'))
    await polling
    assert.deepEqual(errors, ['permission denied'])
})

test('download button failures are reported instead of escaping as rejected promises', async t => {
    const { panel, init, calls, errors } = createPanel()
    t.after(() => panel.ngOnDestroy())
    await drain()
    calls[0].resolve([])
    await init
    panel.downloadItem = async () => { throw new Error('download failed') }
    await panel.downloadFromButton(item('failed.txt'))
    assert.deepEqual(errors, ['download failed'])
})

test('disconnected rows do not build or open a context menu', async t => {
    const { panel, init, calls } = createPanel()
    t.after(() => panel.ngOnDestroy())
    await drain()
    calls[0].resolve([item('old.txt')])
    await init
    panel.disconnected = true
    let prevented = false
    await panel.showContextMenu(item('old.txt'), { preventDefault: () => { prevented = true } } as never)
    assert.equal(prevented, true)
})

test('double-clicking a directory opens it and the up action returns to its parent', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { panel, init, calls } = createPanel()
    t.after(() => panel.ngOnDestroy())
    await drain()
    calls[0].resolve([])
    await init

    const directory = { ...item('child'), fullPath: '/child', isDirectory: true }
    panel.handleItemDoubleClick(directory, { preventDefault: () => undefined, stopPropagation: () => undefined } as never)
    await drain()
    assert.equal(calls[1].path, '/child')
    calls[1].resolve([])
    await drain()

    panel.goUp()
    t.mock.timers.tick(100)
    await drain()
    assert.equal(calls[2].path, '/')
    calls[2].resolve([])
})

test('text edit eligibility matches the preview loader supported extensions', () => {
    const panel = Object.create(componentModule.exports.SFTPPanelComponent!.prototype) as SFTPPanelComponent
    const isEditable = (panel as unknown as { isEditableTextFile: (file: SFTPFile) => boolean }).isEditableTextFile.bind(panel)
    const supported = ['plain', 'notes.txt', 'events.log', 'readme.md', 'table.csv', 'data.tsv', 'settings.ini',
        'service.conf', 'service.cfg', 'deploy.yaml', 'deploy.yml', 'package.json', 'events.jsonl', 'config.toml']
    const unsupported = ['app.js', 'script.py', 'index.html', 'style.css', 'image.png', 'archive.zip']

    for (const name of supported) {
        assert.equal(isEditable(item(name)), true, `${name} should be editable`)
        assert.equal(supportsTextPreview(name), true, `${name} should be previewable`)
    }
    for (const name of unsupported) {
        assert.equal(isEditable(item(name)), false, `${name} should not open the editor`)
        assert.equal(supportsTextPreview(name), false, `${name} is not supported by text preview`)
    }
    assert.equal(isEditable({ ...item('directory.txt'), isDirectory: true }), false)
    assert.equal(isEditable({ ...item('link.txt'), isSymlink: true }), false)
})

test('switching workspace views stops file polling and returning refreshes the listing', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { panel, init, calls } = createPanel()
    t.after(() => panel.ngOnDestroy())
    await drain()
    calls[0].resolve([])
    await init

    panel.setView('monitor')
    assert.equal((panel as unknown as { visible: boolean }).visible, false)
    panel.refreshDirectory()
    t.mock.timers.tick(100)
    assert.equal(calls.length, 1)

    panel.setView('files')
    t.mock.timers.tick(100)
    await drain()
    assert.equal(calls.length, 2)
    calls[1].resolve([])
})
