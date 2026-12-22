import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SftpLocalEntry, SftpLocalFiles } from '../../tabby-core/src/api/sftpLocalFiles'
import { SFTPCoordinator } from '../src/session/sftpCoordinator'
import { SftpSync, SyncError, type SyncDirection, type SyncEntry, type SyncRemote } from '../src/session/sftpSync'

interface Item { content: Uint8Array, mtimeMs: number, kind: 'file'|'directory'|'symlink' }
const bytes = (text: string) => new TextEncoder().encode(text)
const problem = (code: string) => new SyncError(code)

function fixture (direction: SyncDirection = 'local-to-remote') {
    const local = new Map<string, Item>()
    const remote = new Map<string, Item>()
    const coordinator = new SFTPCoordinator()
    const grant = { grantId: 'owner-generation-root' }
    let valid = true, writes = 0, closes = 0
    let localScanError = false, remoteScanError = false
    let remoteRace = false, failWrite = false
    let readHook: (() => void)|undefined = undefined
    let enumerateHook: (() => void)|undefined = undefined
    const put = (side: Map<string, Item>, path: string, content: string, mtimeMs = 1) => {
        side.set(path, { content: bytes(content), mtimeMs, kind: 'file' })
    }
    const entry = (side: Map<string, Item>, relative: string): SyncEntry|null => {
        if (!relative) { return { relative, kind: 'directory', size: 0, mtimeMs: 1 } }
        const file = side.get(relative)
        return file ? { relative, kind: file.kind, size: file.content.length, mtimeMs: file.mtimeMs } : null
    }
    const enumerate = (side: Map<string, Item>, parent: string): SyncEntry[] => [...side.keys()]
        .filter(path => path.split('/').slice(0, -1).join('/') === parent).map(path => entry(side, path)!)
    const authorize = (handle: { grantId: string }) => {
        if (!valid || handle.grantId !== grant.grantId) { throw problem('invalid-local-grant') }
    }
    const files: SftpLocalFiles = {
        capabilities: async () => ({ supported: true, exclusiveCreate: true }),
        authorizeRoot: async () => grant,
        revokeRoot: async id => { authorize({ grantId: id }); valid = false },
        lstat: async (handle, path) => {
            authorize(handle)
            const result = entry(local, path)
            if (!result) { throw problem('local-race-or-permission-error') }
            return result as SftpLocalEntry
        },
        enumerate: async (handle, path) => {
            authorize(handle)
            if (localScanError) { throw problem('permission-denied') }
            return enumerate(local, path) as SftpLocalEntry[]
        },
        readBounded: async (handle, path) => {
            authorize(handle)
            readHook?.()
            return local.get(path)!.content.slice()
        },
        createExclusive: async (handle, path) => {
            authorize(handle)
            if (local.has(path)) { throw problem('local-file-exists') }
            local.set(path, { content: new Uint8Array(), mtimeMs: 1, kind: 'file' })
            let closed = false
            return {
                write: async data => {
                    authorize(handle)
                    writes++
                    if (failWrite) { throw problem('disk-full') }
                    local.get(path)!.content = new Uint8Array([...local.get(path)!.content, ...data])
                },
                close: async () => { if (!closed) { closes++; closed = true } },
            }
        },
        writeApprovedExisting: async () => { throw problem('unexpected-overwrite') },
    }
    const source: SyncRemote = {
        capabilities: { exclusiveCreate: true, conditionalReplace: false },
        lstat: async (_root, path, operation) => { operation.check(); return entry(remote, path) },
        enumerate: async (_root, parent, _limit, operation) => {
            operation.check()
            enumerateHook?.()
            if (remoteScanError) { throw problem('permission-denied') }
            return enumerate(remote, parent)
        },
        readBounded: async (_root, path, _limit, operation) => {
            operation.check()
            readHook?.()
            return remote.get(path)!.content.slice()
        },
        publishNewFile: async (_root, path, chunks, operation) => {
            operation.check()
            if (remoteRace) { put(remote, path, 'external winner') }
            if (remote.has(path)) { throw problem('conflict') }
            remote.set(path, { content: new Uint8Array(), mtimeMs: 1, kind: 'file' })
            try {
                for await (const data of chunks) {
                    operation.check()
                    writes++
                    if (failWrite) { throw problem('incomplete-new-file') }
                    remote.get(path)!.content = new Uint8Array([...remote.get(path)!.content, ...data])
                }
            } finally { closes++ }
        },
    }
    const options = { local: files, grant, localRoot: '', remote: source, remoteRoot: '/remote', direction, coordinator }
    return {
        local, remote, coordinator, grant, files, source, options, put,
        engine: new SftpSync(options),
        get writes () { return writes },
        get closes () { return closes },
        revoke: () => { valid = false },
        failScan: (side: 'local'|'remote') => { if (side === 'local') { localScanError = true } else { remoteScanError = true } },
        race: () => { remoteRace = true },
        failWrite: () => { failWrite = true },
        onRead: (hook: () => void) => { readHook = hook },
        onEnumerate: (hook: () => void) => { enumerateHook = hook },
    }
}

