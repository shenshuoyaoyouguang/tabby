import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Observable, Subject } from 'rxjs'
import { parseLinuxMetrics, SSHMetrics, validateSSHTarget } from '../src/session/sshMetrics.ts'
import type { UtilityExecOpenOptions } from '../src/session/sshMetrics.ts'

const fixture = (cpu = '100 10 20 300 5 2 3 4 25 8', disks = ['8 0 sda 40 80']) => [
    `TABBY_METRICS_V1 cpu cpu  ${cpu}`,
    'TABBY_METRICS_V1 mem MemTotal: 4000 kB',
    'TABBY_METRICS_V1 mem MemAvailable: 3000 kB',
    ...disks.map(row => `TABBY_METRICS_V1 disk ${row}`),
    'TABBY_METRICS_V1 end',
].join('\n') + '\n'

function remoteChannel () {
    let closes = 0
    return {
        data$: new Subject<Uint8Array>(), extendedData$: new Subject<[number, Uint8Array]>(), closed$: new Subject<void>(),
        get closes () { return closes },
        async close () { closes++ },
        stdout (text: string) { this.data$.next(Buffer.from(text)) },
        stderr (text: string) { this.extendedData$.next([1, Buffer.from(text)]) },
        finish (stdout: string, code = 0) {
            const output = `${stdout}\nTABBY_UTILITY_EXIT_V1 ${code}\n`
            this.stdout(output.slice(0, 12))
            this.stdout(output.slice(12))
            this.closed$.next()
        },
    }
}

const network = (tool: string, output = '') => `TABBY_NETWORK_V1 ${tool}\n${output}`

test('samples warm independently, compute Linux units, and reset on any counter decrease or device change', async t => {
    let at = 1000
    t.mock.method(performance, 'now', () => at)
    let remote = remoteChannel()
    const metrics = new SSHMetrics(async (_command, { onChannel }) => { onChannel(remote); return remote })
    async function sample (data: string) {
        remote = remoteChannel()
        const pending = metrics.sample()
        remote.finish(data)
        const value = await pending
        assert.equal(value.status, 'ok')
        if (value.status !== 'ok') { throw new Error('Expected metrics') }
        assert.equal(remote.closes, 0, 'remote already acknowledged close')
        assert.equal(remote.data$.observed, false)
        at += 2000
        return value
    }
    const initial = await sample(fixture())
    assert.deepEqual(initial.cpu, { status: 'warming' })
    assert.deepEqual(initial.disk, { status: 'warming' })
    assert.deepEqual(initial.memory, { status: 'ok', value: { totalBytes: 4096000, usedBytes: 1024000 } })
    const next = await sample(fixture('128 10 20 370 7 2 3 4 99 11', ['8 0 sda 44 88']))
    assert.deepEqual(next.cpu, { status: 'ok', value: { busyPercent: 28.000000000000004 } })
    assert.deepEqual(next.disk, { status: 'ok', value: { readBytesPerSecond: 1024, writeBytesPerSecond: 2048 } })
    const reset = await sample(fixture('499 10 20 1 7 2 3 4', ['8 0 sda 45 2']))
    assert.deepEqual(reset.cpu, { status: 'warming' })
    assert.deepEqual(reset.disk, { status: 'warming' })
    const replacedName = await sample(fixture('499 10 21 2 7 2 3 4', ['9 0 sda 46 3']))
    assert.deepEqual(replacedName.cpu, { status: 'ok', value: { busyPercent: 50 } })
    assert.deepEqual(replacedName.disk, { status: 'warming' })
    const noAdvance = await sample(fixture('499 10 21 2 7 2 3 4', ['9 0 sda 46 3']))
    assert.deepEqual(noAdvance.cpu, { status: 'warming' })
    assert.deepEqual(noAdvance.disk, { status: 'ok', value: { readBytesPerSecond: 0, writeBytesPerSecond: 0 } })
})

