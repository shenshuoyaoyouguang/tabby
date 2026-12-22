import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import test, { TestContext } from 'node:test'
import { Injector } from '@angular/core'
import {
    SFTP_LOCAL_FILES_PROVIDER, SFTP_LOCAL_OPERATION_CONTEXT_PROVIDER, SftpLocalFiles,
    SftpLocalFilesProvider, SftpLocalGeneration, SftpLocalOperationContext, SftpLocalRootGrant,
} from 'tabby-core'
import { ElectronSftpLocalFiles } from '../src/services/sftpLocalFiles.service'
import { ElectronSftpLocalFilesRegistry } from '../src/services/sftpLocalFilesRegistry.ts'

function windowInjector (files: SftpLocalFilesProvider): Injector {
    return Injector.create({ providers: [{ provide: SFTP_LOCAL_FILES_PROVIDER, useValue: files }] })
}

function tab (parent: Injector) {
    const scope = Injector.create({ parent, providers: [SFTP_LOCAL_OPERATION_CONTEXT_PROVIDER] })
    return { scope, owner: scope.get(SftpLocalOperationContext) }
}

function connect (owner: SftpLocalOperationContext): SftpLocalGeneration {
    const reference = owner.beginGeneration()
    owner.activateGeneration(reference)
    return reference
}

async function fixture (t: TestContext) {
    const base = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), 'sftp-local-test-'))
    t.after(() => fs.rm(base, { force: true, recursive: true }))
    const root = path.join(base, 'allowed')
    const outside = path.join(base, 'outside')
    for (const [directory, text] of [[root, 'allowed-data'], [outside, 'outside-data']]) {
        await fs.mkdir(directory)
        await fs.writeFile(path.join(directory, 'file'), text)
    }
    const touches: string[] = []
    const filesystem = {
        lstat: t.mock.fn<typeof fs.lstat>((p, options) => { touches.push(String(p)); return fs.lstat(p, options) }),
        realpath: t.mock.fn<typeof fs.realpath>((p, options) => { touches.push(String(p)); return fs.realpath(p, options) }),
        open: t.mock.fn<typeof fs.open>((p, flags, mode) => { touches.push(String(p)); return fs.open(p, flags, mode) }),
        opendir: t.mock.fn<typeof fs.opendir>((p, options) => { touches.push(String(p)); return fs.opendir(p, options) }),
    }
    const files = new ElectronSftpLocalFilesRegistry(async () => root, filesystem)
    const window = windowInjector(files)
    const { owner, scope } = tab(window)
    t.after(() => scope.destroy())
    const reference = connect(owner)
    const operations = owner.captureFiles()
    const grant = await operations.authorizeRoot()
    assert.ok(grant)
    return { root, outside, touches, files, filesystem, window, owner, reference, operations, grant }
}

function requests (files: SftpLocalFiles, grant: SftpLocalRootGrant): Promise<unknown>[] {
    return [
        files.enumerate(grant, '', { maxEntries: 4 }),
        files.lstat(grant, 'file'),
        files.readBounded(grant, 'file', 16),
        files.createExclusive(grant, 'new'),
        files.writeApprovedExisting(grant, 'file', { size: 12, mtimeMs: 0 }),
    ]
}

async function denyAll (files: SftpLocalFiles, grant: SftpLocalRootGrant, code: string) {
    await Promise.all(requests(files, grant).map(result => assert.rejects(result, { code })))
}

test('grant request metadata neither substitutes the selected root nor enables replacement or creation', async t => {
    const { operations, grant, root, outside, touches } = await fixture(t)
    const substituted = { ...grant, root: outside, canonicalRoot: outside, capabilities: ['replace'], ownerId: 'other', generation: 99 }
    assert.deepEqual(Object.keys(grant), ['grantId'])
    touches.length = 0
    await assert.rejects(operations.writeApprovedExisting(substituted, 'file', { size: 12, mtimeMs: 0 }), { code: 'local-capability-unsupported' })
    assert.deepEqual(touches, [])
    assert.deepEqual((await operations.enumerate(substituted, '', { maxEntries: 4 })).map(entry => entry.relative), ['file'])
    assert.equal((await operations.lstat(substituted, 'file')).size, 12)
    assert.equal(Buffer.from(await operations.readBounded(substituted, 'file', 12)).toString(), 'allowed-data')
    touches.length = 0
    assert.deepEqual(await operations.capabilities(), { supported: true, exclusiveCreate: false })
    await assert.rejects(operations.createExclusive(substituted, 'new'), { code: 'local-capability-unsupported' })
    assert.deepEqual(touches, [])
    await assert.rejects(fs.access(path.join(root, 'new')), { code: 'ENOENT' })
    assert.deepEqual(await fs.readdir(outside), ['file'])
})

