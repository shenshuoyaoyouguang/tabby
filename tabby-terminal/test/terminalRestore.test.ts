import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { it } from 'node:test'
import { compileFunction } from 'node:vm'
import { MessageChannel } from 'node:worker_threads'
import * as animations from '@angular/animations'
import * as angular from '@angular/core'
import * as rx from 'rxjs'
import ts from 'typescript'
import { DetachedTerminalSession, prepareHandoff } from '../src/api/detachedSession.ts'
import { DebugDecorator } from '../src/features/debug.ts'
import { Frontend } from '../src/frontends/frontend.ts'
import { shouldUseWebGL } from '../src/frontends/webglSupport.ts'

class TestFrontend extends (Frontend as any) {
    static calls: string[] = []
    async attach () { this.resize.next({ columns: 80, rows: 24 }) }
    configure () { TestFrontend.calls.push('configure') }
    setZoom (zoom: number) { TestFrontend.calls.push(`zoom:${zoom}`) }
    focus = rx.noop
    saveState () { return 'screen' }
    restoreState = rx.noop
}

// 跳过渲染器和延迟的窗口尺寸校正，保留前端事件、装饰器及交接流程。
function loadTerminalTab () {
    const source = readFileSync(new URL('../src/api/baseTerminalTab.component.ts', import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, experimentalDecorators: true },
    })
    class TestBaseTab {
        destroy () { }
    }
    const dependencies = {
        '@angular/core': angular, '@angular/animations': animations, rxjs: rx,
        'tabby-core': { BaseTabComponent: TestBaseTab },
        '../frontends/xtermFrontend': { XTermFrontend: TestFrontend },
        '../frontends/webglSupport': { shouldUseWebGL },
        './detachedSession': { prepareHandoff, DetachedTerminalSession },
    }
    const exports = {} as typeof import('../src/api/baseTerminalTab.component.ts')
    compileFunction(outputText, ['exports', 'require', 'setTimeout'])(exports, name => dependencies[name] ?? {}, rx.noop)
    return exports.BaseTerminalTabComponent
}

it('终端交接返回后，调试快捷键只复制一次会话输出', async t => {
    const hotkey$ = new rx.Subject<string>()
    const output$ = new rx.Subject<string>()
    const copied: string[] = []
    let flashes = 0
    let enabled = true
    const debug = new DebugDecorator({ hotkey$ } as any, { setClipboard: ({ text }) => copied.push(text) } as any)
    const tab = Object.assign(Object.create(loadTerminalTab().prototype), {
        config: { store: { terminal: { bellFlashFrame: true }, hacks: {} }, enabledServices: services => enabled ? services : [] },
        hostWindow: { flashFrame () { flashes++ } }, recentInputs: '',
        decorators: [debug], platform: {}, content: {}, hasFocus: true,
        session: {
            open: true, output$, binaryOutput$: rx.NEVER, destroyed$: rx.NEVER,
            releaseInitialDataBuffer: rx.noop, supportsWorkingDirectory: () => false,
        },
        sessionChanged: new rx.Subject(), frontendReady: new rx.Subject(), frontendWriteLock: Promise.resolve(),
        focused$: rx.NEVER, blurred$: rx.NEVER, visibility$: rx.NEVER,
        subscribeUntilDestroyed: rx.noop, configure: rx.noop,
        attachTermContainerHandlers: rx.noop, detachTermContainerHandlers: rx.noop,
        attachSessionHandlers: rx.noop, detachSessionHandlers: rx.noop,
    })
    tab.ngOnInit()
    await rx.firstValueFrom(tab.frontendReady$)
    tab.frontend.input.next(Buffer.from('a'))
    tab.frontend.bell.next()
    const cancelled = await tab.prepareSessionHandoff()
    cancelled.cancel()
    output$.next('before')
    hotkey$.next('debug-copy-output')
    assert.deepEqual(copied, ['```"before"```'])

    // 首轮正常交接，第二轮在交接前禁用装饰器，仍需清理上轮已挂载的订阅。
    for (const enabledAtCommit of [true, false]) {
        copied.length = 0
        const handoff = await tab.prepareSessionHandoff()
        const { port1, port2 } = new MessageChannel()
        t.after(() => { port1.close(); port2.close() })
        const view = new DetachedTerminalSession({ info: rx.noop } as any, port2 as unknown as MessagePort)
        const attached = handoff.attach(port1)
        await view.waitForState()
        view.acknowledgeAttached()
        await attached
        enabled = enabledAtCommit
        handoff.commit()
        await once(port2, 'message')
        hotkey$.next('debug-copy-output')
        assert.deepEqual(copied, [])
        assert.equal(await view.returnToOwner(), true)
        enabled = true
        await tab.restoreSessionHandoff(handoff.terminalState, handoff.resume)

        tab.frontend.input.next(Buffer.from('b'))
        tab.frontend.bell.next()
        output$.next('after')
        hotkey$.next('debug-copy-output')
        assert.deepEqual(copied, ['```"after"```'])
    }
    assert.equal(tab.recentInputs, 'abb')
    assert.equal(flashes, 3)
})

