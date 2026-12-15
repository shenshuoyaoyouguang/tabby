import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, it } from 'node:test'
import ts from 'typescript'
import { Frontend } from '../src/frontends/frontend.ts'
import { SelectionCopyState } from '../src/frontends/selectionCopy.ts'
import { disposeWebglAddon } from '../src/frontends/webglAddon.ts'

describe('selection copy state', () => {
    it('suppresses the search selection after clearing the previous selection', () => {
        const state = new SelectionCopyState()
        let shouldCopy = true
        state.withSuppressedSelectionChanges(() => {
            assert.equal(state.selectionChanged(false), false)
            shouldCopy = state.selectionChanged(true)
        })

        assert.equal(shouldCopy, false)
        assert.equal(state.selectionChanged(true), true)
    })

    it('does not leave suppression armed if search emits no event', () => {
        const state = new SelectionCopyState()
        state.withSuppressedSelectionChanges(() => undefined)

        assert.equal(state.selectionChanged(true), true)
    })

    it('restores copying if the search operation throws', () => {
        const state = new SelectionCopyState()
        assert.throws(() => state.withSuppressedSelectionChanges(() => { throw new Error('search failed') }), /search failed/)

        assert.equal(state.selectionChanged(true), true)
    })
})

// 沿用 tabs.test.mjs 的加载方式，跳过 Angular、样式和仅浏览器使用的连字插件。
function loadFrontend () {
    const require = createRequire(import.meta.url)
    const source = readFileSync(new URL('../src/frontends/xtermFrontend.ts', import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
    })
    const dependencies = {
        './frontend': { Frontend },
        './selectionCopy': { SelectionCopyState },
        './webglAddon': { disposeWebglAddon },
        'tabby-core': { getWindows10Build: () => 0 },
        '@xterm/addon-ligatures': {},
        '../helpers': {},
        '../generatePalette': {},
        './xterm.css': {},
    }
    const exports = {} as typeof import('../src/frontends/xtermFrontend.ts')
    new Function('exports', 'require', outputText)(exports, (name: string) => dependencies[name] ?? require(name))
    return exports.XTermFrontend
}

describe('XTermFrontend copy on select', () => {
    const XTermFrontend = loadFrontend()
    for (const find of ['findNext', 'findPrevious'] as const) {
        it(`${find} copies only the next user selection after a match or a miss`, async t => {
            const copied: string[] = []
            const services = { store: { terminal: {} }, setClipboard: ({ text }) => copied.push(text) }
            const frontend = new XTermFrontend({ get: () => services } as any)
            t.after(() => frontend.destroy())
            frontend['copyOnSelect'] = true
            const terminal = frontend.xterm
            terminal.loadAddon(frontend['search'])

            // xterm 在打开 DOM 后才创建选区服务。沿用真实的缓冲区、搜索插件和选区事件。
            const core = frontend['xtermCore']
            core._selectionService = {
                selectionText: '',
                setSelection (column: number, row: number, length: number) {
                    this.selectionText = terminal.buffer.active.getLine(row)!.translateToString(false, column, column + length)
                    core._onSelectionChange.fire()
                },
                clearSelection () { this.setSelection(0, 0, 0) },
            }
            await new Promise<void>(resolve => terminal.write('match first second', resolve))

            frontend[find]('match')
            assert.equal(frontend.getSelection(), 'match')
            assert.deepEqual(copied, [])
            terminal.select(6, 0, 5)
            assert.deepEqual(copied, ['first'])

            frontend[find]('missing')
            assert.equal(frontend.getSelection(), '')
            terminal.select(12, 0, 6)
            assert.deepEqual(copied, ['first', 'second'])
        })
    }
})