test('dry-run scans and hashes but never writes or authorizes writes', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'hello')
    const result = await f.engine.dryRun()
    assert.equal(result.complete, true)
    assert.deepEqual(result.changes, [{ relative: 'a', kind: 'new-file', source: 'local', reason: undefined }])
    assert.equal(f.engine.state, 'dryRunReady')
    assert.equal(f.engine.hasBaseline, true)
    assert.equal(f.writes, 0)
    assert.equal(f.remote.size, 0)
    await assert.rejects(f.engine.execute({ scope: 'additions' }), { code: 'dry-run-required' })
})

test('approved additions publish exclusively, close, and suppress their own echo', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'hello')
    await f.engine.dryRun()
    const approval = f.engine.approveAdditions(['a'])
    assert.equal(f.engine.state, 'awaitingApproval')
    await f.engine.execute(approval)
    assert.equal(f.engine.state, 'completed')
    assert.deepEqual(f.remote.get('a')!.content, bytes('hello'))
    assert.equal(f.closes, 1)
    assert.deepEqual((await f.engine.dryRun()).changes, [])
    await assert.rejects(f.engine.execute(approval), { code: 'dry-run-required' })
})

test('target race leaves the external file intact, never using an overwrite API', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'ours')
    await f.engine.dryRun()
    const approval = f.engine.approveAdditions(['a'])
    f.race()
    await assert.rejects(f.engine.execute(approval), { code: 'conflict' })
    assert.equal(f.engine.state, 'conflict')
    assert.equal(f.writes, 0)
    assert.deepEqual(f.remote.get('a')!.content, bytes('external winner'))
})

test('a target appearing before publication is revalidated and not replaced', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'ours')
    await f.engine.dryRun()
    const approval = f.engine.approveAdditions(['a'])
    f.put(f.remote, 'a', 'theirs')
    await assert.rejects(f.engine.execute(approval), { code: 'target-exists' })
    assert.equal(f.writes, 0)
    assert.deepEqual(f.remote.get('a')!.content, bytes('theirs'))
})

test('missing exclusive capability blocks approval, including overwrite-only servers', async () => {
    const f = fixture()
    f.source.capabilities.exclusiveCreate = false
    f.put(f.local, 'a', 'ours')
    await f.engine.dryRun()
    assert.throws(() => f.engine.approveAdditions(['a']), { code: 'exclusive-create-unsupported' })
    assert.equal(f.writes, 0)
})

test('losing exclusive capability between approval and execution fails closed', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'ours')
    await f.engine.dryRun()
    const approval = f.engine.approveAdditions(['a'])
    f.source.capabilities.exclusiveCreate = false
    await assert.rejects(f.engine.execute(approval), { code: 'exclusive-create-unsupported' })
    assert.equal(f.writes, 0)
})

