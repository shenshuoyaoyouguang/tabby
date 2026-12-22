import * as russh from 'russh'
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import colors from 'ansi-colors'
import { Component, Injector, HostListener } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import {
    GetRecoveryTokenOptions, Platform, ProfilesService, RecoveryToken,
    resolveSftpLocalGeneration, SFTP_LOCAL_OPERATION_CONTEXT_PROVIDER, SftpLocalGeneration, SftpLocalOperationContext,
} from 'tabby-core'
import { BaseTerminalTabComponent, ConnectableTerminalTabComponent } from 'tabby-terminal'
import { SSHService } from '../services/ssh.service'
import { KeyboardInteractivePrompt, SSHSession } from '../session/ssh'
import { SSHPortForwardingModalComponent } from './sshPortForwardingModal.component'
import { SSHProfile } from '../api'
import { SSHShellSession } from '../session/shell'
import { SSHMultiplexerService } from '../services/sshMultiplexer.service'
import { SSHMetrics } from '../session/sshMetrics'
import { createSFTPSyncRemote, SFTP_SYNC_UNSUPPORTED_REASON } from '../session/sftpSyncRemote'
import type { SSHSyncContext } from './sshSyncPanel.component'

/** @hidden */
@Component({
    selector: 'ssh-tab',
    template: `${BaseTerminalTabComponent.template} ${require('./sshTab.component.pug')}`,
    styles: [
        ...BaseTerminalTabComponent.styles,
        require('./sshTab.component.scss'),
    ],
    animations: BaseTerminalTabComponent.animations,
    providers: [SFTP_LOCAL_OPERATION_CONTEXT_PROVIDER],
})
export class SSHTabComponent extends ConnectableTerminalTabComponent<SSHProfile> {
    Platform = Platform
    sshSession: SSHSession|null = null
    session: SSHShellSession|null = null
    sftpPanelVisible = false
    sftpPath = '/'
    monitorOpened = false
    monitorVisible = false
    monitorMetrics: Pick<SSHMetrics, 'sample'|'ping'|'traceroute'>|null = null
    syncPanelOpened = false
    syncPanelVisible = false
    syncContext: SSHSyncContext|null = null
    enableToolbar = true
    activeKIPrompt: KeyboardInteractivePrompt|null = null

    constructor (
        injector: Injector,
        public ssh: SSHService,
        private ngbModal: NgbModal,
        private profilesService: ProfilesService,
        private sshMultiplexer: SSHMultiplexerService,
        private sessionOwnerContext: SftpLocalOperationContext,
    ) {
        super(injector)
        this.sessionChanged$.subscribe(() => {
            this.activeKIPrompt = null
        })
    }

    ngOnInit (): void {
        this.subscribeUntilDestroyed(this.hotkeys.hotkey$, hotkey => {
            if (!this.hasFocus) {
                return
            }
            switch (hotkey) {
                case 'home':
                    this.sendInput('\x1bOH' )
                    break
                case 'end':
                    this.sendInput('\x1bOF' )
                    break
            }
        })

        super.ngOnInit()
    }

    async setupOneSession (injector: Injector, profile: SSHProfile, multiplex = true): Promise<SSHSession> {
        let session = await this.sshMultiplexer.getSession(profile)
        if (!multiplex || !session || !profile.options.reuseSession) {
            session = new SSHSession(injector, profile)

            if (profile.options.jumpHost) {
                const jumpConnection = (await this.profilesService.getProfiles()).find(x => x.id === profile.options.jumpHost)

                if (!jumpConnection) {
                    throw new Error(`${profile.options.host}: jump host "${profile.options.jumpHost}" not found in your config`)
                }

                // The non-multiplexed retry must not pick the same (possibly dead) jump connection from the cache again
                const jumpSession = await this.setupOneSession(
                    this.injector,
                    this.profilesService.getConfigProxyForProfile<SSHProfile>(jumpConnection),
                    multiplex,
                )

                jumpSession.ref()
                session.willDestroy$.subscribe(() => jumpSession.unref())
                jumpSession.willDestroy$.subscribe(() => {
                    if (session?.open) {
                        session.destroy()
                    }
                })

                if (!(jumpSession.ssh instanceof russh.AuthenticatedSSHClient)) {
                    throw new Error('Jump session is not authenticated yet somehow')
                }

                try {
                    session.jumpChannel = await jumpSession.ssh.openTCPForwardChannel({
                        addressToConnectTo: profile.options.host,
                        portToConnectTo: profile.options.port ?? 22,
                        originatorAddress: '127.0.0.1',
                        originatorPort: 0,
                    })
                } catch (err) {
                    // A failure on a reused connection is retried on a fresh one first
                    if (!multiplex) {
                        this.notifications.error(
                            this.translate.instant(_('Could not set up port forward on {host}'), { host: jumpConnection.name }),
                            err.toString(),
                        )
                    }
                    throw err
                }
            }
        }

        this.attachSessionHandler(session.serviceMessage$, msg => {
            msg = msg.replace(/\n/g, '\r\n      ')
            this.write(`\r${colors.black.bgWhite(' SSH ')} ${msg}\r\n`)
        })

        this.attachSessionHandler(session.willDestroy$, () => {
            this.activeKIPrompt = null
        })

        this.attachSessionHandler(session.keyboardInteractivePrompt$, prompt => {
            this.activeKIPrompt = prompt
            setTimeout(() => {
                this.frontend?.scrollToBottom()
            })
        })

        if (!session.open) {
            this.write('\r\n' + colors.black.bgWhite(' SSH ') + ` Connecting to ${session.profile.name}\r\n`)

            this.startSpinner(this.translate.instant(_('Connecting')))

            try {
                await session.start()
            } finally {
                this.stopSpinner()
            }

            this.sshMultiplexer.addSession(session)
        }

        return session
    }