test('rejects invalid framing and leaves other metrics intact when one field is malformed or unsupported', () => {
    for (const text of [fixture().replaceAll('_V1', '_V2'), fixture() + 'TABBY_METRICS_V1 end\n',
        fixture().replace('sda', 'sd\x00a'), fixture().replace('sda', 'sdα'), fixture().replace('TABBY_METRICS_V1 end\n', '')]) {
        assert.equal(parseLinuxMetrics(text), null)
    }
    assert.deepEqual(parseLinuxMetrics(fixture('1 2 3 4').replace('MemAvailable:', 'MemAvailable: -'))?.cpu,
        { status: 'unsupported', reason: 'missing-fields' })
    const parsed = parseLinuxMetrics(fixture('1 2 3 4 5 6 7 8', ['8 0 sda 9007199254740992 2'])
        .replace('TABBY_METRICS_V1 mem MemAvailable: 3000 kB\n', ''))
    assert.equal(parsed?.cpu.status, 'ok')
    assert.deepEqual(parsed?.memory, { status: 'error', reason: 'missing-fields' })
    assert.deepEqual(parsed?.disk, { status: 'error', reason: 'malformed' })
    assert.deepEqual(parseLinuxMetrics(fixture().replace('4000 kB', '9007199254740991 kB'))?.memory,
        { status: 'error', reason: 'overflow' })
    assert.deepEqual(parseLinuxMetrics(fixture(undefined, []))?.disk, { status: 'unsupported', reason: 'no-devices' })
    assert.deepEqual(parseLinuxMetrics('TABBY_METRICS_V1 cpu-unsupported\nTABBY_METRICS_V1 mem-error\n' +
        'TABBY_METRICS_V1 disk-unsupported\nTABBY_METRICS_V1 end'), {
        cpu: { status: 'unsupported', reason: 'unavailable' }, memory: { status: 'error', reason: 'read-failed' },
        disk: { status: 'unsupported', reason: 'unavailable' },
    })
})

test('accepts only IP literals and strict DNS names, and never opens a channel for rejected input', async () => {
    const maxLength = [63, 63, 63, 61].map(n => 'a'.repeat(n)).join('.')
    for (const [input, host, family] of [
        ['192.0.2.123', '192.0.2.123', 4], ['[2001:db8::1]', '2001:db8::1', 6], ['::ffff:192.0.2.1', '::ffff:192.0.2.1', 6],
        ['A-1.example.', 'A-1.example.', 0], ['localhost', 'localhost', 0], [maxLength, maxLength, 0],
    ]) {
        assert.deepEqual(validateSSHTarget(String(input)), { host, family })
    }
    let opens = 0
    const utility = new SSHMetrics(async () => { opens++; throw new Error('Did not expect an exec channel') })
    for (const input of ['', '-w', 'foo.example\n', 'foo\u0000.example', ' space', 'example\t', 'http://example.com',
        'foo.example:443', '127.0.0.1:55', '[2001:db8::1]:80', '[1.2.3.4]', '::1%eth0', '2001:::2',
        '010.0.0.1', '0x7f.0.0.1', '127.1', '2130706433', 'host..name', 'bad-.example', 'bad_target',
        '*.example', 'foo?', '目标.example', 'foo/bar', 'a'.repeat(64), maxLength + 'a',
        ...Array.from(";|&$`()<>'\"*{}\\").map(c => `example${c}com`)]) {
        assert.equal(validateSSHTarget(input), null, JSON.stringify(input))
        assert.equal((await utility.ping(input)).status, 'invalid-target')
    }
    assert.equal(opens, 0)
})

