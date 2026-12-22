import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import ts from 'typescript'
import type { SftpLocalFiles, SftpLocalRootGrant } from '../../tabby-core/src/api/sftpLocalFiles.ts'
import type { SSHSyncPanelComponent } from '../src/components/sshSyncPanel.component.ts'
import { SFTPCoordinator } from '../src/session/sftpCoordinator.ts'
import { SftpSync, SyncError, type SyncEntry, type SyncRemote } from '../src/session/sftpSync.ts'

const source = readFileSync(new URL('../src/components/sshSyncPanel.component.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, experimentalDecorators: true,
} })
const componentModule: { exports: { SSHSyncPanelComponent?: typeof SSHSyncPanelComponent } } = { exports: {} }
const decorator = () => () => undefined
// Exercise component handlers without Angular's webpack asset imports; the sync engine is real.
// eslint-disable-next-line @typescript-eslint/no-implied-eval
new Function('require', 'module', 'exports', outputText)((name: string) => {
    if (name === '@angular/core') {
        return {
            Component: decorator, Input: decorator, Output: decorator, HostListener: decorator,
            ChangeDetectionStrategy: { OnPush: 0 }, EventEmitter: class { emit (): void { return undefined } },
        }
    }
    if (name === '@biesbjerg/ngx-translate-extract-marker') { return { marker: (label: string) => label } }
    if (name === '../session/sftpSync') { return { SftpSync, SyncError } }
    if (name.endsWith('.pug') || name.endsWith('.scss')) { return '' }
    throw new Error(`Unexpected import: ${name}`)
}, componentModule, componentModule.exports)

const encode = (text: string) => new TextEncoder().encode(text)
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

function fixture (remoteSupported = true, exclusiveCreate = false) {
    const panel = new componentModule.exports.SSHSyncPanelComponent!({ markForCheck: () => undefined } as never)
    const abort = new AbortController()
    const coordinator = new SFTPCoordinator()
    const localEntries = new Map([['shared.txt', 'local']])
    const remoteEntries = new Map([['remote-a.txt', 'one'], ['remote-b.txt', 'two'], ['shared.txt', 'remote']])
    const grants = { picked: 0, revoked: 0 }
    const publications = { count: 0 }
    const roots = new Set<string>()
    const grant = { grantId: 'generation-scoped-grant' }
    const entry = (entries: Map<string, string>, relative: string) => relative ? {
        relative, kind: 'file' as const, size: encode(entries.get(relative)!).length, mtimeMs: 1,
    } : { relative, kind: 'directory' as const, size: 0, mtimeMs: 1 }
    const checkGrant = (value: SftpLocalRootGrant) => assert.equal(value, value.grantId === grant.grantId ? value : grant)
    const local: SftpLocalFiles = {
        capabilities: async () => ({ supported: true, exclusiveCreate: true }),
        authorizeRoot: async () => { grants.picked++; return grant },
        revokeRoot: async id => { assert.equal(id, grant.grantId); grants.revoked++ },
        lstat: async (value, path) => { checkGrant(value); return entry(localEntries, path) },
        enumerate: async value => { checkGrant(value); return [...localEntries.keys()].map(path => entry(localEntries, path)) },
        readBounded: async (value, path) => { checkGrant(value); return encode(localEntries.get(path)!) },
        createExclusive: async (value, path) => {
            checkGrant(value)
            assert.ok(!localEntries.has(path))
            return { write: async bytes => { localEntries.set(path, decode(bytes)) }, close: async () => undefined }
        },
        writeApprovedExisting: async () => assert.fail('Overwriting is never allowed'),
    }
    const remote: SyncRemote = {
        capabilities: { exclusiveCreate, conditionalReplace: false },
        lstat: async (root, path, operation) => {
            roots.add(root); operation.check()
            return !path || remoteEntries.has(path) ? entry(remoteEntries, path) : null
        },
        enumerate: async (_root, _parent, _limit, operation): Promise<SyncEntry[]> => {
            operation.check(); return [...remoteEntries.keys()].map(path => entry(remoteEntries, path))
        },
        readBounded: async (_root, path, _limit, operation) => { operation.check(); return encode(remoteEntries.get(path)!) },
        publishNewFile: async () => { publications.count++ },
    }
    panel.context = { local, remote: remoteSupported ? remote : undefined, coordinator, signal: abort.signal }
    return { panel, abort, coordinator, localEntries, remoteEntries, grants, publications, roots, remote, local }
}

test('dry run lists changes but only the explicitly selected new file is copied', async () => {
    const { panel, localEntries, grants, roots } = fixture()
    await Promise.resolve()
    assert.equal(panel.canScan, false)
    await panel.authorizeRoot()
    assert.equal(grants.picked, 1)
    panel.configure('direction', 'remote-to-local')
    panel.configure('remoteRoot', '/approved-source')
    await panel.dryRun()
    assert.equal(panel.status, 'dryRunReady')
    assert.deepEqual([...roots], ['/approved-source'])
    assert.deepEqual([...localEntries], [['shared.txt', 'local']])
    const shared = panel.changes.find(change => change.relative === 'shared.txt')!
    assert.equal(panel.safetyText(shared), 'Existing files are not overwritten')
    panel.toggleAddition(shared)
    await panel.approveAndRun()
    assert.equal(panel.status, 'dryRunReady')
    panel.toggleAddition(panel.changes.find(change => change.relative === 'remote-b.txt')!)
    await panel.approveAndRun()
    assert.equal(panel.status, 'completed')
    assert.deepEqual([...localEntries], [['shared.txt', 'local'], ['remote-b.txt', 'two']])
    await panel.revoke()
    assert.equal(panel.grant, null)
    assert.equal(grants.revoked, 1)
    assert.equal(panel.status, 'revoked')
    assert.equal(panel.canScan, false)
})