test('same-size same-mtime source changes are detected by content revalidation', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'ours')
    await f.engine.dryRun()
    const approval = f.engine.approveAdditions(['a'])
    f.put(f.local, 'a', 'evil')
    await assert.rejects(f.engine.execute(approval), { code: 'source-changed' })
    assert.equal(f.writes, 0)
})

test('existing modifications cannot use the old overwrite publisher or an addition approval', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'old')
    f.put(f.remote, 'a', 'old')
    await f.engine.dryRun()
    f.put(f.local, 'a', 'new', 2)
    assert.equal((await f.engine.dryRun()).changes[0].kind, 'modified-local')
    assert.throws(() => f.engine.approveAdditions(['a']), { code: 'dry-run-required' })
    assert.throws(() => f.engine.approveExisting('a'), { code: 'approved-replacement-unsupported' })
    assert.equal(f.writes, 0)
    assert.deepEqual(f.remote.get('a')!.content, bytes('old'))
})

test('both-side content changes conflict and deletion never propagates', async () => {
    const f = fixture()
    for (const path of ['a', 'b']) { f.put(f.local, path, 'old'); f.put(f.remote, path, 'old') }
    await f.engine.dryRun()
    f.put(f.local, 'a', 'one', 2)
    f.put(f.remote, 'a', 'two', 2)
    f.local.delete('b')
    const result = await f.engine.dryRun()
    assert.deepEqual(result.changes.map(change => [change.relative, change.kind]), [['a', 'conflict'], ['b', 'deleted-local']])
    assert.equal(f.engine.state, 'conflict')
    assert.equal(f.writes, 0)
    assert.equal(f.remote.has('b'), true)
})

test('deleting a previously synchronized target does not authorize automatic recreation', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'old'); f.put(f.remote, 'a', 'old')
    await f.engine.dryRun()
    f.remote.delete('a')
    const result = await f.engine.dryRun()
    assert.equal(result.changes[0].kind, 'deleted-remote')
    assert.throws(() => f.engine.approveAdditions(['a']), { code: 'dry-run-required' })
})

test('a file deleted on both sides is already converged', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'same'); f.put(f.remote, 'a', 'same')
    await f.engine.dryRun()
    f.local.delete('a'); f.remote.delete('a')
    const result = await f.engine.dryRun()
    assert.deepEqual(result.changes, [])
    assert.equal(f.engine.state, 'dryRunReady')
})

test('files inside new directories are unsupported until the destination parent exists', async () => {
    const f = fixture()
    f.local.set('new-dir', { content: bytes(''), mtimeMs: 1, kind: 'directory' })
    f.put(f.local, 'new-dir/file', 'new')
    const result = await f.engine.dryRun()
    assert.equal(result.changes.find(change => change.relative === 'new-dir')?.kind, 'unsupported')
    assert.deepEqual(result.changes.find(change => change.relative === 'new-dir/file'), {
        relative: 'new-dir/file', kind: 'unsupported', source: 'local', reason: 'destination-parent-unavailable',
    })
    assert.throws(() => f.engine.approveAdditions(['new-dir/file']), { code: 'dry-run-required' })
})

test('files under a non-directory destination parent are unsupported', async () => {
    const f = fixture()
    f.local.set('blocked', { content: bytes(''), mtimeMs: 1, kind: 'directory' })
    f.put(f.local, 'blocked/file', 'new')
    f.put(f.remote, 'blocked', 'existing file')
    const result = await f.engine.dryRun()
    assert.equal(result.changes.find(change => change.relative === 'blocked')?.kind, 'conflict')
    assert.deepEqual(result.changes.find(change => change.relative === 'blocked/file'), {
        relative: 'blocked/file', kind: 'unsupported', source: 'local', reason: 'destination-parent-unavailable',
    })
    assert.throws(() => f.engine.approveAdditions(['blocked/file']), { code: 'dry-run-required' })
})

