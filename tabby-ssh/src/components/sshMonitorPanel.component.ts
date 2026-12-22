import { ChangeDetectionStrategy, ChangeDetectorRef, Component, EventEmitter, HostListener, Input, OnChanges, OnDestroy, Output, SimpleChanges } from '@angular/core'
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import { SSHMetrics, SSHMetricsResult, SSHPingResult, SSHTracerouteResult, validateSSHTarget } from '../session/sshMetrics'

// The discriminated result type is intentionally derived from the session contract.
// eslint-disable-next-line @typescript-eslint/no-type-alias
type MetricSample = Extract<SSHMetricsResult, { status: 'ok' }>
type DiagnosticResult = { kind: 'ping'; result: SSHPingResult } | { kind: 'traceroute'; result: SSHTracerouteResult }
interface DiskRow { name: string; readBytesPerSecond: number; writeBytesPerSecond: number }

@Component({
    selector: 'ssh-monitor-panel',
    template: require('./sshMonitorPanel.component.pug'),
    styles: [require('./sshMonitorPanel.component.scss')],
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SSHMonitorPanelComponent implements OnChanges, OnDestroy {
    @Input() active = false
    @Input() metrics: Pick<SSHMetrics, 'sample'|'ping'|'traceroute'>|null = null
    @Input() source = ''
    @Output() closed = new EventEmitter<void>()

    intervalSeconds = 5
    paused = false
    sample?: MetricSample
    sampleError?: Exclude<SSHMetricsResult, MetricSample>['status']
    target = ''
    diagnostic?: DiagnosticResult
    diagnosticKind?: DiagnosticResult['kind']
    diagnosticTarget = ''
    diagnosticAt?: number
    cancelling = false

    private timer?: ReturnType<typeof setTimeout>
    private sampleRequest?: AbortController
    private diagnosticRequest?: AbortController
    private destroyed = false

    constructor (private changeDetector: ChangeDetectorRef) { }

    get staleSeconds (): number {
        // Two poll intervals plus the collection deadline.
        return this.intervalSeconds * 2 + 5
    }

    get stale (): boolean {
        return !!this.sample && (this.paused || !!this.sampleError || Date.now() - this.sample.collectedAtMs >= this.staleSeconds * 1000)
    }

    get connectedAndVisible (): boolean {
        return !this.destroyed && this.active && !!this.metrics && !document.hidden
    }

    get validTarget (): boolean {
        return !!validateSSHTarget(this.target)
    }

    ngOnChanges (_changes: SimpleChanges): void {
        this.stopPolling()
        this.diagnosticRequest?.abort()
        this.diagnosticRequest = undefined
        this.sample = undefined
        this.sampleError = undefined
        this.diagnostic = undefined
        this.diagnosticKind = undefined
        this.diagnosticTarget = ''
        this.diagnosticAt = undefined
        this.cancelling = false
        this.updateVisibility()
    }

    ngOnDestroy (): void {
        this.destroyed = true
        this.stopPolling()
        this.diagnosticRequest?.abort()
    }

    @HostListener('document:visibilitychange')
    updateVisibility (): void {
        if (!this.connectedAndVisible) {
            this.stopPolling()
            this.cancelDiagnostic()
        } else if (!this.paused) {
            this.scheduleSample(0)
        }
    }

    togglePause (): void {
        this.paused = !this.paused
        if (this.paused) {
            this.stopPolling()
        } else {
            this.scheduleSample(0)
        }
    }

    changeInterval (seconds: string): void {
        const interval = Math.min(60, Math.max(2, Math.trunc(Number(seconds))))
        if (!seconds.trim() || !Number.isFinite(interval) || interval === this.intervalSeconds) {
            return
        }
        this.intervalSeconds = interval
        clearTimeout(this.timer)
        this.timer = undefined
        this.scheduleSample(interval * 1000)
    }

    async runDiagnostic (kind: DiagnosticResult['kind']): Promise<void> {
        const metrics = this.metrics
        const target = validateSSHTarget(this.target)?.host
        if (!metrics || !this.connectedAndVisible || !target || this.diagnosticRequest) {
            return
        }
        const request = new AbortController()
        this.diagnosticRequest = request
        this.diagnostic = undefined
        this.diagnosticKind = kind
        this.diagnosticTarget = target
        this.diagnosticAt = undefined
        const options = { signal: request.signal }
        // The discriminated result is assigned by either the success or catch branch.
        // eslint-disable-next-line @typescript-eslint/init-declarations
        let diagnostic: DiagnosticResult
        try {
            diagnostic = kind === 'ping' ? { kind, result: await metrics.ping(target, options) } :
                { kind, result: await metrics.traceroute(target, options) }
        } catch {
            const result = { status: request.signal.aborted ? 'cancelled' as const : 'exec-failed' as const, target, tool: null, exitCode: null, stderr: '' }
            diagnostic = kind === 'ping' ? { kind, result } : { kind, result }
        }
        if (this.destroyed || this.diagnosticRequest !== request) {
            return
        }
        this.diagnosticRequest = undefined
        this.diagnosticAt = Date.now()
        this.diagnostic = diagnostic
        this.cancelling = false
        this.changeDetector.markForCheck()
    }

    cancelDiagnostic (): void {
        if (this.diagnosticRequest) {
            this.cancelling = true
            this.diagnosticRequest.abort()
        }
    }

    diskRows (value: unknown): DiskRow[] {
        if (Array.isArray(value)) {
            return value.filter(row => row && typeof row.name === 'string' &&
                Number.isFinite(row.readBytesPerSecond) && Number.isFinite(row.writeBytesPerSecond))
        }
        if (value && typeof value === 'object' &&
            Number.isFinite((value as DiskRow).readBytesPerSecond) && Number.isFinite((value as DiskRow).writeBytesPerSecond)) {
            const aggregate = value as DiskRow
            return [{ name: _('All devices'), readBytesPerSecond: aggregate.readBytesPerSecond, writeBytesPerSecond: aggregate.writeBytesPerSecond }]
        }
        return []
    }

    statusLabel (status?: string, reason?: string): string {
        switch (status === 'error' ? reason : status) {
            case 'warming': return _('Waiting for a baseline sample')
            case 'unsupported': return _('Not supported on this server')
            case 'missing-fields': return _('Required fields missing')
            case 'read-failed': return _('Could not read server metrics')
            case 'malformed':
            case 'malformed-output': return _('Unrecognized server output')
            case 'overflow': return _('Server counter out of range')
            case 'busy': return _('SSH utility channel busy')
            case 'cancelled': return _('Cancelled')
            case 'disconnected': return _('SSH connection closed')
            case 'timeout': return _('Timed out')
            case 'output-budget-exceeded': return _('Server output exceeded the limit')
            case 'cleanup-failed': return _('Could not confirm channel closed; reconnect to retry')
            case 'invalid-target': return _('Enter a hostname or an IP address')
            case 'tool-missing': return _('Tool not installed on the server')
            case 'tool-unsupported': return _('Server tool does not support the required options')
            case 'permission-denied': return _('Permission denied on the server')
            case 'target-unresolved': return _('The server could not resolve the target')
            case 'unreachable': return _('Target unreachable from the server')
            case 'no-reply': return _('No reply; ICMP may be filtered')
            case 'exec-failed': return _('Server command failed')
            default: return _('Waiting for a sample')
        }
    }

    private stopPolling (): void {
        clearTimeout(this.timer)
        this.timer = undefined
        this.sampleRequest?.abort()
    }

    private scheduleSample (delayMs: number): void {
        if (this.timer === undefined && !this.sampleRequest && this.connectedAndVisible && !this.paused) {
            this.timer = setTimeout(() => {
                this.timer = undefined
                this.poll()
            }, delayMs)
        }
    }

    private async poll (): Promise<void> {
        const metrics = this.metrics
        if (!metrics || !this.connectedAndVisible || this.paused) {
            return
        }
        const request = new AbortController()
        this.sampleRequest = request
        try {
            const result = await metrics.sample({ signal: request.signal })
            if (!request.signal.aborted) {
                if (result.status === 'ok') {
                    this.sample = result
                    this.sampleError = undefined
                } else {
                    this.sampleError = result.status
                }
            }
        } catch {
            if (!request.signal.aborted) {
                this.sampleError = 'exec-failed'
            }
        } finally {
            this.sampleRequest = undefined
            this.scheduleSample(request.signal.aborted ? 0 : this.intervalSeconds * 1000)
            if (!this.destroyed) {
                this.changeDetector.markForCheck()
            }
        }
    }
}
