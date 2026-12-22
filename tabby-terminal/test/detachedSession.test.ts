import assert from 'node:assert/strict'
import { once } from 'node:events'
import { describe, it } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { MessageChannel } from 'node:worker_threads'
import { BaseSession } from '../src/session.ts'
import { DetachedTerminalSession, prepareHandoff } from '../src/api/detachedSession.ts'
import { createSessionHandoffPort } from '../../tabby-core/src/api/hostApp.ts'

const logger = console as any
async function onceMessageOfType (port: any, type: string): Promise<any> {
    while (true) {
        const [message] = await once(port, 'message')
        if (message.type === type) {
            return message
        }
    }
}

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
        t.after(() => {
            port1.close()
            port2.close()
        })
        const panePort = createSessionHandoffPort(port2 as unknown as MessagePort, 'pane')
        port1.postMessage({ sessionId: 'pane', message: { type: 'state', state: 'early state' } })
        await new Promise(resolve => setImmediate(resolve))

        const view = new DetachedTerminalSession(logger, panePort)
        assert.equal(await view.waitForState(), 'early state')
        await view.destroy()
    })

    it('exposes filtered messages through the standard MessagePort listener API', async t => {
        const { port1, port2 } = new MessageChannel()
        t.after(() => {
            port1.close()
            port2.close()
        })
        const panePort = createSessionHandoffPort(port2 as unknown as MessagePort, 'pane')
        let eventTarget: EventTarget|null = null
        let eventCurrentTarget: EventTarget|null = null
        const received = new Promise<unknown>(resolve => {
            panePort.addEventListener('message', event => {
                eventTarget = event.target
                eventCurrentTarget = event.currentTarget
                resolve((event as MessageEvent).data)
            })
        })
        port1.postMessage({ sessionId: 'other', message: 'ignore' })
        port1.postMessage({ sessionId: 'pane', message: 'deliver' })
        assert.equal(await received, 'deliver')
        assert.equal(eventTarget, panePort)
        assert.equal(eventCurrentTarget, panePort)
        panePort.close()
    })

    it('keeps one live session, state and ordered I/O through attach and close', async t => {
        const owner = new TestSession()
        t.after(() => owner.destroy())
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
        t.after(() => {
            port1.close()
            port2.close()
        })
        const view = new DetachedTerminalSession(logger, port2 as unknown as MessagePort)
        const output: string[] = []
        view.output$.subscribe(data => output.push(data))
        const state = view.waitForState()

        const attached = handoff.attach(port1 as unknown as MessagePort)
        assert.equal(await state, 'live screen')
        view.acknowledgeAttached()
        await attached
        assert.equal(released, false)
        view.write(Buffer.from('typed before commit'))
        await flush()
        assert.deepEqual(owner.writes, [])
        const input = once(port1, 'message')
        handoff.commit()
        assert.equal((await input)[0].type, 'input')
        assert.equal(released, true)
        assert.deepEqual(owner.writes.map(x => x.toString()), ['typed before commit'])

        owner.emit('after snapshot')
        await new Promise(resolve => setImmediate(resolve))
        assert.deepEqual(output, ['during snapshot', 'after snapshot'])

        const typedInput = once(port1, 'message')
        view.write(Buffer.from('typed input'))
        assert.equal((await typedInput)[0].type, 'input')
        assert.deepEqual(owner.writes.map(x => x.toString()), ['typed before commit', 'typed input'])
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
        t.after(() => owner.destroy())
        let released = false
        const handoff = await prepareHandoff(owner, async () => 'live screen', () => { released = true }, () => { void owner.destroy() })
        const { port1, port2 } = new MessageChannel()
        t.after(() => {
            port1.close()
            port2.close()
        })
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

    it('ignores cancellation after commit and keeps the attached session live', async t => {
        const owner = new TestSession()
        const { port1, port2 } = new MessageChannel()
        t.after(async () => {
            await owner.destroy()
            port1.close()
            port2.close()
        })
        let released = false
        const handoff = await prepareHandoff(owner, async () => 'screen', () => { released = true }, () => { void owner.destroy() })
        const view = new DetachedTerminalSession(logger, port2 as unknown as MessagePort)
        const attached = handoff.attach(port1 as unknown as MessagePort)
        await view.waitForState()
        view.acknowledgeAttached()
        await attached
        const committed = once(port2, 'message')
        handoff.commit()
        assert.equal((await committed)[0].type, 'committed')
        assert.equal(released, true)
        handoff.cancel()
        const output: string[] = []
        view.output$.subscribe(data => output.push(data))
        owner.emit('still live')
        await flush()
        assert.equal(output.join(''), 'still live')
        assert.equal(owner.open, true)
        await view.destroy()
        assert.equal(owner.open, false)
    })

    it('rejects attach after buffered output exceeds the handoff limit without closing the owner', async t => {
        const owner = new TestSession()
        t.after(() => owner.destroy())
        const handoff = await prepareHandoff(owner, async () => 'live screen', () => assert.fail('owner view released'), () => { void owner.destroy() })
        owner.emit('x'.repeat(8 * 1024 * 1024))
        owner.emit('!')

        const { port1, port2 } = new MessageChannel()
        t.after(async () => {
            await owner.destroy()
            port1.close()
            port2.close()
        })
        // 若超限未取消，正常确认能让 attach 完成，避免断言一直等待。
        port2.once('message', () => port2.postMessage({ type: 'attached' }))
        await assert.rejects(handoff.attach(port1 as unknown as MessagePort), /Session no longer available for handoff/)
        assert.equal(owner.open, true)
    })

    it('returns the live owner session when the detached window closes', async t => {
        const owner = new TestSession()
        t.after(() => owner.destroy())
        let released = false
        const handoff = await prepareHandoff(owner, async () => 'live screen', () => { released = true }, () => { void owner.destroy() })
        const { port1, port2 } = new MessageChannel()
        t.after(() => {
            port1.close()
            port2.close()
        })
        const view = new DetachedTerminalSession(logger, port2 as unknown as MessagePort)
        const state = view.waitForState()
        const attached = handoff.attach(port1 as unknown as MessagePort)
        await state
        view.acknowledgeAttached()
        await attached
        handoff.commit()

        const returning = view.returnToOwner(async () => 'returned screen')
        view.write(Buffer.from('typed during return'))
        await returning
        assert.equal(owner.open, true)
        assert.equal(released, true)
        assert.deepEqual(owner.writes, [Buffer.from('typed during return')])
        owner.emit('returning output')
        assert.deepEqual(handoff.resume(), {
            state: 'returned screen', output: [Buffer.from('returning output')], input: [],
        })
    })

    it('cancels the owner return state before closing after a timed-out return', async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        const owner = new TestSession()
        const { port1, port2 } = new MessageChannel()
        t.after(() => {
            port1.close()
            port2.close()
            return owner.destroy()
        })
        const handoff = await prepareHandoff(owner, async () => 'live screen', () => {}, () => {})
        const view = new DetachedTerminalSession(logger, port2 as unknown as MessagePort)
        const attached = handoff.attach(port1 as unknown as MessagePort)
        await view.waitForState()
        view.acknowledgeAttached()
        await attached
        const committed = once(port2, 'message')
        handoff.commit()
        await committed

        // Hold the owner acknowledgement after it has entered returned state.
        const sourcePostMessage = port1.postMessage.bind(port1)
        let acknowledgeReturned!: () => void
        const returnedAck = new Promise<void>(resolve => { acknowledgeReturned = resolve })
        port1.postMessage = (message: unknown, transfer?: Transferable[]) => {
            if ((message as any).type === 'returned') {
                acknowledgeReturned()
            } else {
                sourcePostMessage(message, transfer ?? [])
            }
        }
        const returning = view.returnToOwner(async () => 'latest screen')
        await returnedAck
        view.write(Buffer.from('typed during timed-out return'))
        owner.emit('buffered during failed return')
        t.mock.timers.tick(2000)
        await onceMessageOfType(port2, 'return-cancelled')
        assert.equal(await returning, false)
        assert.equal(view.open, false)
        assert.equal(owner.open, true)
        assert.deepEqual(owner.writes, [Buffer.from('typed during timed-out return')])
        owner.emit('output after cancellation acknowledgement')
        assert.deepEqual(handoff.resume(), {
            state: 'latest screen', output: [
                Buffer.from('buffered during failed return'),
                Buffer.from('output after cancellation acknowledgement'),
            ], input: [],
        })
    })

    it('resolves a pending remote request immediately when the owner closes', async t => {
        const owner = new TestSession()
        t.after(() => owner.destroy())
        const received = new Promise<'received'>(resolve => {
            owner.getWorkingDirectory = () => {
                resolve('received')
                return new Promise(() => {})
            }
        })
        const handoff = await prepareHandoff(owner, async () => 'live screen', () => {}, () => {})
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
        const handoff = await prepareHandoff(owner, async () => 'snapshot', () => {}, () => {})
        port2.once('message', () => port2.postMessage({ type: 'attached' }))
        await handoff.attach(port1 as unknown as MessagePort)
        const committed = once(port2, 'message')
        handoff.commit()
        await committed

        const messages: unknown[] = []
        port2.on('message', message => messages.push(message))
        assert.deepEqual(handoff.resume(), { state: 'snapshot', output: [], input: [] })
        owner.emit('still live')
        await owner.destroy()
        await once(port2, 'close')
        assert.deepEqual(messages, [])
    })

    it('can cancel a pending merge, replay output and retry without restarting the owner', async t => {
        const owner = new TestSession()
        t.after(() => owner.destroy())
        const handoff = await prepareHandoff(owner, async () => 'initial', () => {}, () => { void owner.destroy() })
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
        handoff.commit()
        const output: string[] = []
        view.output$.subscribe(data => output.push(data))
        assert.equal(await view.prepareReturn(async () => 'before rollback'), true)
        owner.emit('buffered')
        view.write(Buffer.from('typed during cancelled return'))
        const cancelled = new Promise<void>(resolve => {
            const listener = (message: any) => {
                if (message.type === 'return-cancelled') {
                    port2.off('message', listener)
                    resolve()
                }
            }
            port2.on('message', listener)
        })
        view.cancelReturn()
        await cancelled
        assert.deepEqual(owner.writes, [Buffer.from('typed during cancelled return')])
        view.write(Buffer.from('after rollback'))
        assert.equal(await view.getWorkingDirectory(), '/tmp')
        assert.deepEqual(output, ['buffered'])
        assert.deepEqual(owner.writes, [Buffer.from('typed during cancelled return'), Buffer.from('after rollback')])
        assert.equal(await view.prepareReturn(async () => 'after rollback'), true)
        await view.commitReturn()
        assert.equal(view.open, false)
        assert.equal(owner.open, true)
        assert.deepEqual(handoff.resume(), { state: 'after rollback', output: [], input: [] })
        await owner.destroy()
    })

    it('does not overwrite a pending return resolver when the view is destroyed', async t => {
        const owner = new TestSession()
        t.after(() => owner.destroy())
        const handoff = await prepareHandoff(owner, async () => 'initial', () => {}, () => { void owner.destroy() })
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
        handoff.commit()

        const pendingReturn = view.prepareReturn(() => new Promise(() => {}))
        await flush()
        await view.destroy()
        assert.equal(await pendingReturn, false)
        assert.equal(view.open, false)
    })

    it('aborts a return before the bounded output queue can drop data', async t => {
        const owner = new TestSession()
        t.after(() => owner.destroy())
        const handoff = await prepareHandoff(owner, async () => 'initial', () => {}, () => { void owner.destroy() })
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
        handoff.commit()

        const output: string[] = []
        view.output$.subscribe(value => output.push(value))
        let beginSnapshot!: () => void
        const snapshotStarted = new Promise<void>(resolve => { beginSnapshot = resolve })
        const pendingReturn = view.prepareReturn(() => {
            beginSnapshot()
            return new Promise(() => {})
        })
        await snapshotStarted
        owner.emit('x'.repeat(8 * 1024 * 1024))
        owner.emit('!')
        assert.equal(await pendingReturn, false)
        await flush()
        assert.equal(output.join(''), 'x'.repeat(8 * 1024 * 1024) + '!')
    })

    it('keeps the return endpoint alive while an owner acknowledgement is delayed', async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] })
        const posted: any[] = []
        let closed = false
        const port: any = {
            onmessage: null,
            onmessageerror: null,
            postMessage: (message: unknown) => {
                posted.push(message)
                if ((message as any).type === 'return-input') {
                    const { id } = message as any
                    queueMicrotask(() => port.onmessage({ data: { type: 'return-input-queued', id } }))
                }
            },
            close: () => { closed = true },
            start () {},
        }
        const view = new DetachedTerminalSession(logger, port as MessagePort)
        port.onmessage({ data: { type: 'state', state: 'screen' } })
        await view.waitForState()
        port.onmessage({ data: { type: 'committed' } })

        let settled = false
        const returning = view.prepareReturn(async () => 'returned screen').then(value => {
            settled = true
            return value
        })
        view.write(Buffer.from('queued while waiting'))
        port.onmessage({ data: { type: 'return-ready' } })
        await flush()
        assert.ok(posted.some(message => message.type === 'return-state' && message.state === 'returned screen'))
        t.mock.timers.tick(2500)
        await flush()
        assert.equal(settled, false)
        assert.equal(closed, false)
        assert.ok(posted.some(message => message.type === 'cancel-return'))
        assert.ok(posted.some(message => message.type === 'return-input' && message.data.toString() === 'queued while waiting'))
        port.onmessage({ data: { type: 'return-cancelled' } })
        assert.equal(await returning, false)
        assert.equal(settled, true)
        assert.equal(closed, false)

        port.onmessage({ data: { type: 'returned' } })
        assert.equal(closed, false)
        await view.commitReturn()
        assert.equal(closed, true)
    })

    it('multiplexes every pane of a split tab over one window handoff', async t => {
        const owners = [new TestSession(), new TestSession()]
        let releasedViews = 0
        const { port1, port2 } = new MessageChannel()
        t.after(async () => {
            await Promise.all(owners.map(owner => owner.destroy()))
            port1.close()
            port2.close()
        })
        const handoffs = await Promise.all(owners.map(owner => prepareHandoff(owner, async () => 'state', () => { releasedViews++ }, () => { void owner.destroy() })))
        const views = ['left', 'right'].map(id => new DetachedTerminalSession(logger, createSessionHandoffPort(port2 as unknown as MessagePort, id)))
        const states = views.map(view => view.waitForState())
        const attachments = handoffs.map((handoff, index) => handoff.attach(createSessionHandoffPort(port1 as unknown as MessagePort, index === 0 ? 'left' : 'right')))
        assert.deepEqual(await Promise.all(states), ['state', 'state'])
        views.forEach(view => view.acknowledgeAttached())
        await Promise.all(attachments)
        handoffs.forEach(handoff => handoff.commit())
        assert.equal(releasedViews, 2)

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
