/* This module keeps explicit union contracts and staged cleanup variables so late utility channels close exactly once. */
/* eslint-disable @typescript-eslint/no-type-alias, @typescript-eslint/consistent-type-definitions, @typescript-eslint/init-declarations, @typescript-eslint/no-unnecessary-condition, @typescript-eslint/prefer-nullish-coalescing, @typescript-eslint/parameter-properties, @typescript-eslint/no-empty-function, no-duplicate-imports */
import { isIP } from 'net'
import { Subscription } from 'rxjs'
import type { Observable } from 'rxjs'

const METRICS = 'TABBY_METRICS_V1'
const EXIT = 'TABBY_UTILITY_EXIT_V1 '
const TOOL = 'TABBY_NETWORK_V1 '
const MAX_HOPS = 20
const MAX_LINE_BYTES = 4096
const CLEANUP_MS = 5000

// Only whole devices with a kernel device link qualify; never double-count their partitions,
// stacked devices (dm/md), loop devices, or other virtual block devices.
const metricsScript = `
if [ ! -e /proc/stat ]; then
    printf '%s\\n' '${METRICS} cpu-unsupported'
else
    awk 'NR == 1 { print "${METRICS} cpu", $0; exit }' /proc/stat || printf '%s\\n' '${METRICS} cpu-error'
fi
if [ ! -e /proc/meminfo ]; then
    printf '%s\\n' '${METRICS} mem-unsupported'
else
    awk '/^Mem(Total|Available):/ { print "${METRICS} mem", $0 }' /proc/meminfo || printf '%s\\n' '${METRICS} mem-error'
fi
if [ ! -e /proc/diskstats ] || [ ! -d /sys/block ]; then
    printf '%s\\n' '${METRICS} disk-unsupported'
elif [ ! -r /sys/block ] || [ ! -x /sys/block ]; then
    printf '%s\\n' '${METRICS} disk-error'
else
    devices=
    for path in /sys/block/*; do
        if [ -e "$path/device" ]; then
            case "\${path##*/}" in
                *[!A-Za-z0-9_.!-]*) ;;
                *) devices="$devices \${path##*/}" ;;
            esac
        fi
    done
    awk -v devices="$devices" '
        BEGIN { count = split(devices, names, / +/); for (i = 1; i <= count; i++) selected[names[i]] = 1 }
        $3 in selected { print "${METRICS} disk", $1, $2, $3, $6, $10 }
    ' /proc/diskstats || printf '%s\\n' '${METRICS} disk-error'
fi
printf '%s\\n' '${METRICS} end'
`

function quote (arg: string): string {
    return `'${arg.replace(/'/g, '\'\\\'\'')}'`
}

// russh 0.1.38 does not expose SSH exit-status events. The fixed command wrapper
// reports the process status separately from tool text, before the remote closes.
function shellCommand (script: string): string {
    return ['/bin/sh', '-c', `export LC_ALL=C
(${script}
)
status=$?
printf '\\n${EXIT}%s\\n' "$status"
exit "$status"
`].map(quote).join(' ')
}

export interface SSHTarget { host: string; family: 0|4|6 }

export function validateSSHTarget (input: string): SSHTarget|null {
    if (!input || input.length > 253 || /[^A-Za-z0-9.:[\]-]/.test(input)) {
        return null
    }
    if (input.startsWith('[') && input.endsWith(']')) {
        const host = input.slice(1, -1)
        return isIP(host) === 6 ? { host, family: 6 } : null
    }
    const family = isIP(input)
    if (family === 4 || family === 6) {
        return { host: input, family }
    }
    const labels = (input.endsWith('.') ? input.slice(0, -1) : input).split('.')
    // A resolver may otherwise interpret dotted octal/hex, shortened IPv4, or a
    // single numeric label as an address, despite isIP correctly rejecting it.
    if (labels.every(x => /^(?:[0-9]+|0x[0-9a-f]+)$/i.test(x)) ||
        !labels.every(x => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(x))) {
        return null
    }
    return { host: input, family: 0 }
}

