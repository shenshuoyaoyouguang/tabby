export const TEXT_PREVIEW_LIMIT = 1024 * 1024
export const IMAGE_PREVIEW_LIMIT = 8 * 1024 * 1024
const PIXEL_LIMIT = 20_000_000
const READ_TIMEOUT = 10_000
const READ_CHUNK = 256 * 1024

export interface PreviewFile {
    size: number
    modified: Date
    isDirectory: boolean
    isSymlink: boolean
    isRegularFile: boolean
    /** Opaque server identity/version that changes when the file content changes. */
    fingerprint?: string
}

interface ReadOptions {
    signal: AbortSignal
    deadline: number
    queue: boolean
}

export interface PreviewSource {
    stat: (options: ReadOptions) => Promise<PreviewFile>
    openRead: (options: ReadOptions) => Promise<{
        read: (maxBytes: number) => Promise<Uint8Array>
        close: () => Promise<void>
    }>
}

type ImageType = 'image/png'|'image/jpeg'|'image/webp'
export type PreviewContent = { kind: 'text', text: string } | {
    kind: 'image', bytes: Uint8Array, type: ImageType, width: number, height: number
}

export type PreviewProblem = 'unsupported'|'too-large'|'changed'|'timeout'|'failed'|'disconnected'

export class PreviewError extends Error {
    readonly problem: PreviewProblem

    constructor (problem: PreviewProblem) {
        super(problem)
        this.problem = problem
    }
}

const textExtensions = new Set(['', '.txt', '.text', '.log', '.md', '.csv', '.tsv', '.json', '.jsonl', '.ini', '.conf', '.cfg', '.yaml', '.yml', '.toml'])

export function supportsTextPreview (name: string): boolean {
    const ext = (/\.[^.]+$/.exec(name.toLowerCase()))?.[0] ?? ''
    return textExtensions.has(ext)
}

function previewType (name: string): 'text'|ImageType {
    const ext = (/\.[^.]+$/.exec(name.toLowerCase()))?.[0] ?? ''
    switch (ext) {
        case '.png': return 'image/png'
        case '.jpg': case '.jpeg': return 'image/jpeg'
        case '.webp': return 'image/webp'
        default:
            if (!textExtensions.has(ext)) {
                throw new PreviewError('unsupported')
            }
            return 'text'
    }
}

function signature (bytes: Uint8Array, offset: number, expected: string): boolean {
    return offset + expected.length <= bytes.length && [...expected].every((value, i) => bytes[offset + i] === value.charCodeAt(0))
}

function imageDimensions (bytes: Uint8Array, type: ImageType): [number, number] {
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (type === 'image/png' && bytes.length >= 45 && signature(bytes, 0, '\x89PNG\r\n\x1a\n') &&
        data.getUint32(8) === 13 && signature(bytes, 12, 'IHDR')) {
        let hasPixels = false
        // Reject animation and require a bounded, complete chunk stream.
        for (let i = 33; i + 12 <= bytes.length;) {
            const size = data.getUint32(i)
            const end = i + 12 + size
            if (end > bytes.length || ['acTL', 'fcTL', 'fdAT', 'IHDR'].some(chunk => signature(bytes, i + 4, chunk))) {
                break
            }
            hasPixels ||= signature(bytes, i + 4, 'IDAT')
            if (signature(bytes, i + 4, 'IEND')) {
                if (size === 0 && end === bytes.length && hasPixels) {
                    return [data.getUint32(16), data.getUint32(20)]
                }
                break
            }
            i = end
        }
    }
    if (type === 'image/jpeg' && bytes.length >= 4 && data.getUint16(0) === 0xffd8 && data.getUint16(bytes.length - 2) === 0xffd9) {
        let size: [number, number]|undefined = undefined
        let scan = false
        for (let i = 2; i < bytes.length;) {
            // Entropy-coded scans can only escape FF with a zero byte or a restart marker.
            const next = bytes.indexOf(0xff, i)
            if (next === -1 || (!scan && next !== i)) {
                break
            }
            i = next + 1
            while (bytes[i] === 0xff) {
                i++
            }
            const marker = bytes[i++]
            if (scan && (marker === 0 || (marker >= 0xd0 && marker <= 0xd7))) {
                continue
            }
            if (marker === 0xd9 && scan && i === bytes.length && size) {
                return size
            }
            scan = false
            if (marker < 0xc0 || marker === 0xd8 || marker === 0xd9 || marker === 0xdc || i + 2 > bytes.length) {
                break
            }
            const length = data.getUint16(i)
            if (length < 2 || i + length > bytes.length) {
                break
            }
            if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
                if (![0xc0, 0xc1].includes(marker) || size !== undefined || length < 8) {
                    break
                }
                size = [data.getUint16(i + 5), data.getUint16(i + 3)]
            }
            scan = marker === 0xda
            i += length
        }
    }
    if (type === 'image/webp' && bytes.length >= 20 && signature(bytes, 0, 'RIFF') &&
        signature(bytes, 8, 'WEBP') && data.getUint32(4, true) + 8 === bytes.length) {
        let canvas: [number, number]|undefined = undefined
        let pixels: [number, number]|undefined = undefined
        const uint24 = (i: number) => bytes[i] + (bytes[i + 1] << 8) + (bytes[i + 2] << 16)
        let i = 12
        for (; i + 8 <= bytes.length;) {
            const size = data.getUint32(i + 4, true)
            const body = i + 8
            const end = body + size + (size % 2)
            if (end > bytes.length || signature(bytes, i, 'ANIM') || signature(bytes, i, 'ANMF')) {
                break
            }
            if (signature(bytes, i, 'VP8X')) {
                if (i !== 12 || size !== 10 || (bytes[body] & 2)) {
                    break
                }
                canvas = [uint24(body + 4) + 1, uint24(body + 7) + 1]
            } else if (signature(bytes, i, 'VP8 ')) {
                if (pixels !== undefined || size < 10 || (bytes[body] & 1) || !signature(bytes, body + 3, '\x9d\x01\x2a')) {
                    break
                }
                pixels = [data.getUint16(body + 6, true) & 0x3fff, data.getUint16(body + 8, true) & 0x3fff]
            } else if (signature(bytes, i, 'VP8L')) {
                if (pixels !== undefined || size < 5 || bytes[body] !== 0x2f) {
                    break
                }
                const dimensions = data.getUint32(body + 1, true)
                pixels = [(dimensions & 0x3fff) + 1, ((dimensions >>> 14) & 0x3fff) + 1]
            }
            i = end
        }
        if (i === bytes.length && pixels !== undefined && (canvas === undefined || (canvas[0] === pixels[0] && canvas[1] === pixels[1]))) {
            return pixels
        }
    }
    throw new PreviewError('unsupported')
}

