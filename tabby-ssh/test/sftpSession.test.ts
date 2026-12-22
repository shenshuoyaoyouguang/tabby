import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import ts from 'typescript'
import { SFTPCoordinator } from '../src/session/sftpCoordinator.ts'
import * as publication from '../src/session/sftpPublish.ts'

const require = createRequire(import.meta.url)
const { ReplaySubject, Subject } = require('rxjs')
const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined }
const injector = { get: () => ({ create: () => logger }) }
const tick = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => {
    let resolve: () => void = () => undefined
    const promise = new Promise<void>(r => { resolve = r })
    return { promise, resolve }
}

// Match existing session tests: transpile Angular/native imports and fake only their boundaries.
function load (file: string, dependencies: Record<string, any>) {
    const compiled = ts.transpileModule(readFileSync(new URL(file, import.meta.url), 'utf8'), { compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true,
    } }).outputText
    const module = { exports: {} as any }
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    new Function('require', 'module', 'exports', compiled)((name: string) => {
        if (name in dependencies) { return dependencies[name] }
        if (['rxjs', 'crypto', 'path'].includes(name)) { return require(name) }
        return {}
    }, module, module.exports)
    return module.exports
}

function rig () {
    const initialized = deferred()
    const sftp = {
        closed$: new Subject(),
        readDirectory: async () => [],
        stat: async () => ({ type: 0, size: 0 }),
        close: async () => { sftp.closed$.next() },
        open: async () => ({
            read: async () => new Uint8Array(),
            writeAll: async () => undefined,
            shutdown: async () => undefined,
        }),
    }
    const channel = {
        closed$: new Subject(),
        requestExec: async (_command: string) => undefined,
        close: async () => { channel.closed$.next() },
    }
    class AuthenticatedSSHClient {
        opens = 0
        activations = 0
        async openSessionChannel () { this.opens++; return {} }
        async activateSFTP () { this.activations++; await initialized.promise; return sftp }
        async activateChannel () { return channel }
        async disconnect () { initialized.resolve(); sftp.closed$.next() }
    }
    const native = { AuthenticatedSSHClient, SFTPFileType: { Directory: 0, File: 1, Symlink: 2 }, OPEN_READ: 1, OPEN_WRITE: 2, OPEN_CREATE: 8 }
    const { SFTPSession } = load('../src/session/sftp.ts', {
        russh: native, './sftpPublish': publication, './sftpCoordinator': { SFTPCoordinator },
    })
    const { SSHSession } = load('../src/session/ssh.ts', {
        russh: native, './sftp': { SFTPSession }, './sftpCoordinator': { SFTPCoordinator },
    })
    const session = new SSHSession(injector, { options: { host: 'test.invalid', port: 22 } })
    const client = new AuthenticatedSSHClient()
    session.ssh = client
    return { session, client, initialized, sftp, channel }
}

test('directory entries map russh v3 type values without a runtime enum export', async () => {
    const { session, initialized, sftp } = rig()
    initialized.resolve()
    sftp.readDirectory = async () => [
        { name: 'folder', metadata: { type: 0, size: 0 } },
        { name: 'link', metadata: { type: 2, size: 0 } },
        { name: 'file', metadata: { type: 1, size: 3 } },
    ] as any
    const wrapper = await session.openSFTP()
    assert.deepEqual((await wrapper.readdir('/root')).map(item => [item.name, item.isDirectory, item.isRegularFile, item.isSymlink]), [
        ['folder', true, false, false], ['link', false, false, true], ['file', false, true, false],
    ])
    await wrapper.close()
    await session.destroy()
})

test('concurrent SSH openSFTP calls share initialization and one connection coordinator', async () => {
    const { session, client, initialized } = rig()
    const first = session.openSFTP(), second = session.openSFTP()
    await tick()
    assert.equal(client.opens, 1)
    assert.equal(client.activations, 1)
    initialized.resolve()
    const [a, b] = await Promise.all([first, second])
    assert.notEqual(a, b)
    assert.equal(a.coordinator, b.coordinator)
    assert.notEqual(a.owner, b.owner)
    assert.deepEqual(a.publishCapabilities, { exclusiveCreate: false, atomicNoReplaceRename: false, conditionalReplace: false })
    await a.close()
    await b.close()
    await session.destroy()
})

