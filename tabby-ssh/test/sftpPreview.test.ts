import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
    IMAGE_PREVIEW_LIMIT,
    PreviewError,
    readSFTPPreview,
    SFTPPreview,
    TEXT_PREVIEW_LIMIT,
    previewFollowSeconds,
    type PreviewFile,
    type PreviewSource,
} from '../src/session/sftpPreview.ts'

const baseFile: PreviewFile = {
    size: 0,
    modified: new Date(1),
    isDirectory: false,
    isSymlink: false,
    isRegularFile: true,
    fingerprint: 'version-1',
}

interface TestReadOptions { signal: AbortSignal, deadline: number, queue: boolean }
interface ObservedRead { kind: 'stat'|'openRead', options: TestReadOptions }

function sourceFor (initial: Uint8Array, updates?: () => PreviewFile): PreviewSource & {
    reads: number[], closed: number, observed: ObservedRead[]
} {
    const bytes = initial
    let closed = 0
    const reads: number[] = []
    const observed: ObservedRead[] = []
    const source = {
        get reads () { return reads },
        get closed () { return closed },
        get observed () { return observed },
        stat: async (options: TestReadOptions) => {
            observed.push({ kind: 'stat', options })
            return { ...baseFile, size: bytes.length, ...(updates?.() ?? {}) }
        },
        openRead: async (options: TestReadOptions) => {
            observed.push({ kind: 'openRead', options })
            let offset = 0
            return {
                read: async (maxBytes: number) => {
                    assert.ok(maxBytes > 0 && maxBytes <= 256 * 1024)
                    reads.push(maxBytes)
                    const chunk = bytes.slice(offset, offset + maxBytes)
                    offset += chunk.length
                    return chunk
                },
                close: async () => { closed++ },
            }
        },
    }
    return source
}

function readOptions (signal = new AbortController().signal) {
    return { signal, deadline: Date.now() + 10_000, queue: true }
}

function png (width: number, height: number): Uint8Array {
    const data = new Uint8Array(58)
    const view = new DataView(data.buffer)
    data.set([0x89, 80, 78, 71, 13, 10, 26, 10])
    view.setUint32(8, 13)
    data.set([73, 72, 68, 82], 12)
    view.setUint32(16, width)
    view.setUint32(20, height)
    data[24] = 8
    data.set([0, 0, 0], 25)
    view.setUint32(33, 1)
    data.set([73, 68, 65, 84], 37)
    data[41] = 0
    view.setUint32(46, 0)
    data.set([73, 69, 78, 68], 50)
    return data
}

test('bounded text preview reads only the declared file and closes its handle', async () => {
    const bytes = new TextEncoder().encode('first\nsecond')
    const source = sourceFor(bytes)
    const options = readOptions()
    const preview = await readSFTPPreview(source, 'notes.txt', options)
    assert.equal(preview?.content.kind, 'text')
    assert.equal(preview?.content.kind === 'text' && preview.content.text, 'first\nsecond')
    assert.equal(source.closed, 1)
    assert.equal(source.reads.reduce((a, b) => a + b, 0), bytes.length)
    assert.deepEqual(source.observed.map(call => call.kind), ['stat', 'openRead', 'stat'])
    for (const call of source.observed) {
        assert.equal(call.options.signal, options.signal)
        assert.equal(call.options.deadline, options.deadline)
        assert.equal(call.options.queue, true)
    }
})

