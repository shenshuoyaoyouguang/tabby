import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'
import { validateSSHTarget } from '../src/session/sshMetrics.ts'
import type { SSHMonitorPanelComponent } from '../src/components/sshMonitorPanel.component.ts'
import type { SSHMetricsResult, SSHTracerouteResult } from '../src/session/sshMetrics.ts'

const source = readFileSync(new URL('../src/components/sshMonitorPanel.component.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true,
} })
const componentModule: { exports: { SSHMonitorPanelComponent?: typeof SSHMonitorPanelComponent } } = { exports: {} }
const decorator = () => () => undefined
// Node cannot execute Angular decorators or webpack's asset imports. Keep the component logic and target validator real.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
new Function('require', 'module', 'exports', outputText)((name: string) => {
    if (name === '@angular/core') {
        return {
            Component: decorator, Input: decorator, Output: decorator, HostListener: decorator,
            ChangeDetectionStrategy: { OnPush: 0 }, EventEmitter: class {},
        }
    }
    if (name === '@biesbjerg/ngx-translate-extract-marker') {
        return { marker: (label: string) => label }
    }
    if (name === '../session/sshMetrics') {
        return { validateSSHTarget }
    }
    if (name.endsWith('.pug') || name.endsWith('.scss')) {
        return ''
    }
    throw new Error(`Unexpected import: ${name}`)
}, componentModule, componentModule.exports)

const fakeDocument = { hidden: false }
Object.defineProperty(globalThis, 'document', { value: fakeDocument })
const create = () => new componentModule.exports.SSHMonitorPanelComponent!({ markForCheck: () => undefined } as never)
const sample = (collectedAtMs: number): SSHMetricsResult => ({
    status: 'ok', collectedAtMs, exitCode: 0, stderr: '',
    cpu: { status: 'warming' }, disk: { status: 'warming' },
    memory: { status: 'ok', value: { usedBytes: 2048, totalBytes: 4096 } },
})

test('bounds polling, aborts on hide, and discards a late hidden sample on resume', async context => {
    const panel = create()
    context.after(() => { panel.ngOnDestroy() })
    context.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100_000 })
    const calls: AbortSignal[] = []
    const pending: ((result: SSHMetricsResult) => void)[] = []
    panel.metrics = {
        sample: options => new Promise(resolve => {
            calls.push(options!.signal!)
            pending.push(resolve)
        }),
        ping: async () => { throw new Error('Unexpected ping') },
        traceroute: async () => { throw new Error('Unexpected traceroute') },
    }
    assert.equal(panel.intervalSeconds, 5)
    panel.changeInterval('1')
    assert.equal(panel.intervalSeconds, 2)
    panel.changeInterval('90')
    assert.equal(panel.intervalSeconds, 60)
    panel.changeInterval('5')
    panel.active = true
    panel.updateVisibility()
    context.mock.timers.tick(0)
    context.mock.timers.tick(5000)
    assert.equal(calls.length, 1)
    fakeDocument.hidden = true
    panel.updateVisibility()
    assert.equal(calls[0].aborted, true)
    pending[0](sample(100_000))
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(panel.sample, undefined)
    context.mock.timers.tick(10_000)
    assert.equal(calls.length, 1)
    fakeDocument.hidden = false
    panel.updateVisibility()
    context.mock.timers.tick(0)
    assert.equal(calls.length, 2)
    pending[1](sample(Date.now()))
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(panel.sample?.cpu.status, 'warming')
    assert.equal(panel.stale, false)
    context.mock.timers.tick(4999)
    assert.equal(calls.length, 2)
    context.mock.timers.tick(1)
    assert.equal(calls.length, 3)
    panel.togglePause()
    assert.equal(calls[2].aborted, true)
    assert.equal(panel.stale, true)
})

test('only starts valid manual diagnostics and aborts the running trace without queuing another', async context => {
    const panel = create()
    context.after(() => { panel.ngOnDestroy() })
    let signal: AbortSignal|undefined
    const targets: string[] = []
    let finish: ((result: SSHTracerouteResult) => void)|undefined
    panel.metrics = {
        sample: async () => { throw new Error('Unexpected sample') },
        ping: async () => { throw new Error('Unexpected ping') },
        traceroute: async (target, options) => new Promise(resolve => {
            targets.push(target)
            signal = options?.signal
            finish = resolve
        }),
    }
    panel.active = true
    panel.target = 'https://example.org'
    await panel.runDiagnostic('traceroute')
    assert.deepEqual(targets, [])
    panel.target = 'example.org'
    const running = panel.runDiagnostic('traceroute')
    await panel.runDiagnostic('ping')
    assert.deepEqual(targets, ['example.org'])
    panel.cancelDiagnostic()
    assert.equal(signal?.aborted, true)
    assert.equal(panel.cancelling, true)
    finish?.({ status: 'cancelled', target: 'example.org', tool: null, exitCode: null, stderr: '' })
    await running
    assert.equal(panel.diagnostic?.result.status, 'cancelled')
    assert.equal(panel.cancelling, false)
})