function networkCommand (kind: 'ping'|'traceroute', target: SSHTarget): string {
    const argv = kind === 'ping' ? ['ping', '-n', '-c', '1', '-W', '1', '-w', '3'] :
        ['traceroute', '-n', '-m', String(MAX_HOPS), '-q', '1', '-w', '1', '-N', '1']
    if (target.family) {
        argv.push(`-${target.family}`)
    }
    argv.push('--', target.host)
    // tracepath has no flags for the required per-hop time or probe-count caps.
    const fallback = kind === 'traceroute' ? `elif command -v tracepath >/dev/null 2>&1; then
    printf '%s\\n' '${TOOL}tracepath-unsupported'
    exit 126
` : ''
    return shellCommand(`if command -v ${kind} >/dev/null 2>&1; then
    printf '%s\\n' '${TOOL}${kind}'
    exec ${argv.map(quote).join(' ')}
${fallback}else
    printf '%s\\n' '${TOOL}missing'
    exit 127
fi`)
}

export interface UtilityExecChannel {
    data$: Observable<Uint8Array>
    extendedData$: Observable<[number, Uint8Array]>
    closed$: Observable<void>
    close: () => Promise<void>
}
export interface UtilityExecOpenOptions {
    signal: AbortSignal
    /** Expose ownership before sending the exec request, including late activation after cancellation. */
    onChannel: (channel: UtilityExecChannel) => void
}
export type UtilityExecOpener = (command: string, options: UtilityExecOpenOptions) => Promise<UtilityExecChannel>
export interface SSHUtilityOptions {
    signal?: AbortSignal
    disconnected$?: Observable<void>
}

type ExecFailure = 'cancelled'|'disconnected'|'timeout'|'output-budget-exceeded'|'exec-failed'|'cleanup-failed'|'malformed-output'|'busy'
interface ExecMetadata { exitCode: number|null; stderr: string }
type ExecError = ExecMetadata & { status: ExecFailure }
type ExecResult = ExecError | { status: 'ok'; exitCode: number; stderr: string; stdout: string }

function outputBuffer (maxBytes: number, maxLines: number) {
    let size = 0, lines = 0, lineBytes = 0
    const bytes = new Uint8Array(maxBytes)
    return {
        add (chunk: Uint8Array): boolean {
            if (size + chunk.byteLength > maxBytes) {
                return false
            }
            for (const byte of chunk) {
                if (byte === 10) {
                    if (++lines > maxLines) {
                        return false
                    }
                    lineBytes = 0
                } else if (++lineBytes > MAX_LINE_BYTES) {
                    return false
                }
            }
            bytes.set(chunk, size)
            size += chunk.byteLength
            return true
        },
        text: () => Buffer.from(bytes.subarray(0, size)).toString('utf8'),
    }
}

function readExit (text: string): { exitCode: number; stdout: string }|null {
    const lines = text.split('\n')
    const trailer = lines[lines.length - 2]
    if (lines.pop() !== '' || !trailer || !/^TABBY_UTILITY_EXIT_V1 (?:0|[1-9][0-9]{0,2})$/.test(trailer)) {
        return null
    }
    lines.pop()
    const exitCode = Number(trailer.slice(EXIT.length))
    return exitCode <= 255 && !lines.some(line => line.startsWith(EXIT)) ? { exitCode, stdout: lines.join('\n') } : null
}

