import { InjectionToken, OnDestroy } from '@angular/core'

export interface SftpLocalRootGrant {
    readonly grantId: string
}

export interface SftpLocalEntry {
    readonly relative: string
    readonly kind: 'file' | 'directory'
    readonly size: number
    readonly mtimeMs: number
}

export interface SftpLocalScanBudget {
    readonly maxEntries: number
    readonly signal?: AbortSignal
}

export interface SftpLocalWritableHandle {
    write: (data: Uint8Array) => Promise<void>
    close: () => Promise<void>
}

export type SftpLocalFilesSupport = { supported: true, exclusiveCreate?: boolean } |
{ supported: false, reason: 'web-local-files-unsupported' }

export interface SftpLocalFiles {
    capabilities: () => Promise<SftpLocalFilesSupport>
    authorizeRoot: () => Promise<SftpLocalRootGrant | null>
    revokeRoot: (grantId: string) => Promise<void>
    enumerate: (grant: SftpLocalRootGrant, relative: string, budget: SftpLocalScanBudget) => Promise<SftpLocalEntry[]>
    lstat: (grant: SftpLocalRootGrant, relative: string) => Promise<SftpLocalEntry>
    readBounded: (grant: SftpLocalRootGrant, relative: string, maxBytes: number, signal?: AbortSignal) => Promise<Uint8Array>
    createExclusive: (grant: SftpLocalRootGrant, relative: string, signal?: AbortSignal) => Promise<SftpLocalWritableHandle>
    writeApprovedExisting: (grant: SftpLocalRootGrant, relative: string, expected: Pick<SftpLocalEntry, 'size' | 'mtimeMs'>, signal?: AbortSignal) => Promise<SftpLocalWritableHandle>
}

export type SftpLocalFilesErrorCode = 'invalid-local-grant' | 'local-capability-unsupported' | 'invalid-local-path' |
'local-race-or-permission-error' | 'local-budget-exceeded' | 'local-file-exists' | 'local-operation-cancelled' |
'web-local-files-unsupported'

export class SftpLocalFilesError extends Error {
    constructor (public readonly code: SftpLocalFilesErrorCode) {
        super(code)
    }
}

declare const sftpLocalGenerationBrand: unique symbol
export interface SftpLocalGeneration { readonly [sftpLocalGenerationBrand]: true }

interface OwnerBinding {
    readonly ownerId: symbol
    readonly generation: number
    readonly signal: AbortSignal
}

const bindings = new WeakMap<SftpLocalGeneration, OwnerBinding>()

/** Returns only bindings issued and still held by a live Tab scope, never from a DTO. */
export function resolveSftpLocalGeneration (reference: SftpLocalGeneration): OwnerBinding {
    const binding = bindings.get(reference)
    if (!binding) {
        throw new SftpLocalFilesError('invalid-local-grant')
    }
    return binding
}

/** Register in the SSH Tab's providers, not the application injector. */
export class SftpLocalOperationContext implements OnDestroy {
    private readonly ownerId = Symbol()
    private generation = 0
    private current?: { reference: SftpLocalGeneration, controller: AbortController }
    private destroyed = false

    constructor (private readonly files: SftpLocalFilesProvider) { }

    /** Each capture is tied to this generation, even if the Tab reconnects. */
    captureFiles (): SftpLocalFiles {
        const reference = this.current?.reference
        if (!reference || !bindings.has(reference)) {
            throw new SftpLocalFilesError('invalid-local-grant')
        }
        return this.files.bind(reference)
    }

    isCurrent (reference: SftpLocalGeneration): boolean {
        return this.current?.reference === reference
    }

    beginGeneration (): SftpLocalGeneration {
        if (this.destroyed) {
            throw new SftpLocalFilesError('invalid-local-grant')
        }
        this.invalidate()
        const reference = Object.freeze({}) as SftpLocalGeneration
        const controller = new AbortController()
        this.generation++
        this.current = { reference, controller }
        return reference
    }

    /** Enable authorization only after the shell for this attempt has opened. */
    activateGeneration (reference: SftpLocalGeneration): void {
        if (this.current?.reference === reference && !bindings.has(reference)) {
            bindings.set(reference, Object.freeze({ ownerId: this.ownerId, generation: this.generation, signal: this.current.controller.signal }))
        }
    }

    invalidate (): void {
        const current = this.current
        if (current) {
            this.current = undefined
            bindings.delete(current.reference)
            current.controller.abort()
        }
    }

    ngOnDestroy (): void {
        this.destroyed = true
        this.invalidate()
    }
}

export interface SftpLocalFilesProvider {
    bind: (reference: SftpLocalGeneration) => SftpLocalFiles
}

export const SFTP_LOCAL_FILES_PROVIDER = new InjectionToken<SftpLocalFilesProvider>('SFTP_LOCAL_FILES_PROVIDER')
export const SFTP_LOCAL_OPERATION_CONTEXT_PROVIDER = {
    provide: SftpLocalOperationContext,
    useFactory: (files: SftpLocalFilesProvider): SftpLocalOperationContext => new SftpLocalOperationContext(files),
    deps: [SFTP_LOCAL_FILES_PROVIDER],
}