test('same-side uniquely matched strong content produces a rename hint, never automatic rename', async () => {
    const f = fixture()
    f.put(f.local, 'old', 'same'); f.put(f.remote, 'old', 'same')
    await f.engine.dryRun()
    f.local.delete('old'); f.put(f.local, 'new', 'same')
    const result = await f.engine.dryRun()
    assert.equal(result.changes.find(change => change.relative === 'new')?.kind, 'possible-rename')
    assert.equal(result.changes.find(change => change.relative === 'new')?.previousPath, 'old')
    assert.throws(() => f.engine.approveAdditions(['new']), { code: 'dry-run-required' })
    assert.equal(f.remote.has('old'), true)
})

test('two-way mode is dry-run only without a conditional publication adapter', async () => {
    const f = fixture('two-way')
    f.put(f.local, 'a', 'new')
    assert.equal((await f.engine.dryRun()).complete, true)
    assert.throws(() => f.engine.approveAdditions(['a']), { code: 'two-way-execution-unsupported' })
    f.source.capabilities.conditionalReplace = true
    // Advertising a flag alone is not an implemented CAS algorithm.
    assert.throws(() => f.engine.approveAdditions(['a']), { code: 'two-way-execution-unsupported' })
    assert.equal(f.writes, 0)
})

test('invalid grants are rejected before scanning and cannot be forged through a grant DTO', async () => {
    const f = fixture()
    const engine = new SftpSync({ ...f.options, grant: { grantId: 'another-owner' } })
    assert.equal((await engine.dryRun()).complete, false)
    assert.equal(engine.state, 'revoked')
    assert.equal(f.writes, 0)
})

test('grant revocation after batch confirmation prevents remote writes too', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'new')
    await f.engine.dryRun()
    const approval = f.engine.approveAdditions(['a'])
    f.revoke()
    await assert.rejects(f.engine.execute(approval), { code: 'invalid-local-grant' })
    assert.equal(f.engine.state, 'revoked')
    assert.equal(f.engine.hasBaseline, false)
    assert.equal(f.writes, 0)
})

for (const side of ['local', 'remote'] as const) {
    test(`${side} scan errors make the entire dry-run incomplete and invalidate prior approval`, async () => {
        const f = fixture()
        f.put(f.local, 'a', 'new')
        await f.engine.dryRun()
        const approval = f.engine.approveAdditions(['a'])
        f.failScan(side)
        const result = await f.engine.dryRun()
        assert.equal(result.complete, false)
        assert.deepEqual(result.changes, [])
        await assert.rejects(f.engine.execute(approval), { code: 'dry-run-required' })
        assert.equal(f.writes, 0)
    })
}

test('case collisions across roots block writes even without provider case metadata', async () => {
    const f = fixture()
    f.put(f.local, 'README', 'ours'); f.put(f.remote, 'readme', 'theirs')
    const result = await f.engine.dryRun()
    assert.equal(result.complete, false)
    assert.equal(result.reason, 'case-collision')
    assert.equal(f.writes, 0)
})

test('unsafe listing paths and symlinks fail closed', async () => {
    for (const path of ['../outside', '/outside', 'bad\\name', 'bad\u0000name', 'bad//name']) {
        const f = fixture()
        f.source.enumerate = async () => [{ relative: path, kind: 'file', size: 1, mtimeMs: 1 }]
        assert.equal((await f.engine.dryRun()).complete, false)
        assert.equal(f.writes, 0)
    }
    const f = fixture()
    f.remote.set('link', { content: bytes(''), mtimeMs: 1, kind: 'symlink' })
    assert.equal((await f.engine.dryRun()).reason, 'symlink-unsupported')
})