test('refuses active documents, invalid UTF-8, and unrecognized extensions', async () => {
    await assert.rejects(readSFTPPreview(sourceFor(new TextEncoder().encode('<script>alert(1)</script>')), 'x.txt', readOptions()), PreviewError)
    await assert.rejects(readSFTPPreview(sourceFor(new Uint8Array([0xff])), 'x.txt', readOptions()), PreviewError)
    await assert.rejects(readSFTPPreview(sourceFor(new TextEncoder().encode('hello')), 'x.html', readOptions()), PreviewError)
    await assert.rejects(readSFTPPreview(sourceFor(new TextEncoder().encode('hello')), 'x.bin', readOptions()), PreviewError)
    await assert.rejects(readSFTPPreview(sourceFor(new TextEncoder().encode('<!-- note -->\n<div>markup</div>')), 'x.txt', readOptions()), PreviewError)

    let opens = 0
    const specialFile: PreviewSource = {
        stat: async ({ signal, deadline, queue }) => {
            assert.equal(signal.aborted, false)
            assert.ok(deadline > Date.now())
            assert.equal(queue, true)
            return { ...baseFile, isRegularFile: false, size: 1 }
        },
        openRead: async ({ signal, deadline, queue }) => {
            assert.equal(signal.aborted, false)
            assert.ok(deadline > Date.now())
            assert.equal(queue, true)
            opens++
            throw new Error('must not open a special file')
        },
    }
    await assert.rejects(readSFTPPreview(specialFile, 'pipe.txt', readOptions()), error => error instanceof PreviewError && error.problem === 'unsupported')
    assert.equal(opens, 0)
})

test('enforces text and image byte limits before opening a remote handle', async () => {
    let opens = 0
    const source: PreviewSource = {
        stat: async ({ signal, deadline, queue }) => {
            assert.equal(signal.aborted, false)
            assert.ok(deadline > Date.now())
            assert.equal(queue, true)
            return { ...baseFile, size: TEXT_PREVIEW_LIMIT + 1 }
        },
        openRead: async ({ signal, deadline, queue }) => {
            assert.equal(signal.aborted, false)
            assert.ok(deadline > Date.now())
            assert.equal(queue, true)
            opens++
            throw new Error('must not open')
        },
    }
    await assert.rejects(readSFTPPreview(source, 'large.txt', readOptions()), error => error instanceof PreviewError && error.problem === 'too-large')
    source.stat = async ({ signal, deadline, queue }) => {
        assert.equal(signal.aborted, false)
        assert.ok(deadline > Date.now())
        assert.equal(queue, true)
        return { ...baseFile, size: IMAGE_PREVIEW_LIMIT + 1 }
    }
    await assert.rejects(readSFTPPreview(source, 'large.png', readOptions()), error => error instanceof PreviewError && error.problem === 'too-large')
    assert.equal(opens, 0)
})

test('rejects images with excessive pixels and closes files on parse failures', async () => {
    const source = sourceFor(png(5000, 5000))
    await assert.rejects(readSFTPPreview(source, 'huge.png', readOptions()), error => error instanceof PreviewError && error.problem === 'too-large')
    assert.equal(source.closed, 1)

    const progressiveJpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xc2, 0, 8, 8, 0, 1, 0, 1, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x11, 0xff, 0xd9])
    await assert.rejects(readSFTPPreview(sourceFor(progressiveJpeg), 'progressive.jpg', readOptions()), PreviewError)
})

test('detects file changes during read and cancels reads safely', async () => {
    let stats = 0
    const source = sourceFor(new TextEncoder().encode('before'), () => ({ modified: new Date(++stats > 1 ? 2 : 1) }))
    await assert.rejects(readSFTPPreview(source, 'notes.txt', readOptions()), error => error instanceof PreviewError && error.problem === 'changed')
    assert.equal(source.closed, 1)

    const controller = new AbortController()
    let abortCloses = 0
    const blocked: PreviewSource = {
        stat: async ({ signal, deadline, queue }) => {
            assert.equal(signal, controller.signal)
            assert.ok(deadline > Date.now())
            assert.equal(queue, true)
            return { ...baseFile, size: 1 }
        },
        openRead: async ({ signal, deadline, queue }) => {
            assert.equal(signal, controller.signal)
            assert.ok(deadline > Date.now())
            assert.equal(queue, true)
            return {
                read: async () => { controller.abort(); return new Uint8Array([65]) },
                close: async () => { abortCloses++ },
            }
        },
    }
    await assert.rejects(readSFTPPreview(blocked, 'notes.txt', readOptions(controller.signal)),
        error => error instanceof Error && error.name === 'AbortError')
    assert.equal(abortCloses, 1)
})