async function execute (
    openChannel: UtilityExecOpener,
    command: string,
    deadlineMs: number,
    stdoutBytes: number,
    options: SSHUtilityOptions,
): Promise<ExecResult> {
    if (options.signal?.aborted) {
        return { status: 'cancelled', exitCode: null, stderr: '' }
    }
    const abort = new AbortController()
    const readers = new Subscription()
    const closeObserver = new Subscription()
    const stdout = outputBuffer(stdoutBytes, 1024)
    const stderr = outputBuffer(16 * 1024, 256)
    let channel: UtilityExecChannel|undefined
    let stopped = false, opened = false, closed = false, closeSent = false
    let finish!: (failure: ExecFailure|null) => void
    let cleaned!: () => void
    const result = new Promise<ExecFailure|null>(resolve => { finish = resolve })
    const cleanup = new Promise<void>(resolve => { cleaned = resolve })

    const closeChannel = () => {
        if (channel && !closed && !closeSent) {
            closeSent = true
            const owned = channel
            // In case a buffered output event stops us during subscription, attach
            // the close observer before invoking native close.
            void Promise.resolve().then(() => closed ? undefined : owned.close()).catch(() => {})
        }
    }
    const stop = (failure: ExecFailure|null) => {
        if (!stopped) {
            stopped = true
            readers.unsubscribe()
            if (failure) {
                abort.abort()
                closeChannel()
            }
            finish(failure)
        }
    }
    const onChannel = (owned: UtilityExecChannel) => {
        if (channel) {
            return
        }
        channel = owned
        const read = (buffer: ReturnType<typeof outputBuffer>, chunk: Uint8Array) => {
            if (!stopped && !buffer.add(chunk)) {
                stop('output-budget-exceeded')
            }
        }
        const failed = () => stop('exec-failed')
        const onClosed = (failure: ExecFailure|null) => {
            closed = true
            stop(failure)
            cleaned()
            closeObserver.unsubscribe()
        }
        closeObserver.add(owned.closed$.subscribe({
            next: () => onClosed(null),
            complete: () => onClosed('disconnected'),
            error: failed,
        }))
        // A buffered output notification can abort synchronously while subscribing.
        if (!stopped) {
            readers.add(owned.data$.subscribe({ next: chunk => read(stdout, chunk), error: failed }))
        }
        if (!stopped) {
            readers.add(owned.extendedData$.subscribe({
                next: ([, chunk]) => read(stderr, chunk),
                error: failed,
            }))
        }
        if (stopped) {
            closeChannel()
        }
    }
    const onCancel = () => stop('cancelled')
    options.signal?.addEventListener('abort', onCancel, { once: true })
    readers.add(options.disconnected$?.subscribe(() => stop('disconnected')))
    const timer = setTimeout(() => stop('timeout'), deadlineMs)
    if (stopped) {
        cleaned()
    } else {
        void (async () => {
            try {
                onChannel(await openChannel(command, { signal: abort.signal, onChannel }))
            } catch (error) {
                stop(error instanceof Error && 'code' in error && error.code === 'busy' ? 'busy' : 'exec-failed')
            } finally {
                opened = true
                if (!channel) {
                    cleaned()
                }
            }
        })()
    }

    let failure = await result
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', onCancel)
    if (!closed && (!opened || channel)) {
        let cleanupTimer: ReturnType<typeof setTimeout>|undefined
        const confirmed = await Promise.race([
            cleanup.then(() => true),
            new Promise<false>(resolve => { cleanupTimer = setTimeout(() => resolve(false), CLEANUP_MS) }),
        ])
        clearTimeout(cleanupTimer)
        if (!confirmed) {
            // A late onChannel still issues close. Never report this slot reusable
            // unless we actually observed release (or no channel was allocated).
            failure = 'cleanup-failed'
            closeObserver.unsubscribe()
        }
    }
    const summary = stderr.text().replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, ' ').trim().slice(0, 1024)
    const envelope = readExit(stdout.text())
    if (failure || !envelope) {
        return { status: failure ?? 'malformed-output', exitCode: envelope?.exitCode ?? null, stderr: summary }
    }
    return { status: 'ok', stderr: summary, ...envelope }
}

interface MetricIssue {
    status: 'unsupported'|'error'
    reason: 'unavailable'|'missing-fields'|'no-devices'|'read-failed'|'malformed'|'overflow'
}
type ParsedMetric<T> = { status: 'ok'; value: T } | MetricIssue
export type SSHMetric<T> = ParsedMetric<T> | { status: 'warming' }
interface Memory { totalBytes: number; usedBytes: number }
interface Disk { readBytesPerSecond: number; writeBytesPerSecond: number }
type DiskCounters = Map<string, number[]>

function counters (fields: string[]): number[]|null {
    const n = fields.map(Number)
    return fields.every(x => /^[0-9]+$/.test(x)) && n.every(Number.isSafeInteger) ? n : null
}

function malformed (): MetricIssue {
    return { status: 'error', reason: 'malformed' }
}

