import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NewFilePublishError, publishNewFile } from '../src/session/sftpPublish.ts'

async function * chunks () {
    yield new Uint8Array([1, 2, 3])
}

test('unknown capability rejects automatic publication before consuming content', async () => {
    let read = false
    async function * input () { read = true; yield new Uint8Array([1]) }
    await assert.rejects(publishNewFile({ kind: 'unsupported' }, '/file', input()), { code: 'unsupported' })
    assert.equal(read, false)
})

test('exclusive creation rejects an external client winning the destination race without writing', async () => {
    const files = new Map([['/file', [9, 9, 9]]])
    let writes = 0
    await assert.rejects(publishNewFile({
        kind: 'exclusiveCreate',
        createExclusive: async path => {
            if (files.has(path)) {
                throw new NewFilePublishError('conflict', 'already-exists')
            }
            return { write: async () => { writes++ }, close: async () => undefined }
        },
    }, '/file', chunks()), { code: 'conflict' })
    assert.deepEqual(files.get('/file'), [9, 9, 9])
    assert.equal(writes, 0)
})

test('exclusive publication awaits close before completing', async () => {
    const result: number[] = []
    let closed = false
    await publishNewFile({
        kind: 'exclusiveCreate',
        createExclusive: async () => ({
            write: async chunk => { result.push(...chunk) },
            close: async () => { await Promise.resolve(); closed = true },
        }),
    }, '/file', chunks())
    assert.equal(closed, true)
    assert.deepEqual(result, [1, 2, 3])
})

test('interrupted exclusive creation preserves the incomplete file and recovery path', async () => {
    let closed = 0, writes = 0
    await assert.rejects(publishNewFile({
        kind: 'exclusiveCreate',
        createExclusive: async () => ({
            write: async () => { writes++; throw new Error('connection lost') },
            close: async () => { closed++ },
        }),
    }, '/file', chunks()), { code: 'incomplete-new-file', recoveryPath: '/file' })
    assert.equal(writes, 1)
    assert.equal(closed, 1)
})

test('atomic no-replace race keeps the external destination and the temporary recovery file', async () => {
    const files = new Map<string, number[]>()
    let closed = false
    await assert.rejects(publishNewFile({
        kind: 'atomicNoReplaceRename',
        createTemporary: async directory => {
            const path = `${directory}/.temporary`
            files.set(path, [])
            return { path, handle: {
                write: async chunk => { files.get(path)!.push(...chunk) },
                close: async () => { closed = true },
            } }
        },
        renameNoReplace: async () => {
            assert.equal(closed, true)
            files.set('/dir/file', [9]) // Another client publishes after our scan/write.
            throw new NewFilePublishError('conflict', 'already-exists')
        },
    }, '/dir/file', chunks()), { code: 'conflict', recoveryPath: '/dir/.temporary' })
    assert.deepEqual(files.get('/dir/file'), [9])
    assert.deepEqual(files.get('/dir/.temporary'), [1, 2, 3])
})

test('a successful no-replace rename is committed even if cancellation arrives afterward', async () => {
    let cancelled = false
    const files = new Map<string, number[]>()
    await publishNewFile({
        kind: 'atomicNoReplaceRename',
        createTemporary: async directory => ({ path: `${directory}/.temporary`, handle: {
            write: async chunk => { files.set('/dir/.temporary', [...(files.get('/dir/.temporary') ?? []), ...chunk]) },
            close: async () => undefined,
        } }),
        renameNoReplace: async (source, destination) => {
            files.set(destination, files.get(source)!)
            files.delete(source)
            cancelled = true
        },
    }, '/dir/file', chunks(), () => {
        if (cancelled) { throw new Error('cancelled') }
    })
    assert.deepEqual(files.get('/dir/file'), [1, 2, 3])
    assert.equal(files.has('/dir/.temporary'), false)
})

test('temporary creation errors are surfaced as unconfirmed without guessing a cleanup path', async () => {
    let consumed = false
    async function * input () { consumed = true; yield new Uint8Array([1]) }
    await assert.rejects(publishNewFile({
        kind: 'atomicNoReplaceRename',
        createTemporary: async () => { throw new Error('connection lost after request') },
        renameNoReplace: async () => assert.fail('no temporary file path was returned'),
    }, '/dir/file', input()), error => {
        assert.ok(error instanceof NewFilePublishError)
        assert.equal(error.code, 'publication-unconfirmed')
        assert.equal(error.recoveryPath, undefined)
        return true
    })
    assert.equal(consumed, false)
})

test('cancellation after creation closes the handle but does not delete an unproven path', async () => {
    let checks = 0, closed = 0, writes = 0
    await assert.rejects(publishNewFile({
        kind: 'exclusiveCreate',
        createExclusive: async () => ({
            write: async () => { writes++ }, close: async () => { closed++ },
        }),
    }, '/file', chunks(), () => { if (++checks > 1) { throw new Error('cancelled') } }), {
        code: 'incomplete-new-file', recoveryPath: '/file',
    })
    assert.equal(closed, 1)
    assert.equal(writes, 0)
})
