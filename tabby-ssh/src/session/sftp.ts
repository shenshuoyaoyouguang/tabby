/* eslint-disable @typescript-eslint/no-unused-vars */
import { ReplaySubject, Observable, Subscription, take } from 'rxjs'
import { posix as posixPath } from 'path'
import * as crypto from 'crypto'
import { Injector } from '@angular/core'
import { FileDownload, FileUpload, Logger, LogService } from 'tabby-core'
import * as russh from 'russh'
import { publishNewFile, publishUpload } from './sftpPublish'
import { SFTPCoordinator, SFTPOperation, SFTPOperationOptions } from './sftpCoordinator'

// SSH_FXF_EXCL in SFTP v3. russh accepts this flag but does not export it.
const OPEN_EXCLUSIVE = 0x20
const TRANSFER_DEADLINE_MS = 24 * 60 * 60 * 1000
// russh declares SftpFileType as a const enum, so it is erased from the
// JavaScript module and cannot be read from the namespace at runtime.
const SFTP_DIRECTORY_TYPE = 0
const SFTP_FILE_TYPE = 1
const SFTP_SYMLINK_TYPE = 2

export interface SFTPFile {
    name: string
    fullPath: string
    isDirectory: boolean
    isRegularFile: boolean
    isSymlink: boolean
    mode: number
    size: number
    modified: Date
}

export class SFTPFileHandle {
    position = 0
    private closing?: Promise<void>
    private pending = new Set<Promise<unknown>>()
    private shutdown: () => Promise<void>
    private onAbort = () => { void this.close().catch(() => undefined) }

    constructor (
        private inner: russh.SFTPFile|null,
        private operation?: SFTPOperation,
        private ownsOperation = false,
    ) {
        const shutdown = async () => {
            const current = this.inner
            this.inner = null
            try {
                await current?.shutdown()
            } finally {
                await Promise.allSettled([...this.pending])
            }
        }
        this.shutdown = operation ? operation.track(shutdown) : shutdown
        operation?.signal.addEventListener('abort', this.onAbort, { once: true })
    }

    async read (): Promise<Uint8Array> {
        this.operation?.check()
        if (!this.inner) {
            return new Uint8Array(0)
        }
        return this.completeIO(this.inner.read(256 * 1024))
    }

    async write (chunk: Uint8Array): Promise<void> {
        this.operation?.check()
        if (!this.inner) {
            throw new Error('File handle is closed')
        }
        await this.completeIO(this.inner.writeAll(chunk))
    }

    private async completeIO<T> (io: Promise<T>): Promise<T> {
        this.pending.add(io)
        try {
            const result = await io
            this.operation?.check()
            return result
        } finally {
            this.pending.delete(io)
        }
    }

    close (): Promise<void> {
        this.closing ??= (async () => {
            this.operation?.signal.removeEventListener('abort', this.onAbort)
            try {
                await this.shutdown()
            } finally {
                if (this.ownsOperation) {
                    await this.operation?.release()
                }
            }
        })()
        return this.closing
    }
}

export class SFTPSession {
    get closed$ (): Observable<void> { return this.closed }
    private closed = new ReplaySubject<void>(1)
    private logger: Logger
    private generation: number
    private closedSubscription?: Subscription
    private closing?: Promise<void>

    constructor (
        private sftp: russh.SFTP,
        injector: Injector,
        public readonly coordinator = new SFTPCoordinator(),
        public readonly owner: object = {},
    ) {
        this.generation = coordinator.generation
        this.logger = injector.get(LogService).create('sftp')
        this.closedSubscription = sftp.closed$.pipe(take(1)).subscribe(() => { void this.close().catch(() => undefined) })
    }

    /** Releases only this wrapper's work, never another Tab's shared connection. */
    close (): Promise<void> {
        this.closing ??= (async () => {
            this.closedSubscription?.unsubscribe()
            await this.coordinator.cancelOwner(this.owner)
            this.closed.next()
            this.closed.complete()
        })()
        return this.closing
    }

    /** russh has no verified no-replace/CAS extension adapter yet. Unknown means disabled. */
    get publishCapabilities (): { exclusiveCreate: false, atomicNoReplaceRename: false, conditionalReplace: false } {
        return { exclusiveCreate: false, atomicNoReplaceRename: false, conditionalReplace: false }
    }