test('listing operations hold their requested path against transfers from another wrapper', async () => {
    const { session, initialized, sftp } = rig()
    initialized.resolve()
    const listing = await session.openSFTP(), transfer = await session.openSFTP()
    const cases = [
        { method: 'readdir', nativeMethod: 'readDirectory', result: [] },
        { method: 'readlink', nativeMethod: 'readlink', result: 'target' },
        { method: 'stat', nativeMethod: 'stat', result: { type: 0, size: 1 } },
    ]
    for (const item of cases) {
        const native = deferred()
        let listingStarted = false, transferStarted = false
        ;(sftp as any)[item.nativeMethod] = async () => {
            listingStarted = true
            await native.promise
            return item.result
        }
        sftp.open = async () => {
            transferStarted = true
            return { read: async () => new Uint8Array(), writeAll: async () => undefined, shutdown: async () => undefined }
        }
        const runningListing = (listing as any)[item.method]('/shared')
        await tick()
        assert.equal(listingStarted, true)
        const runningTransfer = transfer.open('/shared', 1)
        await tick()
        assert.equal(transferStarted, false)
        native.resolve()
        await runningListing
        await (await runningTransfer).close()
        assert.equal(transferStarted, true)
    }
    await listing.close()
    await transfer.close()
    await session.destroy()
})

test('an immediate buffered SFTP close rejects stale wrappers and allows a new generation', async () => {
    const { session, client, initialized, sftp } = rig()
    initialized.resolve()
    sftp.closed$ = new ReplaySubject(1)
    sftp.closed$.next()
    await assert.rejects(session.openSFTP(), /stale/)
    assert.equal(session.sftpCoordinator.generation, 1)
    sftp.closed$ = new Subject()
    const wrapper = await session.openSFTP()
    await wrapper.readdir('/')
    assert.equal(client.activations, 2)
    await session.destroy()
})

test('unknown production capability leaves an existing destination untouched', async () => {
    const { session, initialized, sftp } = rig()
    initialized.resolve()
    const wrapper = await session.openSFTP()
    const files = new Map([['/file', [9, 8]]])
    let calls = 0
    const native = Object.assign(sftp, {
        open: async () => { calls++; throw new Error('unexpected open') },
        rename: async () => { calls++; files.set('/file', [0]) },
        removeFile: async (path: string) => { calls++; files.delete(path) },
    })
    native.stat = async () => { calls++; return { type: 0, size: 2 } }
    async function * input () { calls++; yield new Uint8Array([1]) }
    await assert.rejects(wrapper.publishNewFile('/file', input()), { code: 'unsupported' })
    assert.deepEqual([...files], [['/file', [9, 8]]])
    assert.equal(calls, 0)
    await session.destroy()
})

test('wrappers share transfer budgets and wrapper closure closes only its owned handles', async () => {
    const { session, initialized, sftp } = rig()
    initialized.resolve()
    const a = await session.openSFTP(), b = await session.openSFTP()
    let opens = 0, closes = 0
    sftp.open = async () => {
        opens++
        return { read: async () => new Uint8Array(), writeAll: async () => undefined, shutdown: async () => { closes++ } }
    }
    const first = await a.open('/a', 1), other = await b.open('/b', 1)
    const waiting = b.open('/c', 1)
    await tick()
    assert.equal(opens, 2)
    await a.close()
    const third = await waiting
    assert.equal(opens, 3)
    assert.equal(closes, 1)
    await assert.rejects(first.read(), { code: 'cancelled' })
    await assert.rejects(a.readdir('/', { owner: {}, generation: b.coordinator.generation }), { code: 'cancelled' })
    assert.equal((await other.read()).length, 0)
    await other.close()
    await third.close()
    await b.close()
    assert.equal(closes, 3)
    await session.destroy()
})

test('owner cancellation closes the handle but holds its slot until pending native I/O settles', async () => {
    const { session, initialized, sftp } = rig()
    initialized.resolve()
    const a = await session.openSFTP(), b = await session.openSFTP()
    const nativeRead = deferred()
    let shutdown = false, ownerClosed = false
    const originalOpen = sftp.open
    sftp.open = async () => ({
        ...(await originalOpen()),
        read: async () => { await nativeRead.promise; return new Uint8Array([1]) },
        shutdown: async () => { shutdown = true },
    })
    const first = await a.open('/file', 1)
    const staleRead = assert.rejects(first.read(), { code: 'cancelled' })
    const occupied = await b.open('/other', 1)
    const closing = a.close().then(() => { ownerClosed = true })
    await tick()
    assert.equal(shutdown, true)
    assert.equal(ownerClosed, false)
    await assert.rejects(b.open('/pending', 1, { queue: false }), { code: 'busy' })
    nativeRead.resolve()
    await staleRead
    await closing
    await (await b.open('/pending', 1, { queue: false })).close()
    await occupied.close()
    await session.destroy()
})