    protected onSessionDestroyed (): void {
        this.monitorMetrics = null
        this.invalidateSyncContext()
        if (this.frontend) {
            // Session was closed abruptly
            this.write('\r\n' + colors.black.bgWhite(' SSH ') + ` ${this.sshSession?.profile.options.host}: session closed\r\n`)

            super.onSessionDestroyed()
        }
    }

    private async initializeSessionMaybeMultiplex (generation: SftpLocalGeneration, multiplex: boolean): Promise<void> {
        const reusedSession = multiplex ? await this.sshMultiplexer.getSession(this.profile) : null
        const sshSession = await this.setupOneSession(this.injector, this.profile, multiplex)
        if (!this.sessionOwnerContext.isCurrent(generation)) {
            // A fresh session created for a stale generation is not owned by another tab.
            // Do not leave it in the multiplexer after setup has completed.
            if (sshSession !== reusedSession) {
                await sshSession.destroy().catch(() => undefined)
            }
            return
        }
        this.sshSession = sshSession
        this.monitorMetrics = new SSHMetrics((command, options) => sshSession.openExecChannel(command, {
            owner: this,
            generation: sshSession.sftpCoordinator.generation,
            signal: options.signal,
            onChannel: options.onChannel,
            lane: 'metrics',
            queue: false,
        }))
        const session = new SSHShellSession(this.injector, sshSession, this.profile)

        this.setSession(session)
        this.attachSessionHandler(session.serviceMessage$, msg => {
            msg = msg.replace(/\n/g, '\r\n      ')
            this.write(`\r${colors.black.bgWhite(' SSH ')} ${msg}\r\n`)
            session.resize(this.size.columns, this.size.rows)
        })

        await session.start()

        if (!(this.session === session && session.open && sshSession.open && this.sessionOwnerContext.isCurrent(generation))) {
            // A connection can finish starting after this tab has moved to a newer
            // generation. Dispose the stale shell instead of leaving it multiplexed.
            await session.destroy().catch(() => undefined)
            return
        }

        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (this.session === session && session.open && sshSession.open && this.sessionOwnerContext.isCurrent(generation)) {
            this.sessionOwnerContext.activateGeneration(generation)
            const signal = resolveSftpLocalGeneration(generation).signal
            const syncSftpOwner = {}
            let remotePromise: ReturnType<SSHSession['openSFTP']>|undefined = undefined
            let remoteGeneration = sshSession.sftpCoordinator.generation
            this.syncContext = {
                local: this.sessionOwnerContext.captureFiles(),
                coordinator: sshSession.sftpCoordinator,
                signal,
                resolveRemote: async () => {
                    if (signal.aborted || !this.sessionOwnerContext.isCurrent(generation) || !sshSession.open) {
                        throw new Error('SSH connection changed')
                    }
                    if (remotePromise && (!sshSession.sftp || remoteGeneration !== sshSession.sftpCoordinator.generation)) {
                        remotePromise = undefined
                    }
                    remotePromise ??= sshSession.openSFTP(syncSftpOwner)
                    remoteGeneration = sshSession.sftpCoordinator.generation
                    const sftp = await remotePromise
                    // The awaited SFTP open can outlive the current owner generation.
                    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
                    if (signal.aborted || !this.sessionOwnerContext.isCurrent(generation)) {
                        await sftp.close()
                        throw new Error('SSH connection changed')
                    }
                    const remote = createSFTPSyncRemote(sftp)
                    if (!remote) {
                        remotePromise = undefined
                        throw new Error(SFTP_SYNC_UNSUPPORTED_REASON)
                    }
                    return remote
                },
            }
        }
        this.session.resize(this.size.columns, this.size.rows)
    }

