import { posix as posixPath } from 'path'
import { OPEN_READ } from 'russh'
import { NewFilePublishError, publishNewFile as publishNewFileWithTarget } from './sftpPublish'
import type { SFTPOperation } from './sftpCoordinator'
import { SFTPSession, type SFTPFile } from './sftp'
import { SyncError, type SyncEntry, type SyncRemote } from './sftpSync'

/**
 * A sync-only view of an existing SFTP wrapper. It never opens another channel
 * and all I/O runs inside the operation owned by SftpSync.
 *
 * russh exposes no lstat call. We therefore check each path component with
 * readlink before stat and preserve symlink identity when the final component
 * is a link. This is deliberately read-only: russh's SSH_FXF_EXCL forwarding
 * is not verified by its public API or bundled source, so creation stays off.
 */
export class SFTPSyncRemote implements SyncRemote {
    readonly capabilities = { exclusiveCreate: false, conditionalReplace: false }

    constructor (private readonly session: SFTPSession) {
        // russh cannot provide bounded READDIR or no-follow path traversal.
        // Keep this mapping reference unavailable to production callers until
        // the native adapter can satisfy the SyncRemote safety contract.
        throw new SyncError('remote-sync-unsupported')
    }

    async lstat (root: string, relative: string, operation: SFTPOperation): Promise<SyncEntry|null> {
        const path = this.path(root, relative)
        await this.rejectSymlinkParents(root, relative, operation)
        let linked = false
        try {
            await this.session.readlinkWithin(path, operation)
            linked = true
        } catch (error) {
            if (this.isMissing(error)) { return null }
        }
        try {
            const file = await this.session.statWithin(path, operation)
            return this.entry(relative, linked ? { ...file, isSymlink: true, isDirectory: false } : file)
        } catch (error) {
            if (this.isMissing(error)) {
                if (!linked) { return null }
                return { relative, kind: 'symlink', size: 0, mtimeMs: 0 }
            }
            throw error
        }
    }

    async enumerate (root: string, relative: string, maxEntries: number, operation: SFTPOperation): Promise<SyncEntry[]> {
        if (!Number.isSafeInteger(maxEntries) || maxEntries < 1) { throw new SyncError('invalid-budget') }
        const path = this.path(root, relative)
        await this.rejectSymlinkParents(root, relative, operation)
        const entries = await this.session.readdirWithin(path, operation)
        if (entries.length > maxEntries) { throw new SyncError('scan-budget-exceeded') }
        return entries.map(file => {
            const name = file.name
            if (!name || name === '.' || name === '..' || name.includes('/') || /[\\\x00-\x1f\x7f]/.test(name)) {
                throw new SyncError('invalid-listing')
            }
            const child = relative ? `${relative}/${name}` : name
            return this.entry(child, file)
        })
    }

    async readBounded (root: string, relative: string, maxBytes: number, operation: SFTPOperation): Promise<Uint8Array> {
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) { throw new SyncError('invalid-budget') }
        const path = this.path(root, relative)
        await this.rejectSymlinkParents(root, relative, operation)
        try {
            await this.session.readlinkWithin(path, operation)
            throw new SyncError('symlink-unsupported')
        } catch (error) {
            if (error instanceof SyncError) { throw error }
        }
        const handle = await this.session.openWithin(path, OPEN_READ, operation)
        const chunks: Uint8Array[] = []
        let size = 0
        try {
            while (true) {
                operation.check()
                const chunk = await handle.read()
                if (!chunk.length) { break }
                size += chunk.length
                if (size > maxBytes) { throw new SyncError('file-budget-exceeded') }
                chunks.push(chunk)
            }
            const result = new Uint8Array(size)
            let offset = 0
            for (const chunk of chunks) { result.set(chunk, offset); offset += chunk.length }
            return result
        } finally {
            await handle.close()
        }
    }

    async publishNewFile (_root: string, path: string, chunks: AsyncIterable<Uint8Array>, operation: SFTPOperation): Promise<void> {
        operation.check()
        await publishNewFileWithTarget({ kind: 'unsupported' }, path, chunks, () => operation.check()).catch(error => {
            if (error instanceof NewFilePublishError) { throw error }
            throw new NewFilePublishError('unsupported', String(error))
        })
    }

    private path (root: string, relative: string): string {
        const rootParts = typeof root === 'string' && root.startsWith('/') && root !== '/' ? root.substring(1).split('/') : []
        if (typeof root !== 'string' || !root.startsWith('/') || (root !== '/' && root.endsWith('/')) ||
            /[\\\x00-\x1f\x7f]/.test(root) || root !== posixPath.normalize(root) ||
            (!!rootParts.length && rootParts.some(part => !part || part === '.' || part === '..')) ||
            typeof relative !== 'string' || /[\\\x00-\x1f\x7f]/.test(relative) || relative.startsWith('/') ||
            (!!relative && relative.split('/').some(part => !part || part === '.' || part === '..'))) {
            throw new SyncError('invalid-path')
        }
        return root === '/' ? `/${relative}` : posixPath.join(root, relative)
    }

    private async rejectSymlinkParents (root: string, relative: string, operation: SFTPOperation): Promise<void> {
        const parts = relative ? relative.split('/') : []
        const rootParts = root === '/' ? [] : root.substring(1).split('/')
        let current = ''
        for (const part of [...rootParts, ...parts.slice(0, -1)]) {
            current += `/${part}`
            try {
                await this.session.readlinkWithin(current, operation)
                throw new SyncError('symlink-unsupported')
            } catch (error) {
                if (error instanceof SyncError) { throw error }
                // readlink fails for ordinary directories; stat below keeps
                // missing and permission errors distinguishable to the caller.
                try { await this.session.statWithin(current, operation) } catch (statError) {
                    if (this.isMissing(statError)) { throw new SyncError('invalid-path') }
                    throw statError
                }
            }
        }
    }

    private entry (relative: string, file: SFTPFile): SyncEntry {
        return {
            relative,
            kind: file.isSymlink ? 'symlink' : file.isDirectory ? 'directory' : 'file',
            size: Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : 0,
            mtimeMs: file.modified.getTime(),
        }
    }

    private isMissing (error: unknown): boolean {
        if (!error || typeof error !== 'object') { return false }
        const value = error as { code?: unknown, message?: unknown }
        return value.code === 2 || value.code === 'ENOENT' || value.code === 'NO_SUCH_FILE' ||
            typeof value.message === 'string' && /no such file|not found/i.test(value.message)
    }
}

export const SFTP_SYNC_UNSUPPORTED_REASON = 'SFTP sync requires verified lstat/no-follow and bounded READDIR primitives.'

/**
 * The current russh wrapper cannot provide the no-follow guarantees required
 * by SyncRemote: readlink/stat followed by a later open/readdir is TOCTOU-prone.
 * Keep the implementation above as a testable mapping reference, but never
 * expose it as a production sync capability until native primitives exist.
 */
export function createSFTPSyncRemote (_session: SFTPSession): SyncRemote|undefined {
    return undefined
}