function parseContent (bytes: Uint8Array, type: 'text'|ImageType): PreviewContent {
    if (type === 'text') {
        let text = ''
        try {
            text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        } catch {
            throw new PreviewError('unsupported')
        }
        // Permit ordinary text whitespace, but reject controls and recognizable active document formats.
        // The UI still binds the result as text, never as HTML.
        const activeMarkup = /<(?:!doctype\s+html\b|\?xml\b|(?:html|head|body|svg|script)(?:[\s/>]))/i
        const markupDocument = /^\s*<(?:!--|[a-z][\w:-]*(?:[\s/>]))/i
        // eslint-disable-next-line no-control-regex
        const hasControls = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)
        if (hasControls || /^\s*#!/.test(text) || activeMarkup.test(text) || markupDocument.test(text)) {
            throw new PreviewError('unsupported')
        }
        return { kind: 'text', text }
    }
    const [width, height] = imageDimensions(bytes, type)
    if (width <= 0 || height <= 0) {
        throw new PreviewError('unsupported')
    }
    if (width * height > PIXEL_LIMIT) {
        throw new PreviewError('too-large')
    }
    return { kind: 'image', bytes, type, width, height }
}

function sameMetadata (a: PreviewFile, b: PreviewFile): boolean {
    return a.size === b.size && a.modified.getTime() === b.modified.getTime() &&
        a.isDirectory === b.isDirectory && a.isSymlink === b.isSymlink && a.isRegularFile === b.isRegularFile
}

function sameFile (a: PreviewFile, b: PreviewFile): boolean {
    return !!a.fingerprint && !!b.fingerprint && sameMetadata(a, b) && a.fingerprint === b.fingerprint
}

function stableDuringRead (a: PreviewFile, b: PreviewFile): boolean {
    return sameMetadata(a, b) && a.fingerprint === b.fingerprint
}

async function readBytes (source: PreviewSource, file: PreviewFile, options: ReadOptions): Promise<Uint8Array> {
    const bytes = new Uint8Array(file.size)
    const handle = await source.openRead(options)
    try {
        for (let offset = 0; offset < bytes.length;) {
            options.signal.throwIfAborted()
            const size = Math.min(READ_CHUNK, bytes.length - offset)
            const chunk = await handle.read(size)
            options.signal.throwIfAborted()
            if (!chunk.length || chunk.length > size) {
                throw new PreviewError('changed')
            }
            bytes.set(chunk, offset)
            offset += chunk.length
        }
    } finally {
        await handle.close()
    }
    return bytes
}

function sameBytes (a: Uint8Array, b: Uint8Array): boolean {
    return a.length === b.length && a.every((byte, index) => byte === b[index])
}