test('parses ping reply, no reply, permission, resolution, unreachable and missing-tool separately', async () => {
    let remote = remoteChannel(), command = ''
    const metrics = new SSHMetrics(async (text, { onChannel }) => { command = text; onChannel(remote); return remote })
    async function ping (output: string, code = 0, stderr = '') {
        remote = remoteChannel()
        const pending = metrics.ping('[2001:db8::1]')
        remote.stderr(stderr)
        remote.finish(output, code)
        return pending
    }
    assert.deepEqual(await ping(network('ping', '64 bytes from 2001:db8::1: icmp_seq=1 ttl=42 time<1 ms\n')),
        { status: 'reply', target: '2001:db8::1', tool: 'ping', exitCode: 0, stderr: '', rttMs: 1, rttComparison: '<' })
    assert.match(command, /ping/)
    for (const literal of ['-n', '-c', '-W', '-w', '-6', '--', '2001:db8::1']) {
        assert.ok(command.includes(literal), literal)
    }
    assert.ok(!command.includes('[2001:db8::1]'))
    assert.equal((await ping(network('ping', '1 packets transmitted, 0 received, 100% packet loss\n'), 1)).status, 'no-reply')
    assert.equal((await ping(network('ping', '1 packets transmitted, 0 received, +1 errors, 100% packet loss\n'), 1)).status,
        'no-reply')
    assert.equal((await ping(network('ping', 'From 192.0.2.7 icmp_seq=1 Destination Host Unreachable\n'), 1)).status, 'unreachable')
    assert.equal((await ping(network('ping', 'ping: socket: Operation not permitted'), 2)).status, 'permission-denied')
    assert.equal((await ping(network('ping'), 2, 'ping: socket: Operation not permitted')).status, 'permission-denied')
    assert.equal((await ping(network('ping', 'ping: Name or service not known'), 2)).status, 'target-unresolved')
    assert.equal((await ping(network('ping'), 2, 'ping: Name or service not known')).status, 'target-unresolved')
    assert.equal((await ping(network('missing'), 127)).status, 'tool-missing')
    assert.equal((await ping(network('ping'), 0)).status, 'malformed-output')
    assert.equal((await ping(network('ping', '\u001b[31m64 bytes from 192.0.2.1: icmp_seq=1 ttl=64 time=1 ms\u001b[0m'))).status,
        'malformed-output')
})

test('traceroute returns true per-hop results with a twenty hop cap; tracepath cannot silently relax budgets', async () => {
    let remote = remoteChannel(), command = ''
    const metrics = new SSHMetrics(async (text, { onChannel }) => { command = text; onChannel(remote); return remote })
    async function trace (output: string, code = 0) {
        remote = remoteChannel()
        const pending = metrics.traceroute('example.test')
        remote.finish(output, code)
        return pending
    }
    const header = 'traceroute to example.test (192.0.2.1), 20 hops max, 60 byte packets\n'
    assert.deepEqual(await trace(network('traceroute', `${header} 1  2001:db8::2  1.25 ms\n 2  *\n 3  192.0.2.1  4.250 ms !H\n`)), {
        status: 'ok', target: 'example.test', tool: 'traceroute', exitCode: 0, stderr: '',
        hops: [{ hop: 1, address: '2001:db8::2', rttMs: 1.25 }, { hop: 2, address: null, rttMs: null },
            { hop: 3, address: '192.0.2.1', rttMs: 4.25, annotation: '!H' }],
    })
    for (const literal of ['-m', '20', '-N', '-q', '-w']) { assert.ok(command.includes(literal), literal) }
    const hops = Array.from({ length: 21 }, (_, i) => ` ${i + 1}  *\n`)
    assert.equal((await trace(network('traceroute', header + hops.slice(0, 20).join('')))).status, 'ok')
    assert.equal((await trace(network('traceroute', header + hops.join('')))).status, 'malformed-output')
    assert.equal((await trace(network('traceroute', `${header} 1  *\n 3  *\n`))).status, 'malformed-output')
    assert.equal((await trace(network('tracepath-unsupported'), 126)).status, 'tool-unsupported')
})

test('abort and disconnect request close once and wait for the channel release', async () => {
    for (const reason of ['cancelled', 'disconnected']) {
        const remote = remoteChannel(), disconnected$ = new Subject<void>(), abort = new AbortController()
        const metrics = new SSHMetrics(async (_command, { signal, onChannel }) => {
            onChannel(remote)
            // Native exec launch can still be waiting when the user cancels.
            return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))))
        })
        let settled = false
        const pending = metrics.sample({ signal: abort.signal, disconnected$ }).then(value => { settled = true; return value })
        if (reason === 'cancelled') { abort.abort() } else { disconnected$.next() }
        await Promise.resolve()
        assert.equal(remote.closes, 1)
        assert.equal(settled, false)
        assert.equal(remote.data$.observed, false)
        assert.equal(remote.extendedData$.observed, false)
        remote.closed$.next()
        assert.equal((await pending).status, reason)
        assert.equal(remote.closed$.observed, false)
        assert.equal(disconnected$.observed, false)
    }
})