test('entry, depth, byte, hash and per-file budgets never turn partial scans into writable plans', async () => {
    for (const budget of [{ maxEntries: 1 }, { maxBytes: 1 }]) {
        const f = fixture()
        f.put(f.local, 'a', '12'); f.put(f.local, 'b', '34')
        const engine = new SftpSync({ ...f.options, budget })
        assert.equal((await engine.dryRun()).complete, false)
        assert.throws(() => engine.approveAdditions(['a']), { code: 'dry-run-required' })
    }
    const f = fixture()
    f.local.set('dir', { content: bytes(''), mtimeMs: 1, kind: 'directory' })
    f.put(f.local, 'dir/a', '12')
    const deep = new SftpSync({ ...f.options, budget: { maxDepth: 1 } })
    assert.equal((await deep.dryRun()).complete, false)
    for (const budget of [{ hashBytes: 1 }, { fileBytes: 1 }]) {
        const engine = new SftpSync({ ...f.options, budget })
        const result = await engine.dryRun()
        assert.equal(result.complete, true)
        assert.deepEqual(result.changes.find(change => change.relative === 'dir/a'), {
            relative: 'dir/a', kind: 'unsupported', source: 'local', reason: 'strong-source-fingerprint-required',
        })
        assert.throws(() => engine.approveAdditions(['dir/a']), { code: 'dry-run-required' })
    }
    assert.equal(f.writes, 0)
})

test('multi-file approval fails before copying when any addition has only a stat fingerprint', async () => {
    const f = fixture()
    f.put(f.local, 'small', 'x')
    f.put(f.local, 'too-large-for-budget', 'xx')
    const engine = new SftpSync({ ...f.options, budget: { hashBytes: 1 } })
    const result = await engine.dryRun()
    assert.equal(result.changes.find(change => change.relative === 'small')?.kind, 'new-file')
    assert.deepEqual(result.changes.find(change => change.relative === 'too-large-for-budget'), {
        relative: 'too-large-for-budget', kind: 'unsupported', source: 'local', reason: 'strong-source-fingerprint-required',
    })
    assert.throws(() => engine.approveAdditions(['small', 'too-large-for-budget']), { code: 'dry-run-required' })
    assert.equal(f.writes, 0)
    assert.equal(f.remote.size, 0)
})

test('pause during scan stops old operations and discards the baseline and authorization', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'new')
    f.onEnumerate(() => f.engine.pause())
    const result = await f.engine.dryRun()
    assert.equal(result.complete, false)
    assert.equal(f.engine.state, 'paused')
    assert.equal(f.engine.hasBaseline, false)
    assert.throws(() => f.engine.approveAdditions(['a']), { code: 'cancelled' })
    assert.equal(f.writes, 0)
})

test('reconnect invalidates all prior approvals and baseline rather than resuming writes', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'new')
    await f.engine.dryRun()
    const approval = f.engine.approveAdditions(['a'])
    await f.coordinator.invalidate()
    await assert.rejects(f.engine.execute(approval), { code: 'stale' })
    assert.equal(f.engine.state, 'stale')
    assert.equal(f.engine.hasBaseline, false)
    assert.equal(f.writes, 0)
})

test('reconnect during source revalidation prevents starting publication', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'new')
    await f.engine.dryRun()
    const approval = f.engine.approveAdditions(['a'])
    f.onRead(() => { void f.coordinator.invalidate() })
    await assert.rejects(f.engine.execute(approval), { code: 'stale' })
    assert.equal(f.engine.state, 'stale')
    assert.equal(f.writes, 0)
})

test('restart cannot restore another instance approval, baseline, or mutable grant DTO', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'new')
    await f.engine.dryRun()
    const approval = f.engine.approveAdditions(['a'])
    const restarted = new SftpSync(f.options)
    assert.equal(restarted.hasBaseline, false)
    await assert.rejects(restarted.execute(approval), { code: 'dry-run-required' })
    f.grant.grantId = 'tampered-after-construction'
    assert.equal((await f.engine.dryRun()).complete, false)
    assert.equal(f.writes, 0)
})

test('per-path locks prevent racing an existing panel or Edit locally transfer', async () => {
    const f = fixture()
    f.put(f.local, 'a', 'new')
    await f.engine.dryRun()
    const approval = f.engine.approveAdditions(['a'])
    const held = await f.coordinator.acquire('transfer', {
        owner: {}, generation: f.coordinator.generation, paths: ['/remote/a'],
    })
    try {
        await assert.rejects(f.engine.execute(approval), { code: 'busy' })
        assert.equal(f.writes, 0)
    } finally { await held.release() }
})

