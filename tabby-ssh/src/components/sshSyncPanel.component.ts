import { ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, HostListener, Input, OnDestroy, Output } from '@angular/core'
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import type { SftpLocalFiles, SftpLocalRootGrant } from 'tabby-core'
import type { SFTPCoordinator } from '../session/sftpCoordinator'
import { SftpSync, SyncChange, SyncDirection, SyncDryRun, SyncError, SyncRemote, SyncState } from '../session/sftpSync'

export interface SSHSyncContext {
    readonly local: SftpLocalFiles
    readonly coordinator: SFTPCoordinator
    readonly signal: AbortSignal
    readonly remote?: SyncRemote
    readonly resolveRemote?: () => Promise<SyncRemote|undefined>
    readonly remoteUnavailableReason?: string
}

type PanelStatus = SyncState|'authorizing'|'revoking'|'cancelled'|'error'

@Component({
    selector: 'ssh-sync-panel',
    template: require('./sshSyncPanel.component.pug'),
    styles: [require('./sshSyncPanel.component.scss')],
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SSHSyncPanelComponent implements OnDestroy {
    @Input() suggestedRemoteRoot = '/'
    @Output() closed = new EventEmitter<void>()

    status: PanelStatus = 'idle'
    error?: string
    recoveryPath?: string
    remoteRoot = '/'
    localRoot = ''
    direction: SyncDirection = 'local-to-remote'
    grant: SftpLocalRootGrant|null = null
    readonly selectedAdditions = new Set<string>()
    private currentContext: SSHSyncContext|null = null
    private engine?: SftpSync
    private result?: SyncDryRun
    private pending = false
    private localSupported = false
    private remoteLoading = false
    private remote?: SyncRemote
    private remoteUnavailableReason?: string
    private readonly onInvalidated = () => { this.context = null }

    constructor (private changeDetector: ChangeDetectorRef) { }

    @Input() set context (context: SSHSyncContext|null) {
        if (context === this.currentContext) { return }
        const previousContext = this.currentContext
        const previousGrant = this.grant
        this.currentContext?.signal.removeEventListener('abort', this.onInvalidated)
        this.engine?.pause()
        this.engine = undefined
        this.currentContext = context?.signal.aborted ? null : context
        this.currentContext?.signal.addEventListener('abort', this.onInvalidated, { once: true })
        this.pending = false
        this.grant = null
        this.localSupported = false
        this.remote = this.currentContext?.remote
        this.remoteUnavailableReason = this.currentContext?.remoteUnavailableReason
        this.remoteLoading = !!this.currentContext && !this.remote && !!this.currentContext.resolveRemote
        this.recoveryPath = undefined
        this.clearPlan()
        this.status = 'idle'
        if (this.currentContext) {
            void this.resolveRemote(this.currentContext)
            void this.checkLocalSupport(this.currentContext)
        }
        this.changeDetector.markForCheck()
        if (previousContext && previousGrant && !previousContext.signal.aborted) {
            void previousContext.local.revokeRoot(previousGrant.grantId).catch(() => undefined)
        }
    }

    ngOnDestroy (): void {
        this.context = null
    }

    @HostListener('keydown.escape', ['$event'])
    close (event: Event): void {
        event.stopPropagation()
        this.closed.emit()
    }

    get unavailable (): string|null {
        if (!this.currentContext) { return _('Connect to the SSH server before starting sync.') }
        if (this.remoteLoading) { return _('Preparing the SFTP sync adapter…') }
        if (!this.remote) {
            return this.remoteUnavailableReason ? _(this.remoteUnavailableReason) : _('This SFTP connection does not support safe folder scanning. Sync is unavailable.')
        }
        if (!this.localSupported) { return _('Local folder access is unavailable on this platform.') }
        return null
    }

    get writeRestriction (): string|null {
        if (this.direction === 'two-way') { return _('Two-way sync is preview only. Changes cannot be applied.') }
        if (this.direction === 'local-to-remote' && !this.remote?.capabilities.exclusiveCreate) {
            return _('Uploads are preview only: this server cannot safely create new files without overwriting.')
        }
        return null
    }

    get busy (): boolean { return this.pending || this.status === 'revoking' }
    get canAuthorize (): boolean { return !this.unavailable && !this.busy && !this.grant }
    get canScan (): boolean { return !this.unavailable && !this.busy && !!this.grant && !!this.remoteRoot && !this.recoveryPath }
    get canPause (): boolean { return this.status === 'scanning' || this.status === 'running' }
    get canCancel (): boolean { return this.status === 'scanning' || (!this.busy && !!this.result?.complete) }
    get canSelect (): boolean {
        return !this.unavailable && !this.busy && this.status === 'dryRunReady' &&
            !this.writeRestriction && !!this.result?.complete
    }

    get changes (): readonly SyncChange[] { return this.result?.changes ?? [] }
    get additions (): boolean { return this.changes.some(change => change.kind === 'new-file') }

    get statusText (): string {
        if (this.unavailable) { return _('Unavailable') }
        switch (this.status) {
            case 'authorizing': return _('Choose a local folder…')
            case 'scanning': return _('Scanning both roots…')
            case 'dryRunReady': return _('Dry run ready')
            case 'awaitingApproval': return _('Ready to publish selected additions')
            case 'running': return _('Publishing approved additions…')
            case 'paused': return _('Paused')
            case 'cancelled': return _('Plan cancelled')
            case 'completed': return _('Approved additions published')
            case 'unsupported': return _('Sync operation unsupported')
            case 'conflict': return _('Conflicts require review')
            case 'partial': return _('Sync did not finish')
            case 'stale': return _('SSH connection changed')
            case 'revoking': return _('Revoking local authorization…')
            case 'revoked': return _('Local authorization revoked')
            case 'error': return _('Sync failed')
            default: return _('Not started')
        }
    }

    get errorText (): string {
        switch (this.error) {
            case 'invalid-path': return _('A path is invalid or outside the selected roots.')
            case 'unknown-fingerprint': return _('The file could not be safely verified.')
            case 'cancelled': return _('The sync operation was cancelled.')
            case 'invalid-remote-root': return _('The remote root is invalid.')
            case 'invalid-configuration': return _('The sync configuration is invalid.')
            case 'invalid-budget': return _('The sync safety limits are invalid.')
            case 'case-collision': return _('Files differ only by letter case and cannot be synced safely.')
            case 'dry-run-required': return _('Run a new dry run before approving files.')
            case 'two-way-execution-unsupported': return _('Two-way sync is preview only.')
            case 'exclusive-create-unsupported': return _('This connection cannot safely create new files.')
            case 'approved-replacement-unsupported': return _('Replacing existing files is unsupported.')
            case 'invalid-root': return _('The selected root is invalid.')
            case 'invalid-listing': return _('The directory listing could not be verified.')
            case 'scan-budget-exceeded': return _('The scan exceeded its safety limit.')
            case 'symlink-unsupported': return _('Symbolic links cannot be synced safely.')
            case 'source-changed': return _('A source file changed during verification. Run a new dry run.')
            case 'file-budget-exceeded': return _('A file exceeds the sync size limit.')
            case 'strong-source-fingerprint-required': return _('The source file could not be safely verified.')
            case 'target-exists': return _('A target file already exists. Run a new dry run before retrying.')
            case 'incomplete-new-file': return _('A partial file may remain. Inspect the recovery path before retrying.')
            case 'cleanup-required': return _('A partial file may need cleanup before retrying.')
            case 'busy': return _('Another SFTP operation is in progress.')
            case 'stale': return _('The SSH connection changed. Run a new dry run.')
            case 'invalid-local-grant': return _('The local authorization is no longer valid.')
            case 'local-capability-unsupported': return _('This platform does not support the requested safe file operation.')
            case 'invalid-local-path': return _('A local path is invalid or unsafe.')
            case 'local-race-or-permission-error': return _('A local file changed or could not be accessed safely.')
            case 'local-budget-exceeded': return _('The local scan exceeded its safety limit.')
            case 'local-file-exists': return _('A local target already exists. Run a new dry run before retrying.')
            case 'local-operation-cancelled': return _('The local operation was cancelled.')
            default: return this.error ? _('The sync operation could not be completed.') : ''
        }
    }

    async authorizeRoot (): Promise<void> {
        const context = this.currentContext
        if (!context || !this.canAuthorize) { return }
        this.pending = true
        this.status = 'authorizing'
        this.clearPlan()
        try {
            const grant = await context.local.authorizeRoot()
            if (context === this.currentContext) {
                this.grant = grant
                this.status = 'idle'
            } else if (grant && !context.signal.aborted) {
                await context.local.revokeRoot(grant.grantId)
            }
        } catch (error) {
            if (context === this.currentContext) { this.showError(error) }
        } finally {
            if (context === this.currentContext) {
                this.pending = false
                this.changeDetector.markForCheck()
            }
        }
    }

    configure (key: 'remoteRoot'|'localRoot', value: string): void
    configure (key: 'direction', value: SyncDirection): void
    configure (key: 'remoteRoot'|'localRoot'|'direction', value: string): void {
        if (this.busy || !this.grant || this.recoveryPath !== undefined || this[key] === value) { return }
        if (key === 'direction') {
            if (value !== 'local-to-remote' && value !== 'remote-to-local' && value !== 'two-way') { return }
            this.direction = value
        } else {
            this[key] = value
        }
        this.discardEngine('idle')
    }

    async dryRun (): Promise<void> {
        const context = this.currentContext
        if (!context || !this.canScan || !this.remote || !this.grant) { return }
        this.clearPlan()
        try {
            this.engine ??= new SftpSync({
                local: context.local, grant: this.grant, localRoot: this.localRoot,
                remote: this.remote, remoteRoot: this.remoteRoot, direction: this.direction,
                coordinator: context.coordinator,
            })
        } catch (error) {
            this.showError(error)
            return
        }
        const engine = this.engine
        this.pending = true
        this.status = 'scanning'
        try {
            const result = await engine.dryRun()
            if (this.isCurrentEngine(engine)) {
                this.result = result
                this.status = engine.state
                this.error = result.reason
            }
        } catch (error) {
            if (this.isCurrentEngine(engine)) { this.showError(error) }
        } finally {
            this.finish(context, engine)
        }
    }

    toggleAddition (change: SyncChange): void {
        if (!this.canSelect || change.kind !== 'new-file' || !this.changes.includes(change)) { return }
        if (this.selectedAdditions.has(change.relative)) { this.selectedAdditions.delete(change.relative) } else { this.selectedAdditions.add(change.relative) }
    }

    selectAllAdditions (): void {
        if (!this.canSelect) { return }
        for (const change of this.changes) {
            if (change.kind === 'new-file') { this.selectedAdditions.add(change.relative) }
        }
    }

    async approveAndRun (): Promise<void> {
        const context = this.currentContext
        const engine = this.engine
        if (!context || !engine || !this.canSelect || !this.selectedAdditions.size) { return }
        this.pending = true
        this.status = 'running'
        try {
            await engine.execute(engine.approveAdditions([...this.selectedAdditions]))
            if (this.isCurrentEngine(engine)) {
                this.status = engine.state
                this.clearPlan()
            }
        } catch (error) {
            if (this.isCurrentEngine(engine)) {
                if (engine.state === 'dryRunReady' || engine.state === 'awaitingApproval') { this.showError(error) } else { this.status = engine.state; this.error = this.reason(error) }
                this.clearPlan(false)
            }
        } finally {
            this.finish(context, engine)
        }
    }

    pause (): void {
        if (this.canPause) { this.discardEngine('paused') }
    }

    cancel (): void {
        if (this.canCancel) { this.discardEngine('cancelled') }
    }

    async revoke (): Promise<void> {
        const context = this.currentContext
        const grant = this.grant
        if (!context || !grant || this.status === 'revoking') { return }
        const engine = this.engine
        this.discardEngine('revoking')
        try {
            if (engine) { await engine.revoke() } else { await context.local.revokeRoot(grant.grantId) }
            if (context === this.currentContext) {
                this.grant = null
                this.status = 'revoked'
            }
        } catch (error) {
            if (context === this.currentContext) { this.showError(error) }
        } finally {
            if (context === this.currentContext) { this.changeDetector.markForCheck() }
        }
    }

    changeText (change: SyncChange): string {
        switch (change.kind) {
            case 'new-file': return change.source === 'local' ? _('Upload new file') : _('Download new file')
            case 'modified-local': return _('Local file differs')
            case 'modified-remote': return _('Remote file differs')
            case 'deleted-local': return _('Missing locally')
            case 'deleted-remote': return _('Missing remotely')
            case 'possible-rename': return _('Possible rename')
            case 'conflict': return _('Conflict')
            case 'unsupported': return _('Unsupported')
        }
    }

    safetyText (change: SyncChange): string {
        switch (change.kind) {
            case 'new-file': return this.writeRestriction ?? _('Requires confirmation')
            case 'modified-local':
            case 'modified-remote': return _('Existing files are not overwritten')
            case 'conflict': return _('Resolve the conflict and scan again')
            case 'deleted-local':
            case 'deleted-remote': return _('Deletion is never automatic')
            case 'possible-rename': return _('Rename requires manual review')
            case 'unsupported':
                switch (change.reason) {
                    case 'opposite-direction': return _('Outside the selected direction')
                    case 'strong-source-fingerprint-required': return _('The source file exceeds the safe verification limit')
                    case 'destination-parent-unavailable': return _('Destination folders must exist before copying')
                    case 'local-capability-unsupported': return _('This platform cannot safely create files in the selected local folder')
                    default: return _('Folder creation is not supported')
                }
        }
    }

    private async resolveRemote (context: SSHSyncContext): Promise<void> {
        if (!context.resolveRemote) { return }
        if (this.remote) { return }
        if (context !== this.currentContext) { return }
        try {
            const remote = await context.resolveRemote()
            if (context === this.currentContext) {
                this.remote = remote
                this.remoteUnavailableReason = remote ? undefined : context.remoteUnavailableReason ?? 'SFTP safe scan is unavailable.'
                this.remoteLoading = false
                this.changeDetector.markForCheck()
            }
        } catch (error) {
            if (context === this.currentContext) {
                this.remoteLoading = false
                this.remoteUnavailableReason = error instanceof Error ? error.message : String(error)
                this.changeDetector.markForCheck()
            }
        }
    }

    private async checkLocalSupport (context: SSHSyncContext): Promise<void> {
        try {
            const support = await context.local.capabilities()
            if (context === this.currentContext) { this.localSupported = support.supported }
        } catch (error) {
            if (context === this.currentContext) { this.showError(error) }
        } finally {
            if (context === this.currentContext) { this.changeDetector.markForCheck() }
        }
    }

    private isCurrentEngine (engine: SftpSync): boolean {
        return engine === this.engine && this.currentContext !== null
    }

    private discardEngine (status: PanelStatus): void {
        this.engine?.pause()
        this.engine = undefined
        this.status = status
        this.clearPlan()
    }

    private finish (context: SSHSyncContext, engine: SftpSync): void {
        if (context === this.currentContext) {
            this.recoveryPath = engine.lastProblem?.recoveryPath ?? this.recoveryPath
            this.pending = false
            this.changeDetector.markForCheck()
        }
    }

    private clearPlan (clearError = true): void {
        this.result = undefined
        this.selectedAdditions.clear()
        if (clearError) { this.error = undefined }
    }

    private reason (error: unknown): string {
        return error instanceof SyncError ? error.code : error instanceof Error && 'code' in error ? String(error.code) : 'sync-failed'
    }

    private showError (error: unknown): void {
        this.error = this.reason(error)
        this.status = 'error'
    }
}