export function parseLinuxMetrics (text: string): {
    cpu: ParsedMetric<number[]>
    memory: ParsedMetric<Memory>
    disk: ParsedMetric<DiskCounters>
}|null {
    // Only line delimiters and /proc's horizontal tabs are allowed as control characters.
    if (/[^\x20-\x7e\t\n]/.test(text)) {
        return null
    }
    const rows = text.split('\n')
    if (rows[rows.length - 1] === '') {
        rows.pop()
    }
    if (rows.pop() !== `${METRICS} end`) {
        return null
    }
    const groups: Record<'cpu'|'mem'|'disk', string[][]> = { cpu: [], mem: [], disk: [] }
    for (const row of rows) {
        const match = /^TABBY_METRICS_V1 (cpu|mem|disk)(?:-(unsupported|error)| +(.+))$/.exec(row)
        if (!match) {
            return null
        }
        groups[match[1] as keyof typeof groups].push(match[2] ? [match[2]] : match[3].trim().split(/[ \t]+/))
    }
    function metric<T> (group: keyof typeof groups, parse: (r: string[][]) => ParsedMetric<T>): ParsedMetric<T> {
        const records = groups[group]
        const markers = records.filter(r => r.length === 1 && (r[0] === 'unsupported' || r[0] === 'error'))
        if (markers.length) {
            if (markers.length !== records.length || markers.length !== 1) {
                return malformed()
            }
            return markers[0][0] === 'unsupported' ? { status: 'unsupported', reason: 'unavailable' } :
                { status: 'error', reason: 'read-failed' }
        }
        return parse(records)
    }
    return {
        cpu: metric('cpu', records => {
            if (records.length !== 1 || records[0][0] !== 'cpu') {
                return malformed()
            }
            const fields = records[0].slice(1)
            const values = counters(fields)
            if (!values) {
                return malformed()
            }
            if (values.length < 8) {
                return { status: 'unsupported', reason: 'missing-fields' }
            }
            const value = values.slice(0, 8) // guest fields are already counted in user/nice
            return Number.isSafeInteger(value.reduce((a, b) => a + b, 0)) ? { status: 'ok', value } :
                { status: 'error', reason: 'overflow' }
        }),
        memory: metric('mem', records => {
            const values = new Map<string, number>()
            for (const [key, kib, unit, ...rest] of records) {
                const value = counters([kib])?.[0]
                if (!(key === 'MemTotal:' || key === 'MemAvailable:') || values.has(key) ||
                    value === undefined || unit !== 'kB' || rest.length) {
                    return malformed()
                }
                values.set(key, value)
            }
            const total = values.get('MemTotal:'), available = values.get('MemAvailable:')
            if (total === undefined || available === undefined) {
                return { status: 'error', reason: 'missing-fields' }
            }
            if (!total || available > total) {
                return malformed()
            }
            return Number.isSafeInteger(total * 1024) ?
                { status: 'ok', value: { totalBytes: total * 1024, usedBytes: (total - available) * 1024 } } :
                { status: 'error', reason: 'overflow' }
        }),
        disk: metric('disk', records => {
            const value: DiskCounters = new Map()
            const names = new Set<string>(), deviceIds = new Set<string>()
            for (const [major, minor, name, read, written, ...rest] of records) {
                const numbers = counters([major, minor, read, written])
                if (!numbers || !/^[A-Za-z0-9_.!-]+$/.test(name ?? '') || rest.length) {
                    return malformed()
                }
                const id = `${numbers[0]}:${numbers[1]}`
                if (names.has(name) || deviceIds.has(id)) {
                    return malformed()
                }
                names.add(name)
                deviceIds.add(id)
                value.set(`${id}:${name}`, numbers.slice(2))
            }
            return value.size ? { status: 'ok', value } : { status: 'unsupported', reason: 'no-devices' }
        }),
    }
}

function delta (current: number[], previous: number[]): number[]|null {
    const differences = current.map((n, i) => n - previous[i])
    return differences.some(n => n < 0) ? null : differences
}

export type SSHMetricsResult = ExecError | (ExecMetadata & {
    status: 'ok'; collectedAtMs: number
    cpu: SSHMetric<{ busyPercent: number }>
    memory: SSHMetric<Memory>
    disk: SSHMetric<Disk>
})