test('missing remote adapter, unsafe uploads, and two-way changes cannot be approved', async () => {
    const unavailable = fixture(false)
    await unavailable.panel.authorizeRoot()
    assert.match(unavailable.panel.unavailable!, /does not support safe folder scanning/)
    assert.equal(unavailable.grants.picked, 0)
    assert.equal(unavailable.panel.canScan, false)
    const { panel, localEntries, remoteEntries, publications } = fixture()
    localEntries.set('for-upload.txt', 'hello')
    await Promise.resolve()
    await panel.authorizeRoot()
    await panel.dryRun()
    assert.ok(panel.changes.some(change => change.relative === 'for-upload.txt' && change.kind === 'new-file'))
    assert.match(panel.writeRestriction!, /preview only/)
    assert.equal(panel.canSelect, false)
    panel.selectAllAdditions()
    await panel.approveAndRun()
    assert.equal(remoteEntries.has('for-upload.txt'), false)
    assert.equal(publications.count, 0, 'unsafe uploads must not reach remote publication')
    panel.configure('direction', 'two-way')
    assert.deepEqual(panel.changes, [])
    await panel.dryRun()
    assert.ok(panel.changes.length > 0)
    assert.match(panel.writeRestriction!, /Two-way/)
    assert.equal(panel.canSelect, false)
})

test('unsupported additions explain fingerprint and destination-parent limits', () => {
    const { panel } = fixture()
    assert.equal(panel.safetyText({ relative: 'large.txt', kind: 'unsupported', reason: 'strong-source-fingerprint-required' }),
        'The source file exceeds the safe verification limit')
    assert.equal(panel.safetyText({ relative: 'nested/file.txt', kind: 'unsupported', reason: 'destination-parent-unavailable' }),
        'Destination folders must exist before copying')
    assert.equal(panel.safetyText({ relative: 'remote.txt', kind: 'unsupported', reason: 'local-capability-unsupported' }),
        'This platform cannot safely create files in the selected local folder')
})

test('context changes revoke the previous local grant and error codes have translated messages', async () => {
    const { panel, grants, abort, coordinator, local, remote } = fixture()
    await Promise.resolve()
    await panel.authorizeRoot()
    const nextAbort = new AbortController()
    panel.context = { local, remote, coordinator, signal: nextAbort.signal }
    assert.equal(grants.revoked, 1)
    panel.error = 'target-exists'
    assert.equal(panel.errorText, 'A target file already exists. Run a new dry run before retrying.')
    panel.error = 'scan-budget-exceeded'
    assert.equal(panel.errorText, 'The scan exceeded its safety limit.')
    abort.abort()
    nextAbort.abort()
})

test('cancel stays disabled while an approved publication is running', async () => {
    const { panel, localEntries, remote, publications } = fixture(true, true)
    localEntries.set('new-file.txt', 'new data')
    let release: () => void = () => undefined
    const blocked = new Promise<void>(resolve => { release = resolve })
    let entered: () => void = () => undefined
    const inPublication = new Promise<void>(resolve => { entered = resolve })
    remote.publishNewFile = async () => {
        publications.count++
        entered()
        await blocked
    }
    await Promise.resolve()
    await panel.authorizeRoot()
    await panel.dryRun()
    panel.selectAllAdditions()
    const execution = panel.approveAndRun()
    await inPublication
    assert.equal(panel.status, 'running')
    assert.equal(panel.canCancel, false)
    panel.cancel()
    assert.equal(panel.status, 'running')
    release()
    await execution
    assert.equal(panel.status, 'completed')
    assert.equal(publications.count, 1)
})

test('pause aborts a pending scan, cancel discards approval, and connection loss clears authorization', async () => {
    const { panel, remote, abort } = fixture()
    const enumerate = remote.enumerate
    let release: () => void = () => undefined
    const blocked = new Promise<void>(resolve => { release = resolve })
    let entered: () => void = () => undefined
    const inEnumeration = new Promise<void>(resolve => { entered = resolve })
    let scanSignal: AbortSignal|undefined = undefined
    remote.enumerate = async (root, path, limit, operation) => {
        scanSignal = operation.signal
        entered()
        await blocked
        return enumerate(root, path, limit, operation)
    }
    await Promise.resolve()
    await panel.authorizeRoot()
    panel.configure('direction', 'remote-to-local')
    const scan = panel.dryRun()
    await inEnumeration
    panel.pause()
    assert.equal(scanSignal?.aborted, true)
    assert.equal(panel.status, 'paused')
    release()
    await scan
    assert.equal(panel.status, 'paused')
    assert.deepEqual(panel.changes, [])
    await panel.dryRun()
    panel.selectAllAdditions()
    assert.equal(panel.selectedAdditions.size, 2)
    panel.cancel()
    assert.equal(panel.status, 'cancelled')
    assert.equal(panel.selectedAdditions.size, 0)
    assert.equal(panel.canSelect, false)
    assert.equal(panel.canScan, true)
    abort.abort()
    assert.equal(panel.grant, null)
    assert.equal(panel.canScan, false)
})