test('same-window Tab, separate window registry, stale generations, and revoke deny before filesystem access', async t => {
    const { operations, grant, files, filesystem, window, owner, outside, reference, touches } = await fixture(t)
    const otherTab = tab(window)
    const otherWindow = tab(windowInjector(new ElectronSftpLocalFilesRegistry(async () => outside, filesystem)))
    t.after(() => otherTab.scope.destroy())
    t.after(() => otherWindow.scope.destroy())
    connect(otherTab.owner)
    connect(otherWindow.owner)
    const sameWindowFiles = otherTab.owner.captureFiles()
    const otherWindowFiles = otherWindow.owner.captureFiles()
    const ownerSpoof = { ...grant, ownerId: 'spoofed', generation: 1, root: outside, capabilities: ['replace'] }
    touches.length = 0
    await denyAll(sameWindowFiles, grant, 'invalid-local-grant')
    await denyAll(otherWindowFiles, grant, 'invalid-local-grant')
    await assert.rejects(sameWindowFiles.revokeRoot(grant.grantId), { code: 'invalid-local-grant' })
    assert.throws(() => files.bind({ ...reference } as SftpLocalGeneration), { code: 'invalid-local-grant' })
    const pending = owner.beginGeneration()
    assert.throws(() => owner.captureFiles(), { code: 'invalid-local-grant' })
    assert.throws(() => files.bind(pending), { code: 'invalid-local-grant' })
    owner.activateGeneration(reference)
    assert.throws(() => owner.captureFiles(), { code: 'invalid-local-grant' })
    owner.activateGeneration(pending)
    const newGeneration = owner.captureFiles()
    assert.throws(() => files.bind(reference), { code: 'invalid-local-grant' })
    await denyAll(operations, { ...ownerSpoof, generation: 2 }, 'invalid-local-grant')
    await denyAll(newGeneration, grant, 'invalid-local-grant')
    await denyAll(newGeneration, ownerSpoof, 'invalid-local-grant')
    assert.deepEqual(touches, [])
    const fresh = await newGeneration.authorizeRoot()
    assert.ok(fresh)
    assert.equal((await newGeneration.lstat(fresh, 'file')).kind, 'file')
    await assert.rejects(newGeneration.createExclusive(fresh, 'new'), { code: 'local-capability-unsupported' })
    await newGeneration.revokeRoot(fresh.grantId)
    touches.length = 0
    await denyAll(newGeneration, fresh, 'invalid-local-grant')
    assert.deepEqual(touches, [])
})

test('symlink components, traversal, over-budget reads, and replacement by exclusive create are denied', async t => {
    const { operations, grant, outside, root } = await fixture(t)
    await fs.symlink(outside, path.join(root, 'link'), 'junction')
    await assert.rejects(operations.lstat(grant, '../outside/file'), { code: 'invalid-local-path' })
    await assert.rejects(operations.lstat(grant, 'link/file'), { code: 'invalid-local-path' })
    await assert.rejects(operations.enumerate(grant, '', { maxEntries: 4 }), { code: 'invalid-local-path' })
    await assert.rejects(operations.createExclusive(grant, 'link/new'), { code: 'local-capability-unsupported' })
    await assert.rejects(operations.readBounded(grant, 'file', 11), { code: 'local-budget-exceeded' })
    await assert.rejects(operations.createExclusive(grant, 'file'), { code: 'local-capability-unsupported' })
    assert.equal(await fs.readFile(path.join(root, 'file'), 'utf8'), 'allowed-data')
    assert.deepEqual(await fs.readdir(outside), ['file'])
})

test('enumeration keeps case-distinct names on case-sensitive filesystems', async t => {
    const { root, operations, grant } = await fixture(t)
    await fs.writeFile(path.join(root, 'Case.txt'), 'upper', { flag: 'wx' })
    try {
        await fs.writeFile(path.join(root, 'case.txt'), 'lower', { flag: 'wx' })
    } catch (error) {
        if ((error as { code?: string }).code === 'EEXIST') {
            t.skip('The test filesystem is case-insensitive')
            return
        }
        throw error
    }
    const entries = await operations.enumerate(grant, '', { maxEntries: 4 })
    assert.deepEqual(entries.map(entry => entry.relative).sort(), ['Case.txt', 'case.txt', 'file'])
})

