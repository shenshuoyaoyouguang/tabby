import assert from 'node:assert/strict'
import test from 'node:test'
import { SftpLocalFiles } from 'tabby-core'
import { WebSftpLocalFiles } from '../src/services/sftpLocalFiles.service'

test('web explicitly reports unsupported and denies every local file operation', async () => {
    const files: SftpLocalFiles = new WebSftpLocalFiles().bind()
    assert.deepEqual(await files.capabilities(), { supported: false, reason: 'web-local-files-unsupported' })
    await assert.rejects(files.authorizeRoot(), { code: 'web-local-files-unsupported' })
    await assert.rejects(files.revokeRoot('any'), { code: 'web-local-files-unsupported' })
    await assert.rejects(files.enumerate({ grantId: 'any' }, '', { maxEntries: 1 }), { code: 'web-local-files-unsupported' })
    await assert.rejects(files.lstat({ grantId: 'any' }, ''), { code: 'web-local-files-unsupported' })
    await assert.rejects(files.readBounded({ grantId: 'any' }, '', 1), { code: 'web-local-files-unsupported' })
    await assert.rejects(files.createExclusive({ grantId: 'any' }, ''), { code: 'web-local-files-unsupported' })
    await assert.rejects(files.writeApprovedExisting({ grantId: 'any' }, '', { size: 0, mtimeMs: 0 }), { code: 'web-local-files-unsupported' })
})