test('failed downloads await handle shutdown before cancelling the transfer', async () => {
    const { session, initialized, sftp } = rig()
    initialized.resolve()
    const wrapper = await session.openSFTP(), closing = deferred()
    let cancelled = false, closeStarted = false
    sftp.open = async () => ({
        read: async () => { throw new Error('read failed') },
        writeAll: async () => undefined,
        shutdown: async () => { closeStarted = true; await closing.promise },
    })
    const transfer = {
        isCancelled: () => false, write: async () => undefined, close: () => undefined,
        setStatus: () => undefined, cancel: () => { cancelled = true },
    }
    const downloading = wrapper.download('/file', transfer)
    const rejected = assert.rejects(downloading, /read failed/)
    await tick()
    assert.equal(closeStarted, true)
    assert.equal(cancelled, false)
    closing.resolve()
    await rejected
    assert.equal(cancelled, true)
    await wrapper.close()
    await session.destroy()
})

test('successful downloads also await handle close before reporting completion', async () => {
    const { session, initialized, sftp } = rig()
    initialized.resolve()
    const wrapper = await session.openSFTP(), closing = deferred()
    let complete = false
    sftp.open = async () => ({
        read: async () => new Uint8Array(), writeAll: async () => undefined,
        shutdown: async () => { await closing.promise },
    })
    const downloading = wrapper.download('/file', {
        isCancelled: () => false, write: async () => undefined, close: () => { complete = true },
        setStatus: () => undefined, cancel: () => undefined,
    })
    await tick()
    assert.equal(complete, false)
    closing.resolve()
    await downloading
    assert.equal(complete, true)
    await wrapper.close()
    await session.destroy()
})

test('uploads and downloads use a transfer deadline longer than the queue default', async () => {
    const { session, initialized, sftp } = rig()
    initialized.resolve()
    Object.assign(sftp, { rename: async () => undefined })
    const wrapper = await session.openSFTP()
    const deadlines: number[] = []
    const acquire = wrapper.coordinator.acquire.bind(wrapper.coordinator)
    wrapper.coordinator.acquire = async (kind, options) => {
        if (kind === 'transfer') { deadlines.push(options.deadline ?? 0) }
        return acquire(kind, options)
    }
    const before = Date.now()
    await wrapper.download('/download', {
        isCancelled: () => false, write: async () => undefined, close: () => undefined,
        setStatus: () => undefined, cancel: () => undefined,
    })
    await wrapper.upload('/upload', {
        isCancelled: () => false, read: async () => new Uint8Array(), close: () => undefined,
        setStatus: () => undefined, cancel: () => undefined,
    })
    assert.equal(deadlines.length, 2)
    assert.ok(deadlines.every(deadline => deadline - before > 23 * 60 * 60 * 1000))
    await wrapper.close()
    await session.destroy()
})

test('cancellation stops the upload fallback before it inspects or removes remote files', async () => {
    const { session, initialized, sftp } = rig()
    initialized.resolve()
    const controller = new AbortController()
    let renameCalls = 0, statCalls = 0, listingCalls = 0, removeCalls = 0
    Object.assign(sftp, {
        rename: async () => {
            renameCalls++
            controller.abort()
            throw new Error('rename failed')
        },
        stat: async () => { statCalls++; return { type: 0, size: 1 } },
        readDirectory: async () => { listingCalls++; return [] },
        removeFile: async () => { removeCalls++ },
    })
    const wrapper = await session.openSFTP()
    await assert.rejects(wrapper.upload('/target', {
        isCancelled: () => false, read: async () => new Uint8Array(), close: () => undefined,
        setStatus: () => undefined, cancel: () => undefined,
    }, { signal: controller.signal }), { code: 'cancelled' })
    assert.equal(renameCalls, 1)
    assert.equal(statCalls, 0)
    assert.equal(listingCalls, 0)
    assert.equal(removeCalls, 0)
    await wrapper.close()
    await session.destroy()
})

test('destroy waits for late SFTP initialization and rejects the stale wrappers', async () => {
    const { session, client, sftp } = rig()
    let closes = 0
    sftp.close = async () => { closes++; sftp.closed$.next() }
    const opening = session.openSFTP()
    const rejected = assert.rejects(opening, /stale|destroy/)
    await tick()
    const firstDestroy = session.destroy(), secondDestroy = session.destroy()
    assert.equal(firstDestroy, secondDestroy)
    await firstDestroy
    await rejected
    assert.equal(client.activations, 1)
    assert.equal(closes, 1)
    await assert.rejects(session.openSFTP(), /destruction/)
})

