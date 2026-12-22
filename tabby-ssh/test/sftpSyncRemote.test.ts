import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import ts from 'typescript'

const require = createRequire(import.meta.url)

function load (file: string, dependencies: Record<string, any>) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8')
    const output = ts.transpileModule(source, { compilerOptions: {
        module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020,
    } }).outputText
    const module = { exports: {} as any }
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    new Function('require', 'module', 'exports', output)((name: string) => {
        if (name in dependencies) { return dependencies[name] }
        if (name === 'path') { return require(name) }
        throw new Error(`Unexpected import: ${name}`)
    }, module, module.exports)
    return module.exports
}

const { SFTPSyncRemote, createSFTPSyncRemote } = load('../src/session/sftpSyncRemote.ts', {
    russh: { OPEN_READ: 1 },
    './sftp': {},
    './sftpPublish': {
        publishNewFile: async (target: any) => {
            if (target.kind === 'unsupported') { throw new Error('unsupported') }
        },
        NewFilePublishError: class extends Error {
            code: string
            constructor (code: string, message: string) { super(message); this.code = code }
        },
    },
    './sftpSync': { SyncError: class SyncError extends Error { constructor (code: string) { super(code); this.code = code } code: string } },
})

test('production adapter and its mapping reference stay disabled without verified bounded no-follow primitives', () => {
    assert.equal(createSFTPSyncRemote({} as never), undefined)
    assert.throws(() => new SFTPSyncRemote({} as never), { code: 'remote-sync-unsupported' })
})