    /** Automatic publication never uses upload(), even when the destination appears absent. */
    publishNewFile (path: string, chunks: AsyncIterable<Uint8Array>): Promise<void> {
        return publishNewFile({ kind: 'unsupported' }, path, chunks)
    }

    async readdir (p: string, options?: SFTPOperationOptions): Promise<SFTPFile[]> {
        this.logger.debug('readdir', p)
        return this.coordinator.run('listing', this.options(options, [p]), async () => {
            const entries = await this.sftp.readDirectory(p)
            return entries.map(entry => this._makeFile(posixPath.join(p, entry.name), entry))
        })
    }

    readlink (p: string, options?: SFTPOperationOptions): Promise<string> {
        return this.coordinator.run('listing', this.options(options, [p]), () => this.sftp.readlink(p))
    }

    async stat (p: string, options?: SFTPOperationOptions): Promise<SFTPFile> {
        return this.coordinator.run('listing', this.options(options, [p]), async () => this.statNow(p))
    }

    private async statNow (p: string): Promise<SFTPFile> {
        const stats = await this.sftp.stat(p)
        return this._makeFile(p, { name: posixPath.basename(p), metadata: stats })
    }

    /** Narrow operations for adapters that already hold the coordinator operation. */
    statWithin (p: string, operation: SFTPOperation): Promise<SFTPFile> {
        operation.check()
        return this.statNow(p).then(file => { operation.check(); return file })
    }

    readlinkWithin (p: string, operation: SFTPOperation): Promise<string> {
        operation.check()
        return this.sftp.readlink(p).then(link => { operation.check(); return link })
    }

    async readdirWithin (p: string, operation: SFTPOperation): Promise<SFTPFile[]> {
        operation.check()
        const entries = await this.sftp.readDirectory(p)
        operation.check()
        return entries.map(entry => this._makeFile(posixPath.join(p, entry.name), entry))
    }

    openWithin (p: string, mode: number, operation: SFTPOperation): Promise<SFTPFileHandle> {
        return this.openNow(p, mode, operation)
    }

    async open (p: string, mode: number, options?: SFTPOperationOptions): Promise<SFTPFileHandle> {
        const operation = await this.coordinator.acquire('transfer', this.transferOptions(options, [p]))
        try {
            operation.check()
            const handle = await this.openNow(p, mode, operation, true)
            operation.check()
            return handle
        } catch (error) {
            await operation.release()
            throw error
        }
    }

    private async openNow (p: string, mode: number, operation: SFTPOperation, ownsOperation = false): Promise<SFTPFileHandle> {
        this.logger.debug('open', p, mode)
        const handle = new SFTPFileHandle(await this.sftp.open(p, mode), operation, ownsOperation)
        try {
            operation.check()
            return handle
        } catch (error) {
            await handle.close()
            throw error
        }
    }

    rmdir (p: string, options?: SFTPOperationOptions): Promise<void> {
        return this.coordinator.run('transfer', this.options(options, [p]), () => this.sftp.removeDirectory(p))
    }

    mkdir (p: string, options?: SFTPOperationOptions): Promise<void> {
        return this.coordinator.run('transfer', this.options(options, [p]), () => this.sftp.createDirectory(p))
    }

    rename (oldPath: string, newPath: string, options?: SFTPOperationOptions): Promise<void> {
        return this.coordinator.run('transfer', this.options(options, [oldPath, newPath]), () => this.sftp.rename(oldPath, newPath))
    }

    unlink (p: string, options?: SFTPOperationOptions): Promise<void> {
        return this.coordinator.run('transfer', this.options(options, [p]), () => this.sftp.removeFile(p))
    }

    chmod (p: string, mode: string|number, options?: SFTPOperationOptions): Promise<void> {
        return this.coordinator.run('transfer', this.options(options, [p]), () => this.sftp.chmod(p, mode))
    }

    async upload (path: string, transfer: FileUpload, options?: SFTPOperationOptions): Promise<void> {
        await this.coordinator.run('transfer', this.transferOptions(options, [path]), operation => this.uploadNow(path, transfer, operation))
    }