test('unversioned files can be previewed after a matching verification read', async () => {
    let opens = 0
    const unversioned: PreviewSource = {
        stat: async ({ signal, deadline, queue }) => {
            assert.equal(signal.aborted, false)
            assert.ok(deadline > Date.now())
            assert.equal(queue, true)
            return { ...baseFile, size: 1, fingerprint: undefined }
        },
        openRead: async ({ signal, deadline, queue }) => {
            assert.equal(signal.aborted, false)
            assert.ok(deadline > Date.now())
            assert.equal(queue, true)
            opens++
            return { read: async () => new Uint8Array([65]), close: async () => undefined }
        },
    }
    const preview = await readSFTPPreview(unversioned, 'notes.txt', readOptions())
    assert.equal(preview?.content.kind === 'text' && preview.content.text, 'A')
    assert.equal(opens, 2)

    let stats = 0
    const rewritten = sourceFor(new TextEncoder().encode('before'), () => ({
        modified: new Date(1), fingerprint: ++stats > 1 ? 'version-2' : 'version-1',
    }))
    await assert.rejects(readSFTPPreview(rewritten, 'notes.txt', readOptions()),
        error => error instanceof PreviewError && error.problem === 'changed')
    assert.equal(rewritten.closed, 1)
})

test('unversioned previews reject content that changes between bounded verification reads', async () => {
    let opens = 0
    const source: PreviewSource = {
        stat: async () => ({ ...baseFile, size: 3, fingerprint: undefined }),
        openRead: async () => {
            const snapshot = new TextEncoder().encode(opens++ === 0 ? 'one' : 'two')
            return { read: async () => snapshot, close: async () => undefined }
        },
    }
    await assert.rejects(readSFTPPreview(source, 'notes.txt', readOptions()),
        error => error instanceof PreviewError && error.problem === 'changed')
    assert.equal(opens, 2)
})

const drain = () => new Promise<void>(resolve => setImmediate(resolve))

test('follow stats on schedule, rereads changed content, and retains stale content on failure', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let version = 1
    let content = 'ok'
    let reads = 0
    let fail = false
    const observed: ObservedRead[] = []
    const source: PreviewSource = {
        stat: async options => {
            observed.push({ kind: 'stat', options })
            if (fail) { throw new Error('offline') }
            return { ...baseFile, size: content.length, modified: new Date(version) }
        },
        openRead: async options => {
            observed.push({ kind: 'openRead', options })
            return {
                read: async () => { reads++; return new TextEncoder().encode(content) },
                close: async () => undefined,
            }
        },
    }
    const disposed: string[] = []
    const preview = new SFTPPreview({
        source,
        name: 'notes.txt',
        seconds: () => 5,
        prepare: async result => {
            assert.equal(result.kind, 'text')
            return result.text
        },
        dispose: result => { disposed.push(result) },
        changed: () => undefined,
    })
    preview.refresh()
    await drain()
    assert.equal(preview.content, 'ok')
    preview.setFollow(true)
    t.mock.timers.tick(5_000)
    await drain()
    assert.equal(reads, 1)

    version++
    content = 'updated'
    t.mock.timers.tick(5_000)
    assert.equal(preview.updating, true)
    assert.equal(preview.content, 'ok')
    await drain()
    assert.equal(preview.content, 'updated')
    assert.equal(reads, 2)
    const automatic = observed.slice(3)
    assert.ok(automatic.length >= 3)
    assert.ok(automatic.every(call => !call.options.queue), 'automatic follow-up stat and reads skip the queue')
    assert.ok(automatic.every(call => call.options.signal instanceof AbortSignal && !call.options.signal.aborted))
    assert.ok(automatic.every(call => Number.isFinite(call.options.deadline) && call.options.deadline > Date.now()))

    fail = true
    t.mock.timers.tick(5_000)
    await drain()
    assert.equal(preview.content, 'updated')
    assert.equal(preview.problem, 'failed')

    fail = false
    t.mock.timers.tick(5_000)
    await drain()
    assert.equal(reads, 3, 'an unchanged stat must not clear stale state without a successful read')
    assert.equal(preview.problem, undefined)

    preview.disconnect()
    assert.equal(preview.problem, 'disconnected')
    assert.equal(preview.content, 'updated')
    preview.close()
    assert.deepEqual(disposed, ['ok', 'updated', 'updated'])
})

