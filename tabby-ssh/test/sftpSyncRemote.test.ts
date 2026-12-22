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

const operation = { signal: new AbortController().signal, check: () => undefined }
const file = (name: string, options: Partial<any> = {}) => ({
    name, fullPath: `/root/${name}`, isDirectory: false, isSymlink: false, mode: 0,
    size: 3, modified: new Date(1000), ...options,
})

test('maps metadata and lists only immediate bounded children', async () => {
    const session = {
        readlinkWithin: async () => { throw new Error('not a link') },
        statWithin: async () => file('item'),
        readdirWithin: async () => [file('a'), file('dir', { isDirectory: true })],
    }
    const remote = new SFTPSyncRemote(session as never)
    assert.deepEqual(await remote.lstat('/root', 'item', operation), {
        relative: 'item', kind: 'file', size: 3, mtimeMs: 1000,
    })
    assert.deepEqual(await remote.enumerate('/root', '', 2, operation), [
        { relative: 'a', kind: 'file', size: 3, mtimeMs: 1000 },
        { relative: 'dir', kind: 'directory', size: 3, mtimeMs: 1000 },
    ])
    await assert.rejects(remote.enumerate('/root', '', 1, operation), /scan-budget-exceeded/)
})

test('bounded read closes the handle on an over-limit response', async () => {
    let closed = 0
    const session = {
        readlinkWithin: async () => { throw new Error('not a link') },
        statWithin: async () => file('item'),
        openWithin: async () => ({
            read: async () => new Uint8Array([1, 2]),
            close: async () => { closed++ },
        }),
    }
    const remote = new SFTPSyncRemote(session as never)
    await assert.rejects(remote.readBounded('/root', 'item', 1, operation), /file-budget-exceeded/)
    assert.equal(closed, 1)
})

test('production adapter stays disabled without verified no-follow primitives', async () => {
    assert.equal(createSFTPSyncRemote({} as never), undefined)
    const remote = new SFTPSyncRemote({} as never)
    assert.deepEqual(remote.capabilities, { exclusiveCreate: false, conditionalReplace: false })
    await assert.rejects(remote.publishNewFile('/root', 'new', (async function * () { yield new Uint8Array([1]) })(), operation), { code: 'unsupported' })
})
