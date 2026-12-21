import assert from 'node:assert/strict'
import { once } from 'node:events'
import { describe, it } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { MessageChannel } from 'node:worker_threads'
import { BaseSession } from '../src/session.ts'
import { DetachedTerminalSession, prepareHandoff } from '../src/api/detachedSession.ts'
import { createSessionHandoffPort } from '../../tabby-core/src/api/hostApp.ts'

const logger = console as any

class TestSession extends BaseSession {
    writes: Buffer[] = []
    sizes: [number, number][] = []
    constructor () { super(logger); this.open = true; this.releaseInitialDataBuffer() }
    start (): Promise<void> { return Promise.resolve() }
    resize (columns: number, rows: number): void { this.sizes.push([columns, rows]) }
    write (data: Buffer): void { this.writes.push(data) }
    kill (): void { void this.destroy() }
    gracefullyKillProcess (): Promise<void> { return Promise.resolve() }
    supportsWorkingDirectory (): boolean { return true }
    getWorkingDirectory (): Promise<string|null> { return Promise.resolve('/tmp') }
    getChildProcesses () { return Promise.resolve([{ pid: 42, ppid: 1, command: 'vim' }]) }
    emit (data: string): void { this.emitOutput(Buffer.from(data)) }
}

describe('cross-window terminal handoff', () => {
    it('buffers the first session message until a split pane attaches its listener', async t => {
        const { port1, port2 } = new MessageChannel()
        t.after(() => { port1.close(); port2.close() })
        port1.on('message', message => {
            if (message.message?.type === 'close') {
                port1.postMessage({ sessionId: message.sessionId, message: { type: 'closed' } })
            }
        })
        const panePort = createSessionHandoffPort(port2 as unknown as MessagePort, 'pane')
        port1.postMessage({ sessionId: 'pane', message: { type: 'state', state: 'early state' } })
        await new Promise(resolve => setImmediate(resolve))

        const view = new DetachedTerminalSession(logger, panePort)
        assert.equal(await view.waitForState(), 'early state')
        await view.destroy()
        port1.close()
    })

    it('keeps one live session, state and ordered I/O through attach and close', async t => {
        const owner = new TestSession()
        owner.emit('before snapshot')
        let released = false
        let closed = 0
        const handoffPromise = prepareHandoff(owner, async () => {
            await new Promise(resolve => setImmediate(resolve))
            return 'live screen'
        }, () => { released = true }, () => { closed++; void owner.destroy() })
        owner.emit('during snapshot')
        const handoff = await handoffPromise
        const { port1, port2 } = new MessageChannel()
        t.after(async () => { port1.close(); port2.close(); await owner.destroy() })
        const view = new DetachedTerminalSession(logger, port2 as unknown as MessagePort)
        const output: string[] = []
        view.output$.subscribe(data => output.push(data))
        const state = view.waitForState()

        const attached = handoff.attach(port1 as unknown as MessagePort)
        assert.equal(await state, 'live screen')
        view.acknowledgeAttached()
        await attached
        assert.equal(released, false)
        handoff.commit()
        assert.equal(released, true)

        owner.emit('after snapshot')
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(output, ['during snapshot', 'after snapshot'])

        view.write(Buffer.from('typed input'))
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(owner.writes.map(x => x.toString()), ['typed input'])
        view.resize(90, 30)
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(owner.sizes.at(-1), [90, 30])
        assert.deepEqual(await view.getChildProcesses(), [{ pid: 42, ppid: 1, command: 'vim' }])
        assert.equal(await view.getWorkingDirectory(), '/tmp')

        await view.destroy()
        assert.equal(closed, 1)
        assert.equal(owner.open, false)
    })

    it('cancels before acknowledgement without disconnecting the source session', async t => {
        const owner = new TestSession()
        let released = false
        const handoff = await prepareHandoff(owner, async () => 'live screen', () => { released = true }, () => { void owner.destroy() })
        const { port1, port2 } = new MessageChannel()
        t.after(async () => { port1.close(); port2.close(); await owner.destroy() })
        const view = new DetachedTerminalSession(logger, port2 as unknown as MessagePort)
        const state = view.waitForState()
        const attached = handoff.attach(port1 as unknown as MessagePort)
        await state
        const failed = assert.rejects(attached, /Session handoff cancelled/)
        view.kill()
        await failed
        assert.equal(owner.open, true)
        assert.equal(released, false)
        handoff.cancel()
        await view.destroy()
    })

    it('目标确认后源端取消交接，代理退出而原会话继续运行', async t => {
        const owner = new TestSession()
        const { port1, port2 } = new MessageChannel()
        t.after(() => {
            port1.close()
            port2.close()
            return owner.destroy()
        })
        const handoff = await prepareHandoff(owner, async () => 'screen', () => assert.fail('提前释放'), () => undefined)
        const view = new DetachedTerminalSession(logger, port2 as unknown as MessagePort)
        const attached = handoff.attach(port1 as unknown as MessagePort)
        await view.waitForState()
        view.acknowledgeAttached()
        await attached
        const closed = once(port2, 'close')
        handoff.cancel()
        await closed
        assert.equal(view.open, false)
        assert.equal(owner.open, true)
    })

    it('rejects attach after buffered output exceeds the handoff limit without closing the owner', async t => {
        const owner = new TestSession()
        const handoff = await prepareHandoff(owner, async () => 'live screen', () => assert.fail('owner view released'), () => { void owner.destroy() })
        owner.emit('x'.repeat(8 * 1024 * 1024))
        owner.emit('!')

        const { port1, port2 } = new MessageChannel()
        t.after(() => {
            port1.close()
            port2.close()
            return owner.destroy()
        })
        // 若超限未取消，正常确认能让 attach 完成，避免断言一直等待。
        port2.once('message', () => port2.postMessage({ type: 'attached' }))
        await assert.rejects(handoff.attach(port1 as unknown as MessagePort), /Session no longer available for handoff/)
        assert.equal(owner.open, true)
    })

    it('returns the live owner session when the detached window closes', async t => {
        const owner = new TestSession()
        let released = false
        const handoff = await prepareHandoff(owner, async () => 'live screen', () => { released = true }, () => { void owner.destroy() })
        const { port1, port2 } = new MessageChannel()
        t.after(async () => { port1.close(); port2.close(); await owner.destroy() })
        const view = new DetachedTerminalSession(logger, port2 as unknown as MessagePort)
        const state = view.waitForState()
        const attached = handoff.attach(port1 as unknown as MessagePort)
        await state
        view.acknowledgeAttached()
        await attached
        handoff.commit()

        await view.returnToOwner(async () => 'returned screen')
        assert.equal(owner.open, true)
        assert.equal(released, true)
        owner.emit('returning output')
        assert.deepEqual(handoff.resume(), { state: 'returned screen', output: [Buffer.from('returning output')] })
    })

    it('resolves a pending remote request immediately when the owner closes', async t => {
        const owner = new TestSession()
        const received = new Promise<'received'>(resolve => {
            owner.getWorkingDirectory = () => {
                resolve('received')
                return new Promise(() => undefined)
            }
        })
        const handoff = await prepareHandoff(owner, async () => 'live screen', () => undefined, () => undefined)
        const { port1, port2 } = new MessageChannel()
        t.after(() => {
            port1.close()
            port2.close()
        })
        const view = new DetachedTerminalSession(logger, port2 as unknown as MessagePort)
        const attached = handoff.attach(port1 as unknown as MessagePort)
        await view.waitForState()
        view.acknowledgeAttached()
        await attached
        const committed = once(port2, 'message')
        handoff.commit()
        assert.equal((await committed)[0].type, 'committed')

        const request = view.getWorkingDirectory()
        assert.equal(await Promise.race([received, request]), 'received')
        assert.equal(await Promise.race([request, flush('pending')]), 'pending')

        const closed = once(port2, 'message')
        await owner.destroy()
        assert.equal((await closed)[0].type, 'closed')
        assert.equal(await Promise.race([request, flush('pending')]), null)
        assert.equal(view.open, false)
    })

    it('目标异常退出后恢复原始快照并停止向旧端口转发', async t => {
        const owner = new TestSession()
        const { port1, port2 } = new MessageChannel()
        t.after(() => {
            port1.close()
            port2.close()
            return owner.destroy()
        })
        const handoff = await prepareHandoff(owner, async () => 'snapshot', () => undefined, () => undefined)
        port2.once('message', () => port2.postMessage({ type: 'attached' }))
        await handoff.attach(port1 as unknown as MessagePort)
        const committed = once(port2, 'message')
        handoff.commit()
        await committed

        const messages: unknown[] = []
        port2.on('message', message => messages.push(message))
        assert.deepEqual(handoff.resume(), { state: 'snapshot', output: [] })
        owner.emit('after resume')
        await owner.destroy()
        await once(port2, 'close')
        assert.deepEqual(messages, [])
    })

    it('waits for owner cancellation acknowledgement before closing an uncommitted view', async t => {
        const { port1, port2 } = new MessageChannel()
        t.after(() => { port1.close(); port2.close() })
        let acknowledged = false
        port1.on('message', message => {
            if (message.type === 'close') {
                setTimeout(() => {
                    acknowledged = true
                    port1.postMessage({ type: 'closed' })
                }, 20)
            }
        })
        const view = new DetachedTerminalSession(logger, port2 as unknown as MessagePort)
        port1.postMessage({ type: 'state', state: 'screen' })
        await view.waitForState()
        const destroying = view.destroy()
        await flush()
        assert.equal(acknowledged, false)
        assert.equal(view.open, true)
        await destroying
        assert.equal(acknowledged, true)
        assert.equal(view.open, false)
    })

    it('does not acknowledge a return without a valid owner snapshot', async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        const owner = new TestSession()
        const { port1, port2 } = new MessageChannel()
        t.after(async () => { port1.close(); port2.close(); await owner.destroy() })
        const handoff = await prepareHandoff(owner, async () => 'original screen', () => undefined, () => { void owner.destroy() })
        const view = new DetachedTerminalSession(logger, port2 as unknown as MessagePort)
        const attached = handoff.attach(port1 as unknown as MessagePort)
        await view.waitForState()
        view.acknowledgeAttached()
        await attached
        handoff.commit()
        const invalidReturnState = new Promise<any>(resolve => {
            const onMessage = message => {
                if (message.type === 'return-state') {
                    port1.off('message', onMessage)
                    resolve(message)
                }
            }
            port1.on('message', onMessage)
        })
        const pendingReturn = view.prepareReturn()
        assert.equal((await invalidReturnState).state, undefined)
        t.mock.timers.tick(2000)
        assert.equal(await pendingReturn, false)
        await view.destroy()
        assert.deepEqual(handoff.resume(), { state: 'original screen', output: [] })
    })

    it('does not report an already closed session as returned without acknowledgement', async t => {
        const owner = new TestSession()
        const { port1, port2 } = new MessageChannel()
        t.after(async () => { port1.close(); port2.close(); await owner.destroy() })
        const handoff = await prepareHandoff(owner, async () => 'screen', () => undefined, () => { void owner.destroy() })
        const view = new DetachedTerminalSession(logger, port2 as unknown as MessagePort)
        const attached = handoff.attach(port1 as unknown as MessagePort)
        await view.waitForState()
        view.acknowledgeAttached()
        await attached
        handoff.commit()
        await owner.destroy()
        await once(port2, 'close')
        assert.equal(await view.returnToOwner(), false)
    })

    it('can cancel a pending merge, replay output and retry without restarting the owner', async () => {
        const owner = new TestSession()
        const handoff = await prepareHandoff(owner, async () => 'initial', () => undefined, () => { void owner.destroy() })
        const { port1, port2 } = new MessageChannel()
        const view = new DetachedTerminalSession(logger, port2 as unknown as MessagePort)
        const attached = handoff.attach(port1 as unknown as MessagePort)
        await view.waitForState()
        view.acknowledgeAttached()
        await attached
        handoff.commit()
        const output: string[] = []
        view.output$.subscribe(data => output.push(data))
        assert.equal(await view.prepareReturn(async () => 'before rollback'), true)
        owner.emit('buffered')
        view.cancelReturn()
        view.write(Buffer.from('after rollback'))
        assert.equal(await view.getWorkingDirectory(), '/tmp')
        assert.deepEqual(output, ['buffered'])
        assert.deepEqual(owner.writes, [Buffer.from('after rollback')])
        assert.equal(await view.prepareReturn(async () => 'after rollback'), true)
        await view.commitReturn()
        assert.equal(view.open, false)
        assert.equal(owner.open, true)
        assert.deepEqual(handoff.resume(), { state: 'after rollback', output: [] })
        await owner.destroy()
    })

    it('multiplexes every pane of a split tab over one window handoff', async t => {
        const owners = [new TestSession(), new TestSession()]
        const released = [false, false]
        const handoffs = await Promise.all(owners.map((owner, index) => prepareHandoff(owner, async () => 'state', () => { released[index] = true }, () => { void owner.destroy() })))
        const { port1, port2 } = new MessageChannel()
        t.after(async () => {
            await Promise.all(owners.map(owner => owner.destroy()))
            port1.close()
            port2.close()
        })
        const views = ['left', 'right'].map(id => new DetachedTerminalSession(logger, createSessionHandoffPort(port2 as unknown as MessagePort, id)))
        const states = views.map(view => view.waitForState())
        const attachments = handoffs.map((handoff, index) => handoff.attach(createSessionHandoffPort(port1 as unknown as MessagePort, index === 0 ? 'left' : 'right')))
        assert.deepEqual(await Promise.all(states), ['state', 'state'])
        views.forEach(view => view.acknowledgeAttached())
        await Promise.all(attachments)
        handoffs.forEach(handoff => handoff.commit())
        assert.deepEqual(released, [true, true])

        const outputs: string[][] = [[], []]
        views.forEach((view, index) => view.output$.subscribe(value => outputs[index].push(value)))
        owners[0].emit('one')
        owners[1].emit('two')
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(outputs, [['one'], ['two']])

        const writes: string[][] = [owners[0].writes.map(String), owners[1].writes.map(String)]
        views[1].write(Buffer.from('right input'))
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(owners[0].writes.map(String), writes[0])
        assert.deepEqual(owners[1].writes.map(String), ['right input'])
        await Promise.all(views.map(view => view.destroy()))
        port1.close()
        port2.close()
    })
})