test('captures immediate close when buffered stdout overruns its budget during channel setup', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const remote = remoteChannel()
    const data$ = new Observable<Uint8Array>(subscriber => {
        subscriber.next(Buffer.alloc(64 * 1024 + 1))
    })
    const metrics = new SSHMetrics(async (_command, { signal, onChannel }) => {
        signal.addEventListener('abort', () => remote.closed$.next(), { once: true })
        const channel = { ...remote, data$ }
        onChannel(channel)
        return channel
    })
    const pending = metrics.sample()
    await Promise.resolve()
    t.mock.timers.tick(5000)
    assert.equal((await pending).status, 'output-budget-exceeded')
    assert.equal(remote.closes, 0, 'close was already acknowledged')
})

test('launch rejection after allocation and missing/duplicate exit markers do not leak channel ownership', async () => {
    const refused = remoteChannel()
    const metrics = new SSHMetrics(async (_command, { onChannel }) => {
        onChannel(refused)
        throw new Error('exec refused')
    })
    const pending = metrics.sample()
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(refused.closes, 1)
    refused.closed$.next()
    assert.equal((await pending).status, 'exec-failed')
    for (const output of [fixture(), fixture() + 'TABBY_UTILITY_EXIT_V1 0\nTABBY_UTILITY_EXIT_V1 0\n']) {
        const remote = remoteChannel()
        const utility = new SSHMetrics(async (_command, { onChannel }) => { onChannel(remote); return remote })
        const sample = utility.sample()
        remote.stdout(output)
        remote.closed$.next()
        assert.equal((await sample).status, 'malformed-output')
        assert.equal(remote.closed$.observed, false)
    }
})

test('deadlines cover pending opens and traceroute receives thirty seconds, not an unbounded wait', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    for (const kind of ['sample', 'traceroute']) {
        const remote = remoteChannel()
        let allocated: UtilityExecOpenOptions|undefined
        const metrics = new SSHMetrics(async (_command, options) => {
            allocated = options
            return new Promise(() => {})
        })
        const pending = kind === 'sample' ? metrics.sample() : metrics.traceroute('192.0.2.2')
        t.mock.timers.tick(kind === 'sample' ? 4999 : 29999)
        assert.equal(allocated?.signal.aborted, false)
        t.mock.timers.tick(1)
        assert.equal(allocated?.signal.aborted, true)
        allocated?.onChannel(remote)
        await Promise.resolve()
        assert.equal(remote.closes, 1)
        remote.closed$.next()
        assert.equal((await pending).status, 'timeout')
    }
})

test('utility lane contention remains a busy result instead of a server command failure', async () => {
    const metrics = new SSHMetrics(async () => { throw Object.assign(new Error('busy'), { code: 'busy' }) })
    assert.equal((await metrics.sample()).status, 'busy')
})

test('unconfirmed release fails closed, and an activation that arrives later still gets a close', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const remote = remoteChannel(), abort = new AbortController()
    let allocated: UtilityExecOpenOptions|undefined
    const metrics = new SSHMetrics(async (_command, options) => {
        allocated = options
        return new Promise(() => {})
    })
    const pending = metrics.ping('192.0.2.1', { signal: abort.signal })
    abort.abort()
    await Promise.resolve()
    t.mock.timers.tick(5000)
    assert.equal((await pending).status, 'cleanup-failed')
    allocated?.onChannel(remote)
    await Promise.resolve()
    assert.equal(remote.closes, 1)
})

test('stdout byte/line limits and stderr limits terminate reading immediately', async () => {
    const budgetLine = 'x'.repeat(4095) + '\n'
    for (const [kind, stream, text] of [
        ['sample', 'stdout', budgetLine.repeat(17)], ['traceroute', 'stdout', budgetLine.repeat(33)],
        ['sample', 'stdout', 'x'.repeat(4097)], ['sample', 'stdout', 'x\n'.repeat(1025)],
        ['sample', 'stderr', budgetLine.repeat(5)],
    ] as const) {
        const remote = remoteChannel()
        const metrics = new SSHMetrics(async (_command, { onChannel }) => { onChannel(remote); return remote })
        const pending = kind === 'sample' ? metrics.sample() : metrics.traceroute('192.0.2.1')
        remote[stream](text)
        assert.equal(remote.data$.observed, false)
        assert.equal(remote.extendedData$.observed, false)
        await Promise.resolve()
        assert.equal(remote.closes, 1)
        remote.closed$.next()
        assert.equal((await pending).status, 'output-budget-exceeded')
    }
})