it('restores the saved zoom after configuring a returned terminal frontend', async () => {
    const TerminalTab = loadTerminalTab()
    const tab = Object.assign(Object.create(TerminalTab.prototype), {
        session: { open: true }, frontend: undefined, zoom: 4,
        config: { store: { terminal: {}, hacks: { disableGPU: true } }, enabledServices: services => services },
        injector: {}, profile: {}, content: { nativeElement: {} },
        frontendWriteLock: Promise.resolve(), sessionChanged: new rx.Subject(), frontendReady: new rx.Subject(),
        focused$: rx.NEVER, blurred$: rx.NEVER, visibility$: rx.NEVER,
        attachSessionHandlers: rx.noop, attachTermContainerHandlers: rx.noop, subscribeUntilDestroyed: rx.noop,
        trackRecentInputs: rx.noop, attachDecorators: rx.noop, subscribeToBell: rx.noop,
    })
    TestFrontend.calls = []
    await tab.restoreSessionHandoff('screen')
    assert.deepEqual(TestFrontend.calls, ['configure', 'zoom:4'])
})

it('captures the detached terminal snapshot before destroying its frontend', async () => {
    const TerminalTab = loadTerminalTab()
    const session = new DetachedTerminalSession({ info: rx.noop } as any, {
        onmessage: null, onmessageerror: null, postMessage: rx.noop, close: rx.noop, start: rx.noop,
    } as any)
    const calls: string[] = []
    let returnedState: string|undefined
    const frontend = {
        detach: rx.noop,
        destroy () { calls.push('destroy') },
        async saveStateForHandoff () { calls.push('snapshot'); return 'latest state' },
    }
    const tab = Object.assign(Object.create(TerminalTab.prototype), {
        session, frontend, app: { isClosingWindow: true },
        config: { store: { appearance: {} } },
        content: { nativeElement: { remove: rx.noop } },
        frontendWriteLock: Promise.resolve(), termContainerSubscriptions: { cancelAll: rx.noop },
        attachedDecorators: [], output: new rx.Subject(), binaryOutput: new rx.Subject(), frontendReady: new rx.Subject(),
        focused: new rx.Subject(), blurred: new rx.Subject(), titleChange: new rx.Subject(),
        progress: new rx.Subject(), activity: new rx.Subject(), recoveryStateChangedHint: new rx.Subject(),
        destroyed: new rx.Subject(),
        async returnSessionToOwner (_prepared: boolean, snapshot?: () => Promise<string>) {
            returnedState = await snapshot?.()
        },
    })
    await tab.destroy()
    assert.deepEqual(calls, ['snapshot', 'destroy'])
    assert.equal(returnedState, 'latest state')
})

it('notifies the host after an acknowledged return cancellation so the owner can restore', async () => {
    const TerminalTab = loadTerminalTab()
    const session = new DetachedTerminalSession({ info: rx.noop } as any, {
        onmessage: null, onmessageerror: null, postMessage: rx.noop, close: rx.noop, start: rx.noop,
    } as any)
    session.returnToOwner = async () => false
    const returned: string[][] = []
    const tab = Object.assign(Object.create(TerminalTab.prototype), {
        session, sessionHandoffId: 'handoff', sessionHandoffSessionId: 'pane',
        hostApp: { returnDetachedSession: (handoff: string, pane: string) => returned.push([handoff, pane]) },
    })
    await tab.returnSessionToOwner()
    assert.deepEqual(returned, [['handoff', 'pane']])
})
