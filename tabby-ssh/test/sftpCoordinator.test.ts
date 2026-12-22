import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SFTPCoordinator } from '../src/session/sftpCoordinator.ts'

const options = (coordinator: SFTPCoordinator, extra = {}) => ({ owner: {}, generation: coordinator.generation, ...extra })
const tick = () => new Promise(resolve => setImmediate(resolve))
const deferred = () => {
    let resolve: () => void = () => undefined
    const promise = new Promise<void>(r => { resolve = r })
    return { promise, resolve }
}

test('connection budgets are two transfers, one listing, three exec and thirty-two queued requests', async () => {
    const coordinator = new SFTPCoordinator()
    const active = await Promise.all([
        coordinator.acquire('transfer', options(coordinator)),
        coordinator.acquire('transfer', options(coordinator)),
        coordinator.acquire('listing', options(coordinator)),
        coordinator.acquire('exec', options(coordinator, { lane: 'metrics' })),
        coordinator.acquire('exec', options(coordinator, { lane: 'network' })),
        coordinator.acquire('exec', options(coordinator)),
    ])
    await assert.rejects(coordinator.acquire('exec', options(coordinator, { lane: 'control', queue: false })), { code: 'busy' })
    const queued = Array.from({ length: 32 }, () => coordinator.acquire('transfer', options(coordinator)))
    await assert.rejects(coordinator.acquire('transfer', options(coordinator)), { code: 'busy' })
    await assert.rejects(coordinator.acquire('listing', options(coordinator)), { code: 'busy' })
    await Promise.all(active.map(operation => operation.release()))
    for (const pending of queued) {
        await (await pending).release()
    }
})

test('periodic duplicates and a busy utility lane are skipped instead of growing the queue', async () => {
    const coordinator = new SFTPCoordinator(), owner = {}
    const operation = await coordinator.acquire('exec', options(coordinator, { owner, key: 'sample', lane: 'metrics' }))
    await assert.rejects(coordinator.acquire('exec', options(coordinator, { owner, key: 'sample' })), { code: 'busy' })
    await assert.rejects(coordinator.acquire('exec', options(coordinator, { lane: 'metrics', queue: false })), { code: 'busy' })
    const network = await coordinator.acquire('exec', options(coordinator, { lane: 'network', queue: false }))
    await operation.release()
    await network.release()
})

test('same destination paths are serialized across different owners', async () => {
    const coordinator = new SFTPCoordinator()
    const first = await coordinator.acquire('transfer', options(coordinator, { paths: ['/file'] }))
    let started = false
    const next = coordinator.acquire('transfer', options(coordinator, { paths: ['/file'] })).then(operation => {
        started = true
        return operation
    })
    await tick()
    assert.equal(started, false)
    await first.release()
    await (await next).release()
})

test('directory path locks cover child operations without matching sibling prefixes', async () => {
    const coordinator = new SFTPCoordinator()
    const directory = await coordinator.acquire('transfer', options(coordinator, { paths: ['/root/dir'] }))
    const child = coordinator.acquire('transfer', options(coordinator, { paths: ['/root/dir/file'] }))
    const sibling = await coordinator.acquire('transfer', options(coordinator, { paths: ['/root/dir-old/file'] }))
    await tick()
    await sibling.release()
    await directory.release()
    await (await child).release()
})

test('queued cancellation removes the request without starting it or consuming a slot', async () => {
    const coordinator = new SFTPCoordinator(), controller = new AbortController()
    const first = await coordinator.acquire('listing', options(coordinator))
    const queued = coordinator.acquire('listing', options(coordinator, { signal: controller.signal }))
    const rejected = assert.rejects(queued, { code: 'cancelled' })
    controller.abort()
    await rejected
    await first.release()
    await (await coordinator.acquire('listing', options(coordinator))).release()
})

test('owner cancellation waits for cleanup and leaves another owner running', async () => {
    const coordinator = new SFTPCoordinator(), owner = {}, close = deferred()
    const owned = await coordinator.acquire('transfer', options(coordinator, { owner }))
    const other = await coordinator.acquire('transfer', options(coordinator))
    let closeCalls = 0, cancelled = false
    owned.track(async () => { closeCalls++; await close.promise })
    const cancelling = coordinator.cancelOwner(owner).then(() => { cancelled = true })
    const releasing = owned.release()
    await tick()
    assert.equal(owned.signal.aborted, true)
    assert.equal(other.signal.aborted, false)
    assert.equal(closeCalls, 1)
    assert.equal(cancelled, false)
    close.resolve()
    await releasing
    await cancelling
    await assert.rejects(coordinator.acquire('transfer', options(coordinator, { owner })), { code: 'cancelled' })
    await other.release()
})