test('exclusive create fails closed when the parent path cannot be opened atomically', async t => {
    const { root, outside, reference } = await fixture(t)
    const parent = path.join(root, 'parent')
    const child = path.join(parent, 'child')
    const movedParent = path.join(root, 'parent-before-swap')
    await fs.mkdir(parent)
    await fs.mkdir(child)
    await fs.mkdir(path.join(outside, 'child'))
    let opens = 0
    const files = new ElectronSftpLocalFilesRegistry(async () => root, {
        lstat: (target, options) => fs.lstat(target, options),
        realpath: (target, options) => fs.realpath(target, options),
        opendir: (target, options) => fs.opendir(target, options),
        open: async (target, flags, mode) => {
            opens++
            return fs.open(target, flags, mode)
        },
    })
    const operations = files.bind(reference)
    const grant = await operations.authorizeRoot()
    assert.ok(grant)
    await assert.rejects(operations.createExclusive(grant, 'parent/child/new-file'), { code: 'local-capability-unsupported' })
    assert.equal(opens, 0)
    assert.deepEqual(await fs.readdir(path.join(outside, 'child')), [])
    assert.deepEqual(await fs.readdir(parent), ['child'])
    await assert.rejects(fs.access(movedParent), { code: 'ENOENT' })
})

test('exclusive create cannot create a file outside the grant if its parent is moved', async t => {
    const { root, outside, reference } = await fixture(t)
    const parent = path.join(root, 'parent')
    const movedParent = path.join(outside, 'moved-parent')
    await fs.mkdir(parent)
    let opens = 0
    const files = new ElectronSftpLocalFilesRegistry(async () => root, {
        lstat: (target, options) => fs.lstat(target, options),
        realpath: (target, options) => fs.realpath(target, options),
        opendir: (target, options) => fs.opendir(target, options),
        open: async (target, flags, mode) => {
            opens++
            return fs.open(target, flags, mode)
        },
    })
    const operations = files.bind(reference)
    const grant = await operations.authorizeRoot()
    assert.ok(grant)
    await assert.rejects(operations.createExclusive(grant, 'parent/new-file'), { code: 'local-capability-unsupported' })
    assert.equal(opens, 0)
    await fs.rename(parent, movedParent)
    await assert.rejects(fs.access(path.join(movedParent, 'new-file')), { code: 'ENOENT' })
})

test('colon is a valid path character outside Windows', async t => {
    const { operations, grant, root } = await fixture(t)
    const relative = 'name:with-colon'
    if (process.platform === 'win32') {
        await assert.rejects(operations.lstat(grant, relative), { code: 'invalid-local-path' })
    } else {
        await fs.writeFile(path.join(root, relative), 'colon')
        assert.equal((await operations.lstat(grant, relative)).size, 5)
    }
})

test('a directory picker response cannot mint a grant after its originating scope closes', async t => {
    const chosen = Promise.withResolvers<string>()
    const stat = t.mock.fn(fs.lstat)
    const realpath = t.mock.fn(fs.realpath)
    const files = new ElectronSftpLocalFilesRegistry(() => chosen.promise, { ...fs, lstat: stat, realpath })
    const { scope, owner } = tab(windowInjector(files))
    connect(owner)
    const opening = owner.captureFiles().authorizeRoot()
    scope.destroy()
    chosen.resolve('/not-a-root')
    await assert.rejects(opening, { code: 'invalid-local-grant' })
    assert.equal(stat.mock.callCount(), 0)
    assert.equal(realpath.mock.callCount(), 0)
})

test('the SFTP root picker shows hidden directories', async () => {
    let selectedOptions: { properties: string[] }|undefined = undefined
    const files = new ElectronSftpLocalFiles({
        dialog: {
            showOpenDialog: async (_window: unknown, options: { properties: string[] }) => {
                selectedOptions = options
                return { canceled: true, filePaths: [] }
            },
        },
    } as never, { getWindow: () => ({}) } as never)
    const { scope, owner } = tab(windowInjector(files))
    connect(owner)
    await owner.captureFiles().authorizeRoot()
    scope.destroy()
    assert.deepEqual(selectedOptions?.properties, ['openDirectory', 'showHiddenFiles'])
})
