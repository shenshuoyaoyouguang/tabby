import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import ts from 'typescript'

const require = createRequire(import.meta.url)

function loadPanel () {
    const source = readFileSync(new URL('../src/components/sftpPanel.component.ts', import.meta.url), 'utf8')
    const compiled = ts.transpileModule(source, { compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2020,
        experimentalDecorators: true,
    } }).outputText
    const module = { exports: {} as any }
    const decorator = () => () => undefined
    const dependencies = {
        '@angular/core': {
            Component: decorator,
            Input: decorator,
            Output: decorator,
            HostListener: decorator,
            Inject: decorator,
            forwardRef: (factory: () => unknown) => factory(),
            EventEmitter: class { emit () {} },
        },
        'tabby-core': {},
        './sftpCreateDirectoryModal.component': {},
    }
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    new Function('require', 'module', 'exports', compiled)((name: string) => {
        if (name in dependencies) { return dependencies[name] }
        if (name === 'constants' || name === 'path') { return require(name) }
        return {}
    }, module, module.exports)
    return module.exports.SFTPPanelComponent as new (...args: any[]) => any
}

test('destroying the SFTP panel closes its owned session wrapper', async () => {
    const SFTPPanelComponent = loadPanel()
    let closeCount = 0
    const errors: string[] = []
    const panel = Object.create(SFTPPanelComponent.prototype)
    panel.sftp = { close: async () => { closeCount++ } }
    panel.sftpReady = true
    panel.observer = { disconnect: () => undefined }
    panel.subscriptions = { unsubscribe: () => undefined }
    panel.updateVisibility = () => undefined
    panel.notifications = { error: (message: string) => errors.push(message) }

    panel.ngOnDestroy()
    await new Promise(resolve => setImmediate(resolve))

    assert.equal(closeCount, 1)
    assert.deepEqual(errors, [])
})