test('remote-to-local additions use createExclusive and close the local handle', async () => {
    const f = fixture('remote-to-local')
    f.put(f.remote, 'a', 'new')
    await f.engine.dryRun()
    await f.engine.execute(f.engine.approveAdditions(['a']))
    assert.deepEqual(f.local.get('a')!.content, bytes('new'))
    assert.equal(f.closes, 1)
})

test('remote-to-local additions are unsupported when the local provider cannot safely create files', async () => {
    const f = fixture('remote-to-local')
    f.files.capabilities = async () => ({ supported: true, exclusiveCreate: false })
    f.put(f.remote, 'a', 'new')
    const result = await f.engine.dryRun()
    assert.deepEqual(result.changes, [{
        relative: 'a', kind: 'unsupported', source: 'remote', reason: 'local-capability-unsupported',
    }])
    assert.throws(() => f.engine.approveAdditions(['a']), { code: 'dry-run-required' })
    assert.equal(f.writes, 0)
    assert.equal(f.local.has('a'), false)
})

test('remote-to-local target races preserve existing content', async () => {
    const f = fixture('remote-to-local')
    f.put(f.remote, 'a', 'new')
    await f.engine.dryRun()
    const approval = f.engine.approveAdditions(['a'])
    f.put(f.local, 'a', 'winner')
    await assert.rejects(f.engine.execute(approval), { code: 'local-file-exists' })
    assert.deepEqual(f.local.get('a')!.content, bytes('winner'))
    assert.equal(f.writes, 0)
})

test('interrupted local creation preserves a recovery file, closes, and prevents restart on the same engine', async () => {
    const f = fixture('remote-to-local')
    f.put(f.remote, 'a', 'new')
    await f.engine.dryRun()
    const approval = f.engine.approveAdditions(['a'])
    f.failWrite()
    await assert.rejects(f.engine.execute(approval), { code: 'incomplete-new-file' })
    assert.equal(f.local.has('a'), true)
    assert.equal(f.closes, 1)
    assert.equal(f.engine.state, 'partial')
    await assert.rejects(f.engine.dryRun(), { code: 'cleanup-required' })
})

test('local close failures retain the incomplete file recovery path', async () => {
    const f = fixture('remote-to-local')
    f.put(f.remote, 'a', 'new')
    const createExclusive = f.files.createExclusive.bind(f.files)
    f.files.createExclusive = async (...args) => {
        const handle = await createExclusive(...args)
        return { ...handle, close: async () => { await handle.close(); throw problem('close-failed') } }
    }
    await f.engine.dryRun()
    const approval = f.engine.approveAdditions(['a'])
    await assert.rejects(f.engine.execute(approval), error =>
        error instanceof SyncError && error.code === 'incomplete-new-file' && error.recoveryPath === 'a')
    assert.deepEqual(f.engine.lastProblem, { code: 'incomplete-new-file', recoveryPath: 'a' })
})

test('bounded task deadlines abort scans rather than granting permission from late results', async () => {
    const f = fixture()
    f.source.enumerate = async (_root, _parent, _limit, operation) => new Promise(resolve => {
        operation.signal.addEventListener('abort', () => resolve([]), { once: true })
    })
    const engine = new SftpSync({ ...f.options, budget: { scanMs: 10 } })
    const result = await engine.dryRun()
    assert.equal(result.complete, false)
    assert.equal(f.writes, 0)
})

test('Web unsupported capability is not treated as an empty local root', async () => {
    const f = fixture()
    f.files.capabilities = async () => ({ supported: false, reason: 'web-local-files-unsupported' })
    const result = await f.engine.dryRun()
    assert.equal(result.complete, false)
    assert.equal(result.reason, 'web-local-files-unsupported')
    assert.equal(f.engine.state, 'unsupported')
})