test('follow mode rereads unversioned files with unchanged coarse metadata', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let content = 'one', automatic = false, reads = 0
    const source: PreviewSource = {
        stat: async ({ signal, deadline, queue }) => {
            assert.equal(signal.aborted, false)
            assert.ok(deadline > Date.now())
            assert.equal(queue, !automatic)
            return { ...baseFile, size: 3, modified: new Date(1000), fingerprint: undefined }
        },
        openRead: async ({ signal, deadline, queue }) => {
            assert.equal(signal.aborted, false)
            assert.ok(deadline > Date.now())
            assert.equal(queue, !automatic)
            const snapshot = content
            return {
                read: async () => { reads++; return new TextEncoder().encode(snapshot) },
                close: async () => undefined,
            }
        },
    }
    const preview = new SFTPPreview({
        source,
        name: 'notes.txt',
        seconds: () => 2,
        prepare: async result => result.kind === 'text' ? result.text : '',
        dispose: () => undefined,
        changed: () => undefined,
    })
    preview.refresh()
    await drain()
    assert.equal(preview.content, 'one')
    assert.equal(preview.problem, undefined)
    assert.equal(reads, 2, 'an unversioned file is read twice to verify a stable snapshot')
    content = 'two'
    automatic = true
    preview.setFollow(true)
    t.mock.timers.tick(2_000)
    await drain()
    assert.equal(reads, 4, 'follow mode does not deduplicate using coarse metadata')
    assert.equal(preview.content, 'two')
    assert.equal(preview.problem, undefined)
    preview.close()
})

test('timeout and disconnect never publish late prepared content or restart queued work', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const source = sourceFor(new TextEncoder().encode('snapshot'))
    const preparations: { signal: AbortSignal, resolve: (value: string) => void }[] = []
    const disposed: string[] = []
    const preview = new SFTPPreview({
        source,
        name: 'notes.txt',
        seconds: () => 5,
        prepare: (_content, signal) => new Promise<string>(resolve => preparations.push({ signal, resolve })),
        dispose: value => { disposed.push(value) },
        changed: () => undefined,
    })
    preview.refresh()
    await drain()
    preparations[0].resolve('first')
    await drain()
    preview.refresh()
    await drain()
    preview.refresh()
    preview.refresh()

    t.mock.timers.tick(10_000)
    assert.equal(preparations[1].signal.aborted, true)
    assert.equal(preview.problem, 'timeout')
    assert.equal(preview.content, 'first')

    preparations[1].resolve('late timeout')
    await drain()
    assert.equal(preparations.length, 3, 'two refresh clicks leave just one pending')
    preview.disconnect()
    assert.equal(preparations[2].signal.aborted, true)
    preparations[2].resolve('late disconnect')
    await drain()
    t.mock.timers.tick(60_000)
    assert.equal(preparations.length, 3)
    assert.equal(preview.problem, 'disconnected')
    assert.equal(preview.content, 'first')
    preview.close()
    preview.close()
    assert.deepEqual(disposed, ['late timeout', 'late disconnect', 'first'])
})

test('follow interval is clamped to 2–60 seconds', () => {
    assert.equal(previewFollowSeconds(0), 2)
    assert.equal(previewFollowSeconds(600), 60)
    assert.equal(previewFollowSeconds(Number.NaN), 5)
})