type NetworkError = ExecFailure|'invalid-target'|'tool-missing'|'tool-unsupported'|'permission-denied'|'target-unresolved'|'unreachable'
export interface SSHTraceHop { hop: number; rttMs: number|null; address: string|null; annotation?: string }
type NetworkMetadata = ExecMetadata & { target: string; tool: 'ping'|'traceroute'|'tracepath'|null }
type NetworkFailure = NetworkMetadata & { status: NetworkError }
export type SSHPingResult = NetworkFailure | (NetworkMetadata & (
    { status: 'reply'; rttMs: number; rttComparison: '='|'<' } | { status: 'no-reply' }
))
export type SSHTracerouteResult = NetworkFailure | (NetworkMetadata & { status: 'ok'; hops: SSHTraceHop[] })

function networkOutput (result: ExecResult, kind: 'ping'|'traceroute', target: string): NetworkFailure|{
    status: 'parse'; output: string; meta: NetworkMetadata
} {
    const meta: NetworkMetadata = { target, tool: null, exitCode: result.exitCode, stderr: result.stderr }
    if (result.status !== 'ok') {
        return { ...meta, status: result.status }
    }
    if (/[^\x20-\x7e\t\n]/.test(result.stdout)) {
        return { ...meta, status: 'malformed-output' }
    }
    const lines = result.stdout.split('\n')
    const marker = lines.shift()
    if (marker === `${TOOL}missing` && result.exitCode === 127) {
        return { ...meta, status: 'tool-missing' }
    }
    if (kind === 'traceroute' && marker === `${TOOL}tracepath-unsupported` && result.exitCode === 126) {
        return { ...meta, tool: 'tracepath', status: 'tool-unsupported' }
    }
    if (marker !== `${TOOL}${kind}`) {
        return { ...meta, status: 'malformed-output' }
    }
    meta.tool = kind
    const output = lines.join('\n')
    if (result.exitCode !== 0) {
        const diagnostic = `${meta.stderr}\n${output}`
        if (/permission denied|operation not permitted|must be root|datagram receive error: operation not permitted/i.test(diagnostic)) {
            return { ...meta, status: 'permission-denied' }
        }
        if (/name or service not known|temporary failure in name resolution|unknown host|bad address|cannot resolve/i.test(diagnostic)) {
            return { ...meta, status: 'target-unresolved' }
        }
        if (/destination (?:host|net|network|port|protocol) unreachable|network is unreachable|no route to host/i.test(diagnostic)) {
            return { ...meta, status: 'unreachable' }
        }
        if (/invalid option|unknown option|usage:/i.test(diagnostic)) {
            return { ...meta, status: 'tool-unsupported' }
        }
        if (!(kind === 'ping' && result.exitCode === 1)) {
            return { ...meta, status: 'exec-failed' }
        }
    }
    return { status: 'parse', meta, output }
}

export class SSHMetrics {
    private previousCpu?: number[]
    private previousDisk?: { at: number; counters: DiskCounters }

    private readonly openChannel: UtilityExecOpener

    constructor (openChannel: UtilityExecOpener) {
        this.openChannel = openChannel
    }

