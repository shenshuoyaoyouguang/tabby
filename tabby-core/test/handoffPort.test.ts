import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MessageChannel } from 'node:worker_threads'
import { createSessionHandoffPort } from '../src/api/hostApp'

test('最后一个分屏关闭时才释放共享端口，已关闭的分屏不能再发消息', { timeout: 2000 }, async () => {
    const { port1, port2 } = new MessageChannel()
    const first = createSessionHandoffPort(port1 as unknown as MessagePort, 'first')
    const second = createSessionHandoffPort(port1 as unknown as MessagePort, 'second')
    try {
        const received = new Promise(resolve => port2.once('message', resolve))
        const closed = new Promise<void>(resolve => port2.once('close', resolve))
        first.close()
        first.close()
        first.postMessage('discard')
        second.postMessage('live')
        assert.deepEqual(await received, { sessionId: 'second', message: 'live' })
        // Node 22 移除一次性消息监听器后会解除引用，需要等对端发出关闭事件。
        port2.ref()
        second.close()
        await closed
    } finally {
        port1.close()
        port2.close()
    }
})

test('会话端口实现 EventTarget 事件方法并保留会话过滤', async () => {
    const { port1, port2 } = new MessageChannel()
    const first = createSessionHandoffPort(port1 as unknown as MessagePort, 'first')
    try {
        const received = new Promise<MessageEvent>(resolve => first.addEventListener('message', resolve, { once: true }))
        port2.postMessage({ sessionId: 'second', message: 'ignored' })
        port2.postMessage({ sessionId: 'first', message: 'accepted' })
        const event = await received
        assert.equal(event.data, 'accepted')
        assert.equal(event.target, first)

        let dispatched = ''
        const listener = (local: Event) => { dispatched = (local as MessageEvent).data }
        first.addEventListener('message', listener)
        first.dispatchEvent(new MessageEvent('message', { data: 'local' }))
        first.removeEventListener('message', listener)
        first.dispatchEvent(new MessageEvent('message', { data: 'removed' }))
        assert.equal(dispatched, 'local')
    } finally {
        first.close()
        port2.close()
    }
})