test('destroy closes and awaits utility channels and SFTP handles from the old generation', async () => {
    const { session, initialized, sftp, channel } = rig()
    initialized.resolve()
    const wrapper = await session.openSFTP(), closing = deferred()
    let fileClosed = false, execClosed = false, destroyed = false
    sftp.open = async () => ({
        read: async () => new Uint8Array(), writeAll: async () => undefined,
        shutdown: async () => { await closing.promise; fileClosed = true },
    })
    channel.close = async () => { await closing.promise; execClosed = true; channel.closed$.next() }
    const file = await wrapper.open('/file', 1)
    await session.openExecChannel('true')
    const destroying = session.destroy().then(() => { destroyed = true })
    await tick()
    assert.equal(destroyed, false)
    closing.resolve()
    await destroying
    assert.equal(fileClosed, true)
    assert.equal(execClosed, true)
    await assert.rejects(file.read(), { code: 'stale' })
    assert.equal(session.sftpCoordinator.generation, 1)
})

test('utility abort and coordinator cleanup share one native channel close', async () => {
    const { session, channel } = rig()
    const controller = new AbortController()
    let closes = 0
    channel.close = async () => { closes++; channel.closed$.next() }
    const operation = await session.openExecChannel('true', {
        owner: {}, generation: session.sftpCoordinator.generation, signal: controller.signal,
    })
    controller.abort()
    await Promise.resolve()
    await operation.close()
    await (session.sftpCoordinator as any).invalidate()
    assert.equal(closes, 1)
    await session.destroy()
})

test('exec close is replayed to the caller when a fast command closes during startup', async () => {
    const { session, channel } = rig()
    const nativeClosed = channel.closed$
    let handedOff = false, requested = false, closeCalls = 0
    channel.requestExec = async () => { requested = true; assert.equal(handedOff, true); nativeClosed.next() }
    channel.close = async () => { closeCalls++ }
    const opened = await session.openExecChannel('true', { owner: {}, generation: 0, onChannel: owned => {
        handedOff = owned !== channel && typeof owned.close === 'function'
    } })
    assert.equal(requested, true)
    assert.equal(handedOff, true)
    let events = 0
    opened.closed$.subscribe(() => { events++ })
    assert.equal(events, 1)
    await session.destroy()
    assert.equal(closeCalls, 0)
})

test('cancellation after late channel activation invokes the ownership hook before close', async () => {
    const { session, client, channel } = rig()
    const activation = deferred(), controller = new AbortController()
    let handedOff = false, requests = 0, closes = 0
    client.activateChannel = async () => { await activation.promise; return channel }
    channel.requestExec = async () => { requests++ }
    channel.close = async () => { closes++; channel.closed$.next() }
    const opening = assert.rejects(session.openExecChannel('true', {
        owner: {}, generation: session.sftpCoordinator.generation, signal: controller.signal,
        onChannel: () => { handedOff = true },
    }), { code: 'cancelled' })
    await tick()
    controller.abort()
    activation.resolve()
    await opening
    assert.equal(handedOff, true)
    assert.equal(requests, 0)
    assert.equal(closes, 1)
    await session.destroy()
})

test('an aborted exec closes its channel yet does not release its lane before startup settles', async () => {
    const { session, channel } = rig()
    const request = deferred(), controller = new AbortController()
    let closeCount = 0, pending = false
    channel.requestExec = async () => { pending = true; await request.promise }
    channel.close = async () => { closeCount++; channel.closed$.next() }
    const options = { owner: {}, generation: session.sftpCoordinator.generation, signal: controller.signal }
    const started = assert.rejects(session.openExecChannel('true', options), { code: 'cancelled' })
    await tick()
    assert.equal(pending, true)
    controller.abort()
    await tick()
    assert.equal(closeCount, 1)
    await assert.rejects(session.openExecChannel('true', { ...options, signal: undefined, queue: false }), { code: 'busy' })
    request.resolve()
    await started
    await session.destroy()
    assert.equal(closeCount, 1)
})

test('failed exec initialization releases its channel and utility budget', async () => {
    const { session, initialized, channel } = rig()
    initialized.resolve()
    let closes = 0
    channel.requestExec = async () => { throw new Error('exec denied') }
    channel.close = async () => { closes++; channel.closed$.next() }
    for (let i = 0; i < 4; i++) {
        await assert.rejects(session.openExecChannel('true'), /exec denied/)
    }
    assert.equal(closes, 4)
    await session.destroy()
})