    async sample (options: SSHUtilityOptions = {}): Promise<SSHMetricsResult> {
        const result = await execute(this.openChannel, shellCommand(metricsScript), 5000, 64 * 1024, options)
        if (result.status !== 'ok') {
            return result
        }
        const { exitCode, stderr, stdout } = result
        if (exitCode !== 0) {
            return { status: 'exec-failed', exitCode, stderr }
        }
        const parsed = parseLinuxMetrics(stdout)
        if (!parsed) {
            return { status: 'malformed-output', exitCode, stderr }
        }
        const at = performance.now()
        let cpu: SSHMetric<{ busyPercent: number }> = { status: 'warming' }
        if (parsed.cpu.status === 'ok') {
            const change = this.previousCpu && delta(parsed.cpu.value, this.previousCpu)
            const total = change?.reduce((a, b) => a + b, 0)
            if (change && total) {
                cpu = { status: 'ok', value: { busyPercent: (total - change[3] - change[4]) / total * 100 } }
            }
            this.previousCpu = parsed.cpu.value
        } else {
            cpu = parsed.cpu
            this.previousCpu = undefined
        }
        let disk: SSHMetric<Disk> = { status: 'warming' }
        if (parsed.disk.status === 'ok') {
            const previous = this.previousDisk
            const current = parsed.disk.value
            if (previous && at > previous.at && current.size === previous.counters.size) {
                let read = 0, written = 0, stable = true
                for (const [key, value] of current) {
                    const baseline = previous.counters.get(key)
                    const change = baseline && delta(value, baseline)
                    if (!change) {
                        stable = false
                        break
                    }
                    read += change[0]
                    written += change[1]
                }
                if (stable) {
                    const seconds = (at - previous.at) / 1000
                    disk = Number.isSafeInteger(read * 512) && Number.isSafeInteger(written * 512) ? {
                        status: 'ok', value: { readBytesPerSecond: read * 512 / seconds, writeBytesPerSecond: written * 512 / seconds },
                    } : { status: 'error', reason: 'overflow' }
                }
            }
            this.previousDisk = { at, counters: current }
        } else {
            disk = parsed.disk
            this.previousDisk = undefined
        }
        return { status: 'ok', cpu, disk, memory: parsed.memory, collectedAtMs: Date.now(), exitCode, stderr }
    }

    async ping (input: string, options: SSHUtilityOptions = {}): Promise<SSHPingResult> {
        const result = await this.network('ping', input, options)
        if (result.status !== 'parse') {
            return result
        }
        const { meta, output } = result
        const reply = /^\d+ bytes from [^\n]+: icmp_(?:seq|req)=\d+[^\n]*\btime([=<])([0-9]+(?:\.[0-9]+)?)\s*ms[ \t]*$/m.exec(output)
        if (meta.exitCode === 0 && reply && Number.isFinite(Number(reply[2]))) {
            return { ...meta, status: 'reply', rttComparison: reply[1] === '<' ? '<' : '=', rttMs: Number(reply[2]) }
        }
        if (meta.exitCode === 1 && !reply && /^1 packets? transmitted, 0 (?:packets? )?received(?:,.*)?$/m.test(output)) {
            return { ...meta, status: 'no-reply' }
        }
        return { ...meta, status: 'malformed-output' }
    }

    async traceroute (input: string, options: SSHUtilityOptions = {}): Promise<SSHTracerouteResult> {
        const result = await this.network('traceroute', input, options)
        if (result.status !== 'parse') {
            return result
        }
        const { meta, output } = result
        const lines = output.trim().split('\n')
        if (!/^traceroute to .+/.test(lines.shift() ?? '') || !lines.length || lines.length > MAX_HOPS) {
            return { ...meta, status: 'malformed-output' }
        }
        const hops: SSHTraceHop[] = []
        for (const line of lines) {
            const match = /^\s*(\d+)\s+(?:\*|([A-Fa-f0-9.:]+)\s+(\d+(?:\.\d+)?)\s+ms(?:\s+(![A-Z0-9]+))?)\s*$/.exec(line)
            const hop = Number(match?.[1])
            if (!match || hop !== hops.length + 1 || (match[2] && (!isIP(match[2]) || !Number.isFinite(Number(match[3]))))) {
                return { ...meta, status: 'malformed-output' }
            }
            hops.push({ hop, address: match[2] ?? null, rttMs: match[2] ? Number(match[3]) : null,
                ...(match[4] ? { annotation: match[4] } : {}) })
        }
        return { ...meta, status: 'ok', hops }
    }

    private async network (kind: 'ping'|'traceroute', input: string, options: SSHUtilityOptions) {
        const target = validateSSHTarget(input)
        if (!target) {
            return { status: 'invalid-target', target: input, tool: null, exitCode: null, stderr: '' } as const
        }
        const traceroute = kind === 'traceroute'
        const result = await execute(this.openChannel, networkCommand(kind, target), traceroute ? 30000 : 5000,
            (traceroute ? 128 : 64) * 1024, options)
        return networkOutput(result, kind, target.host)
    }
}
