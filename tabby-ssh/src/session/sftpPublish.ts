import { posix as posixPath } from 'path'

/** The SFTP operations publishing needs - kept minimal so that it can be tested without a server */
export interface PublishTarget {
    rename: (oldPath: string, newPath: string) => Promise<void>
    stat: (path: string) => Promise<{ isDirectory: boolean }>
    readdir: (path: string) => Promise<{ name: string }[]>
    unlink: (path: string) => Promise<void>
}

export interface NewFileHandle {
    write: (chunk: Uint8Array) => Promise<void>
    close: () => Promise<void>
}

/** Only a generation-bound adapter proven by a server race fixture may supply a write primitive. */
export type NewFileTarget = { kind: 'unsupported' } | {
    kind: 'exclusiveCreate'
    createExclusive: (path: string) => Promise<NewFileHandle>
} | {
    kind: 'atomicNoReplaceRename'
    createTemporary: (directory: string) => Promise<{ path: string, handle: NewFileHandle }>
    renameNoReplace: (source: string, destination: string) => Promise<void>
}

export class NewFilePublishError extends Error {
    readonly code: 'unsupported'|'conflict'|'incomplete-new-file'|'publication-unconfirmed'
    readonly recoveryPath?: string

    constructor (code: NewFilePublishError['code'], message: string, recoveryPath?: string) {
        super(message)
        this.code = code
        this.recoveryPath = recoveryPath
    }
}

/** Automatic additions only. Never calls ordinary rename, backup, unlink or overwrite upload. */
export async function publishNewFile (
    target: NewFileTarget,
    path: string,
    chunks: AsyncIterable<Uint8Array>,
    check: () => void = () => undefined,
): Promise<void> {
    if (target.kind === 'unsupported') {
        throw new NewFilePublishError('unsupported', 'Server has no verified no-replace publication capability')
    }
    check()
    // Atomic creation, not a preceding stat, must decide whether the target exists.
    const created = await (async (): Promise<{ path: string, handle: NewFileHandle }> => {
        try {
            return target.kind === 'exclusiveCreate'
                ? { path, handle: await target.createExclusive(path).catch(error => {
                    if (error instanceof NewFilePublishError && error.code === 'conflict') {
                        throw error
                    }
                    // A lost reply can leave an empty file even when no handle was returned.
                    throw new NewFilePublishError('publication-unconfirmed', `${error}. Check ${path}; creation was not confirmed.`, path)
                }) }
                : await target.createTemporary(posixPath.dirname(path))
        } catch (error) {
            if (target.kind === 'exclusiveCreate') {
                throw error
            }
            // A lost reply can leave a temporary file at an unknown path, so there
            // is no safe cleanup or recovery path to report.
            throw new NewFilePublishError('publication-unconfirmed', `${error}. Temporary creation was not confirmed.`)
        }
    })()
    let closed = false
    let renaming = false
    try {
        check()
        if (target.kind === 'atomicNoReplaceRename' &&
            (created.path === path || posixPath.dirname(created.path) !== posixPath.dirname(path))) {
            throw new Error('Temporary publication must remain in the destination directory')
        }
        for await (const chunk of chunks) {
            check()
            await created.handle.write(chunk)
            check()
        }
        closed = true
        await created.handle.close()
        check()
        if (target.kind === 'atomicNoReplaceRename') {
            renaming = true
            await target.renameNoReplace(created.path, path)
        }
    } catch (error) {
        if (!closed) {
            await created.handle.close().catch(() => undefined)
        }
        // Without creator identity, deleting a partial path could delete an external replacement.
        const code = target.kind === 'exclusiveCreate' ? 'incomplete-new-file'
            : renaming && error instanceof NewFilePublishError && error.code === 'conflict' ? 'conflict' : 'publication-unconfirmed'
        throw new NewFilePublishError(code, `${error}. Check ${created.path}; no overwrite fallback was attempted.`, created.path)
    }
}

/**
 * Explicit uploads only: this is NOT a CAS or no-replace sync primitive.
 * Moves a finished upload from `tempPath` to `path` without ever deleting the
 * file already at `path` before its replacement is in place.
 * On failure, the error says where the original and the upload ended up.
 */
export async function publishUpload (
    fs: PublishTarget,
    tempPath: string,
    path: string,
    backupPath: string,
    warn: (...args: unknown[]) => void = () => null,
    check: () => void = () => undefined,
): Promise<void> {
    const checked = async <T>(operation: () => Promise<T>): Promise<T> => {
        check()
        const result = await operation()
        check()
        return result
    }
    const inspect = async <T>(operation: () => Promise<T>): Promise<T|null> => {
        try {
            return await checked(operation)
        } catch {
            check()
            return null
        }
    }
    try {
        await checked(() => fs.rename(tempPath, path))
        return
    } catch (e) {
        check()
        // Most servers (OpenSSH included) refuse to rename over an existing file.
        // Only go on if that is clearly what happened: the destination is a file and the
        // upload is still where it was. Anything else - a lost reply after a rename that
        // did go through, a directory in the way, a dead connection - stops here.
        const existing = await inspect(() => fs.stat(path))
        const temp = await inspect(() => fs.stat(tempPath))
        if (!existing || existing.isDirectory || !temp) {
            throw new Error(`Could not publish upload to ${path}. Check ${tempPath} for the uploaded file. ${e}`)
        }
    }

    try {
        await checked(() => fs.rename(path, backupPath))
    } catch (e) {
        check()
        throw new Error(`Could not move ${path} aside, so it was not replaced. Check ${tempPath} for the upload (and ${backupPath} if ${path} is gone). ${e}`)
    }
    try {
        await checked(() => fs.rename(tempPath, path))
    } catch (e) {
        check()
        // A second client may have created the destination, or the rename may have
        // succeeded before its reply was lost. Only restore the original when the
        // destination is known to be free; otherwise leave both recovery paths untouched.
        const entries = await inspect(() => fs.readdir(posixPath.dirname(path)))
        if (entries && !entries.some(entry => entry.name === posixPath.basename(path))) {
            try {
                await checked(() => fs.rename(backupPath, path))
            } catch (restoreError) {
                check()
                throw new Error(`Could not replace or restore ${path}. Check ${backupPath} for the original and ${tempPath} for the upload. ${e}; ${restoreError}`)
            }
            throw new Error(`Could not replace ${path}. The original was restored. Check ${tempPath} for the upload. ${e}`)
        }
        throw new Error(`Could not confirm replacement of ${path}. Check ${backupPath} for the original and ${tempPath} for the upload. ${e}`)
    }
    try {
        await checked(() => fs.unlink(backupPath))
    } catch (e) {
        check()
        warn('Could not remove upload backup', backupPath, e)
    }
}