export async function readSFTPPreview (
    source: PreviewSource,
    name: string,
    options: ReadOptions,
    previous?: PreviewFile,
): Promise<{ file: PreviewFile, content: PreviewContent }|undefined> {
    options.signal.throwIfAborted()
    const type = previewType(name)
    const file = await source.stat(options)
    options.signal.throwIfAborted()
    if (file.isDirectory || file.isSymlink || !file.isRegularFile || !Number.isSafeInteger(file.size) || file.size < 0) {
        throw new PreviewError('unsupported')
    }
    if (file.size > (type === 'text' ? TEXT_PREVIEW_LIMIT : IMAGE_PREVIEW_LIMIT)) {
        throw new PreviewError('too-large')
    }
    // SFTP's size and mtime attributes often have one-second precision. Only a
    // provider-issued token can safely skip a follow-mode read.
    if (previous && sameFile(file, previous)) {
        return undefined
    }

    const bytes = await readBytes(source, file, options)
    options.signal.throwIfAborted()
    const after = await source.stat(options)
    options.signal.throwIfAborted()
    if (!stableDuringRead(file, after)) {
        throw new PreviewError('changed')
    }
    if (!file.fingerprint) {
        // SFTP servers often report mtimes with one-second precision. A second
        // bounded read verifies the content when stat metadata cannot prove it
        // stayed unchanged during the first read.
        const verification = await readBytes(source, after, options)
        options.signal.throwIfAborted()
        const verifiedAfter = await source.stat(options)
        options.signal.throwIfAborted()
        if (!stableDuringRead(after, verifiedAfter) || !sameBytes(bytes, verification)) {
            throw new PreviewError('changed')
        }
    }
    return { file, content: parseContent(bytes, type) }
}

export function previewFollowSeconds (seconds: number): number {
    return Number.isFinite(seconds) ? Math.max(2, Math.min(60, seconds)) : 5
}

interface PreviewOptions<T> {
    source: PreviewSource
    name: string
    seconds: () => number
    prepare: (content: PreviewContent, signal: AbortSignal) => Promise<T>
    dispose: (content: T) => void
    changed: () => void
}

export class SFTPPreview<T> {
    content?: T
    problem?: PreviewProblem
    updating = false
    following = false
    private file?: PreviewFile
    private timer?: ReturnType<typeof setTimeout>
    private inFlight?: { controller: AbortController, automatic: boolean }
    private pending = false
    private stopped = false
    private closed = false

    constructor (private readonly options: PreviewOptions<T>) { }

    refresh (): void {
        this.run(false)
    }

    setFollow (enabled: boolean): void {
        this.following = enabled && !this.stopped
        if (!this.following) {
            clearTimeout(this.timer)
            if (this.inFlight?.automatic) {
                this.inFlight.controller.abort()
                this.updating = false
            }
        } else {
            this.schedule()
        }
        this.options.changed()
    }

    disconnect (): void {
        if (this.stopped) {
            return
        }
        this.problem = 'disconnected'
        this.stop()
        this.options.changed()
    }

    close (): void {
        if (this.closed) {
            return
        }
        this.closed = true
        this.stop()
        if (this.content !== undefined) {
            this.options.dispose(this.content)
            this.content = undefined
        }
    }

    private stop (): void {
        this.stopped = true
        this.following = false
        this.pending = false
        this.updating = false
        clearTimeout(this.timer)
        this.inFlight?.controller.abort()
    }

    private schedule (): void {
        clearTimeout(this.timer)
        if (this.following && !this.inFlight) {
            this.timer = setTimeout(() => this.run(true), previewFollowSeconds(this.options.seconds()) * 1000)
        }
    }

    private run (automatic: boolean): void {
        if (this.stopped) {
            return
        }
        if (this.inFlight) {
            this.pending ||= !automatic
            return
        }
        clearTimeout(this.timer)
        const controller = new AbortController()
        const { signal } = controller
        this.inFlight = { controller, automatic }
        const deadline = Date.now() + READ_TIMEOUT
        const timeout = setTimeout(() => {
            controller.abort()
            this.updating = false
            this.problem = 'timeout'
            this.options.changed()
        }, READ_TIMEOUT)
        signal.addEventListener('abort', () => clearTimeout(timeout), { once: true })
        this.updating = true
        this.options.changed()
        void (async () => {
            try {
                const { source, name, prepare } = this.options
                // A failed refresh needs a full retry, even if metadata matches the last good read.
                const previous = automatic && !this.problem ? this.file : undefined
                const result = await readSFTPPreview(source, name, { signal, deadline, queue: !automatic }, previous)
                if (result) {
                    const content = await prepare(result.content, signal)
                    if (signal.aborted) {
                        this.options.dispose(content)
                        return
                    }
                    if (this.content !== undefined) {
                        this.options.dispose(this.content)
                    }
                    this.content = content
                    this.file = result.file
                }
                if (!signal.aborted) {
                    this.problem = undefined
                }
            } catch (error) {
                if (!signal.aborted && !(automatic && error?.code === 'busy')) {
                    this.problem = error instanceof PreviewError ? error.problem : 'failed'
                }
            } finally {
                clearTimeout(timeout)
                this.inFlight = undefined
                if (!this.stopped) {
                    this.updating = false
                    this.options.changed()
                    if (this.pending) {
                        this.pending = false
                        this.refresh()
                    } else {
                        this.schedule()
                    }
                }
            }
        })()
    }
}