test('invalidation rejects stale generations and waits for late handles and native work', async () => {
    const coordinator = new SFTPCoordinator(), native = deferred(), close = deferred()
    let closed = false, settled = false
    const running = coordinator.run('transfer', options(coordinator), async operation => {
        await native.promise
        operation.track(async () => { await close.promise; closed = true })
    })
    await tick()
    const rejected = assert.rejects(running, { code: 'stale' })
    const invalidating = coordinator.invalidate().then(() => { settled = true })
    assert.equal(coordinator.generation, 1)
    await assert.rejects(coordinator.acquire('transfer', options(coordinator)), { code: 'stale' })
    native.resolve()
    await tick()
    assert.equal(settled, false)
    close.resolve()
    await rejected
    await invalidating
    assert.equal(closed, true)
    await assert.rejects(coordinator.acquire('transfer', { owner: {}, generation: 0 }), { code: 'stale' })
    await (await coordinator.acquire('transfer', options(coordinator))).release()
})

test('whenReady observes invalidation started while it awaited an initially empty barrier', async () => {
    const coordinator = new SFTPCoordinator(), cleanup = deferred()
    const operation = await coordinator.acquire('transfer', options(coordinator))
    operation.track(() => cleanup.promise)
    operation.signal.addEventListener('abort', () => { void operation.release() }, { once: true })
    let ready = false
    const waiting = coordinator.whenReady().then(() => { ready = true })
    const invalidating = coordinator.invalidate()
    await tick()
    assert.equal(ready, false)
    cleanup.resolve()
    await invalidating
    await waiting
    assert.equal(ready, true)
})

test('deadline cancellation closes resources and is distinguished from explicit cancellation', async () => {
    const coordinator = new SFTPCoordinator()
    const operation = await coordinator.acquire('transfer', options(coordinator, { deadline: Date.now() + 10 }))
    let closed = false
    operation.track(async () => { closed = true })
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.throws(() => operation.check(), { code: 'deadline' })
    await operation.release()
    assert.equal(closed, true)
    await assert.rejects(coordinator.acquire('transfer', options(coordinator, { deadline: NaN })), { code: 'deadline' })
})

test('deadlines longer than the Node timer limit are rescheduled until their absolute time', async t => {
    const maxDelay = 0x7fffffff
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
    const coordinator = new SFTPCoordinator()
    const operation = await coordinator.acquire('transfer', options(coordinator, { deadline: maxDelay + 1500 }))
    t.mock.timers.tick(maxDelay)
    assert.doesNotThrow(() => operation.check())
    t.mock.timers.tick(1499)
    assert.doesNotThrow(() => operation.check())
    t.mock.timers.tick(1)
    assert.throws(() => operation.check(), { code: 'deadline' })
    await operation.release()
})

test('release drains resources registered by late native opens', async () => {
    const coordinator = new SFTPCoordinator(), closing = deferred()
    const operation = await coordinator.acquire('transfer', options(coordinator))
    operation.track(async () => { await closing.promise })
    let lateClosed = false
    const releasing = operation.release()
    await tick()
    const lateCleanup = operation.track(async () => { lateClosed = true })
    closing.resolve()
    await releasing
    await lateCleanup()
    assert.equal(lateClosed, true)
})

test('cleanup failure is reported and prevents reuse of the uncertain connection', async () => {
    const coordinator = new SFTPCoordinator()
    const operation = await coordinator.acquire('transfer', options(coordinator))
    operation.track(async () => { throw new Error('shutdown failed') })
    const running = await coordinator.acquire('transfer', options(coordinator))
    const queued = assert.rejects(coordinator.acquire('transfer', options(coordinator)), { code: 'stale' })
    await assert.rejects(operation.release(), /shutdown failed/)
    await queued
    assert.equal(running.signal.aborted, true)
    await running.release()
    await assert.rejects(coordinator.invalidate(), /new SSH connection is required/)
    await assert.rejects(coordinator.whenReady(), { code: 'stale' })
    await assert.rejects(coordinator.acquire('transfer', options(coordinator)), { code: 'stale' })
})