    private async uploadNow (path: string, transfer: FileUpload, operation: SFTPOperation): Promise<void> {
        this.logger.info('Uploading into', path)
        const directory = posixPath.dirname(path)
        const suffix = crypto.randomBytes(16).toString('hex')
        const tempPath = posixPath.join(directory, `.tabby-upload-${suffix}`)
        const backupPath = posixPath.join(directory, `.tabby-backup-${suffix}`)
        let handle: SFTPFileHandle|undefined = undefined
        let publishing = false
        try {
            handle = await this.openNow(tempPath, russh.OPEN_WRITE | russh.OPEN_CREATE | OPEN_EXCLUSIVE, operation)
            while (true) {
                operation.check()
                const chunk = await transfer.read()
                operation.check()
                if (transfer.isCancelled()) {
                    throw new Error('Upload cancelled')
                }
                if (!chunk.length) {
                    break
                }
                await handle.write(chunk)
            }
            await handle.close()
            operation.check()
            if (transfer.isCancelled()) {
                throw new Error('Upload cancelled')
            }
            publishing = true
            // Explicit uploads retain their existing overwrite semantics. Sync must never call this.
            await publishUpload({
                rename: async (from, to) => { operation.check(); await this.sftp.rename(from, to); operation.check() },
                stat: async p => {
                    operation.check()
                    const result = await this.statNow(p)
                    operation.check()
                    return result
                },
                readdir: async p => {
                    operation.check()
                    const result = await this.sftp.readDirectory(p)
                    operation.check()
                    return result
                },
                unlink: async p => {
                    operation.check()
                    await this.sftp.removeFile(p)
                    operation.check()
                },
            }, tempPath, path, backupPath, (...args) => this.logger.warn(...args), () => operation.check())
            operation.check()
            transfer.close()
        } catch (e) {
            if (handle && !publishing) {
                await handle.close().catch(() => null)
                // Never issue a new delete on a cancelled or stale connection.
                if (!operation.signal.aborted) {
                    await this.sftp.removeFile(tempPath).catch(() => null)
                }
            }
            transfer.setStatus(e instanceof Error ? e.message : String(e))
            transfer.cancel()
            throw e
        }
    }

    async download (path: string, transfer: FileDownload, options?: SFTPOperationOptions): Promise<void> {
        this.logger.info('Downloading', path)
        try {
            await this.coordinator.run('transfer', this.transferOptions(options, [path]), async operation => {
                const handle = await this.openNow(path, russh.OPEN_READ, operation)
                try {
                    while (true) {
                        operation.check()
                        if (transfer.isCancelled()) {
                            throw new Error('Download cancelled')
                        }
                        const chunk = await handle.read()
                        if (!chunk.length) {
                            break
                        }
                        await transfer.write(chunk)
                    }
                } finally {
                    await handle.close()
                }
            })
            transfer.close()
        } catch (e) {
            transfer.setStatus(e instanceof Error ? e.message : String(e))
            transfer.cancel()
            throw e
        }
    }

    private options (options?: SFTPOperationOptions, paths?: string[]): SFTPOperationOptions {
        return { ...options, owner: this.owner, generation: this.generation, paths: paths?.map(p => posixPath.normalize(p)) }
    }

    private transferOptions (options?: SFTPOperationOptions, paths?: string[]): SFTPOperationOptions {
        return {
            ...this.options(options, paths),
            deadline: options?.deadline ?? Date.now() + TRANSFER_DEADLINE_MS,
        }
    }

    private _makeFile (p: string, entry: russh.SFTPDirectoryEntry): SFTPFile {
        return {
            fullPath: p,
            name: posixPath.basename(p),
            isDirectory: entry.metadata.type === SFTP_DIRECTORY_TYPE,
            isRegularFile: entry.metadata.type === SFTP_FILE_TYPE,
            isSymlink: entry.metadata.type === SFTP_SYMLINK_TYPE,
            mode: entry.metadata.permissions ?? 0,
            size: entry.metadata.size,
            modified: new Date((entry.metadata.mtime ?? 0) * 1000),
        }
    }
}
