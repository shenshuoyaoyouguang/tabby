import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import ts from 'typescript'
import type { SFTPPreviewModalComponent } from '../src/components/sftpPreviewModal.component'

const source = readFileSync(new URL('../src/components/sftpPreviewModal.component.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true,
} })
const componentModule: { exports: { SFTPPreviewModalComponent?: typeof SFTPPreviewModalComponent } } = { exports: {} }
const decorator = () => () => undefined
const require = createRequire(import.meta.url)
// Exercise editor state and explicit-save confirmation without bootstrapping an Angular view.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
new Function('require', 'module', 'exports', outputText)((name: string) => {
    if (name === '@angular/core') {
        return { ChangeDetectionStrategy: { OnPush: 1 }, Component: decorator }
    }
    if (name === '@angular/common' || name === '@ngx-translate/core') { return {} }
    if (name === '@ng-bootstrap/ng-bootstrap') { return {} }
    if (name === '../session/sftpPreview') { return { PreviewError: class {}, SFTPPreview: class {} } }
    return require(name)
}, componentModule, componentModule.exports)

function createEditor () {
    const closed: unknown[] = []
    let dismissed = false
    const modal = { close: (value: unknown) => closed.push(value), dismiss: () => { dismissed = true } }
    const component = new componentModule.exports.SFTPPreviewModalComponent!(modal as never, { markForCheck: () => undefined } as never)
    return { component, closed, wasDismissed: () => dismissed }
}

test('text editor requires the explicit overwrite confirmation before saving', async () => {
    const { component, closed } = createEditor()
    let saved = ''
    ;(component as any).saveText = async (text: string) => { saved = text }
    ;(component as any).preview = { content: { kind: 'text', text: 'old config' }, setFollow: () => undefined }

    component.startEditing('old config')
    component.editingText = 'new config'
    await component.confirmSave()
    assert.equal(saved, 'new config')
    assert.deepEqual(closed, ['saved'])
})

test('closing an editor with unsaved text asks before discarding', () => {
    const { component, wasDismissed } = createEditor()
    ;(component as any).saveText = async () => undefined
    ;(component as any).preview = { content: { kind: 'text', text: 'original' }, setFollow: () => undefined }

    component.startEditing('original')
    component.editingText = 'changed'
    component.requestClose()
    assert.equal(component.confirmDiscard, true)
    assert.equal(wasDismissed(), false)

    component.discardChanges()
    assert.equal(wasDismissed(), true)
})
