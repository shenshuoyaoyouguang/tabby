import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { compileFunction } from 'node:vm'
import ts from 'typescript'

const source = readFileSync(new URL('../src/services/hostApp.service.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, experimentalDecorators: true },
})
const bindings: any = {}
const dependencies = {
    '@angular/core': { Injectable: () => target => target },
    'tabby-core': {
        HostAppService: class { detachedSessionWindowClosed = { next: () => undefined } },
        isWindowsBuild: () => false,
    },
}
compileFunction(outputText, ['exports', 'require'])(bindings, name => dependencies[name])

const tab = { handoffId: 'move', recoveryToken: { type: 'pane' }, terminalState: '' }

function fixture (t: TestContext, side: 'open'|'accept', attach: () => Promise<void> = async () => undefined) {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const reply = Promise.withResolvers<boolean>()
    const sent: unknown[][] = []
    const ipc = Object.assign(new EventEmitter(), {
        invoke: (...args) => {
            assert.deepEqual(args, [`app:${side}-detached-tab`, side === 'open' ? tab : tab.handoffId])
            return reply.promise
        },
        send: (...args) => sent.push(args),
    })
    const host = new bindings.ElectronHostAppService({ run: fn => fn() }, { ipcRenderer: ipc }, {})
    const onPort = t.mock.fn(attach)
    const result = side === 'open' ? host.openDetachedTab(tab, onPort) : host.acceptDetachedTab(tab.handoffId)
    function deliver () {
        const port = { close: t.mock.fn() }
        const channel = side === 'open' ? 'host:tab-handoff-source' : 'host:detached-session-port'
        ipc.emit(channel, { ports: [port] }, { handoffId: tab.handoffId })
        return port
    }
    return { ipc, reply, sent, onPort, result, deliver }
}

for (const side of ['open', 'accept'] as const) {
    const cancelled = side === 'open' ? [['app:cancel-detached-tab', tab.handoffId]] : []

    test(`${side} 在 invoke 返回前收到失败通知，立即结束交接并关闭晚到端口`, async t => {
        const { ipc, reply, sent, result, deliver } = fixture(t, side)
        ipc.emit('host:detached-session-failed', {}, tab.handoffId)
        await assert.rejects(Promise.race([result, flush('pending')]), /closed before handoff/)
        assert.equal(deliver().close.mock.callCount(), 1)
        reply.reject(new Error('迟到的 IPC 错误'))
        await flush()
        assert.deepEqual(sent, cancelled)
    })

    test(`${side} 在 invoke 确认后仍未收到端口，30 秒后清理等待项`, async t => {
        const { reply, result, sent, deliver } = fixture(t, side)
        reply.resolve(true)
        await flush()
        t.mock.timers.tick(30000)
        await assert.rejects(Promise.race([result, flush('pending')]), /timed out/)
        assert.equal(deliver().close.mock.callCount(), 1)
        assert.deepEqual(sent, cancelled)
    })

    test(`${side} 已收到端口但 invoke 卡住时，超时关闭未交付的端口`, async t => {
        const { result, sent, deliver } = fixture(t, side)
        const port = deliver()
        await flush()
        t.mock.timers.tick(30000)
        await assert.rejects(Promise.race([result, flush('pending')]), /timed out/)
        assert.equal(port.close.mock.callCount(), 1)
        assert.deepEqual(sent, cancelled)
    })

    test(`${side} 收到端口后等待 invoke 确认，成功时保留端口`, async t => {
        const { reply, result, sent, onPort, deliver } = fixture(t, side)
        const port = deliver()
        assert.equal(await Promise.race([result, flush('pending')]), 'pending')
        reply.resolve(true)
        assert.equal(await result, side === 'open' ? true : port)
        if (side === 'open') {
            assert.deepEqual(onPort.mock.calls.map(call => call.arguments), [[port]])
        }
        assert.equal(port.close.mock.callCount(), 0)
        assert.deepEqual(sent, [])
    })

    test(`${side} 在 invoke 先确认时等待端口交接完成`, async t => {
        const attached = Promise.withResolvers<undefined>()
        const { reply, result, deliver } = fixture(t, side, () => attached.promise)
        reply.resolve(true)
        assert.equal(await Promise.race([result, flush('pending')]), 'pending')
        const port = deliver()
        if (side === 'open') {
            assert.equal(await Promise.race([result, flush('pending')]), 'pending')
            attached.resolve(undefined)
        }
        assert.equal(await result, side === 'open' ? true : port)
        assert.equal(port.close.mock.callCount(), 0)
    })

    test(`${side} 在 invoke 返回 false 时立即结束，关闭晚到端口`, async t => {
        const { reply, sent, result, deliver } = fixture(t, side)
        reply.resolve(false)
        if (side === 'open') {
            assert.equal(await result, false)
        } else {
            await assert.rejects(result, /not available/)
        }
        assert.equal(deliver().close.mock.callCount(), 1)
        assert.deepEqual(sent, [])
    })
}

test('open 在 invoke 返回前传递 onPort 的异常并取消交接', async t => {
    const error = new Error('连接失败')
    const { result, sent, deliver } = fixture(t, 'open', async () => { throw error })
    deliver()
    await assert.rejects(Promise.race([result, flush('pending')]), error)
    assert.deepEqual(sent, [['app:cancel-detached-tab', tab.handoffId]])
})

test('open 超时后等待端口附加完成再关闭端口', async t => {
    const attached = Promise.withResolvers<void>()
    const { result, sent, deliver } = fixture(t, 'open', () => attached.promise)
    const port = deliver()
    await flush()
    t.mock.timers.tick(30000)
    await assert.rejects(Promise.race([result, flush('pending')]), /timed out/)
    assert.equal(port.close.mock.callCount(), 0)
    attached.resolve()
    await flush()
    assert.equal(port.close.mock.callCount(), 1)
    assert.deepEqual(sent, [['app:cancel-detached-tab', tab.handoffId]])
})

test('open 在窗口已关闭时不再向 onPort 交付端口', async t => {
    const { ipc, result, sent, deliver, onPort } = fixture(t, 'open')
    ipc.emit('host:detached-session-window-closed', {}, tab.handoffId)
    const port = deliver()
    await assert.rejects(Promise.race([result, flush('pending')]), /window was closed/)
    assert.equal(onPort.mock.callCount(), 0)
    assert.equal(port.close.mock.callCount(), 1)
    assert.deepEqual(sent, [['app:cancel-detached-tab', tab.handoffId]])
})