    async initializeSession (): Promise<void> {
        this.invalidateSyncContext()
        let generation = this.sessionOwnerContext.beginGeneration()
        await super.initializeSession()
        try {
            await this.initializeSessionMaybeMultiplex(generation, true)
        } catch {
            if (!this.sessionOwnerContext.isCurrent(generation)) {
                return
            }
            generation = this.sessionOwnerContext.beginGeneration()
            try {
                await this.initializeSessionMaybeMultiplex(generation, false)
            } catch (e) {
                if (this.sessionOwnerContext.isCurrent(generation)) {
                    this.sessionOwnerContext.invalidate()
                    console.error('SSH session initialization failed', e)
                    this.write(colors.black.bgRed(' X ') + ' ' + colors.red(e.message) + '\r\n')
                }
            }
        }
    }

    private invalidateSyncContext (): void {
        this.sessionOwnerContext.invalidate()
        this.syncContext = null
    }

    ngOnDestroy (): void {
        this.invalidateSyncContext()
        super.ngOnDestroy()
    }

    async disconnect (): Promise<void> {
        this.invalidateSyncContext()
        await super.disconnect()
    }

    async destroy (): Promise<void> {
        this.invalidateSyncContext()
        await super.destroy()
    }

    async getRecoveryToken (options?: GetRecoveryTokenOptions): Promise<RecoveryToken> {
        const token = await super.getRecoveryToken(options)
        if (this.profile.options.rememberCwd) {
            const cwd = await this.session?.getWorkingDirectory() ?? this.profile.options.cwd
            if (cwd) {
                token.profile = {
                    ...token.profile,
                    options: {
                        ...token.profile.options,
                        cwd,
                    },
                }
            }
        }
        return token
    }

    showPortForwarding (): void {
        const modal = this.ngbModal.open(SSHPortForwardingModalComponent).componentInstance as SSHPortForwardingModalComponent
        modal.session = this.sshSession!
    }

    async canClose (): Promise<boolean> {
        if (!this.session?.open) {
            return true
        }
        if (!(this.profile.options.warnOnClose ?? this.config.store.ssh.warnOnClose)) {
            return true
        }
        return (await this.platform.showMessageBox(
            {
                type: 'warning',
                message: this.translate.instant(_('Disconnect from {host}?'), this.profile.options),
                buttons: [
                    this.translate.instant(_('Disconnect')),
                    this.translate.instant(_('Do not close')),
                ],
                defaultId: 0,
                cancelId: 1,
            },
        )).response === 0
    }

    private sftpOpenRequest = 0

    async openSFTP (): Promise<void> {
        const request = ++this.sftpOpenRequest
        const session = this.session
        const cwd = await session?.getWorkingDirectory()
        if (request === this.sftpOpenRequest && session?.open && this.session === session) {
            this.sftpPath = cwd ?? this.sftpPath
            this.monitorVisible = false
            this.syncPanelVisible = false
            this.sftpPanelVisible = true
        }
    }

    toggleMonitor (): void {
        ++this.sftpOpenRequest
        this.monitorOpened = true
        this.monitorVisible = !this.monitorVisible
        this.syncPanelVisible = false
        this.sftpPanelVisible = false
    }

    toggleSyncPanel (): void {
        ++this.sftpOpenRequest
        this.syncPanelOpened = true
        this.syncPanelVisible = !this.syncPanelVisible
        this.monitorVisible = false
        this.sftpPanelVisible = false
    }

    @HostListener('click')
    onClick (): void {
        ++this.sftpOpenRequest
        this.sftpPanelVisible = false
        this.monitorVisible = false
        this.syncPanelVisible = false
    }

    protected isSessionExplicitlyTerminated (): boolean {
        return super.isSessionExplicitlyTerminated() ||
        this.recentInputs.charCodeAt(this.recentInputs.length - 1) === 4 ||
        this.recentInputs.endsWith('exit\r')
    }
}
