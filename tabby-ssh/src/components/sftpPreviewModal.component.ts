import { CommonModule } from '@angular/common'
import { ChangeDetectionStrategy, ChangeDetectorRef, Component, OnDestroy } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'
import { TranslateModule } from '@ngx-translate/core'
import { PreviewContent, PreviewError, PreviewSource, SFTPPreview } from '../session/sftpPreview'

type DisplayPreview = { kind: 'text', text: string } | { kind: 'image', url: string, width: number, height: number }

async function preparePreview (content: PreviewContent, signal: AbortSignal): Promise<DisplayPreview> {
    if (content.kind === 'text') {
        return content
    }
    const url = URL.createObjectURL(new Blob([content.bytes], { type: content.type }))
    const image = new Image()
    const abort = () => image.removeAttribute('src')
    signal.addEventListener('abort', abort, { once: true })
    try {
        signal.throwIfAborted()
        image.src = url
        await image.decode()
        signal.throwIfAborted()
        // Account for EXIF orientation; dimensions must still match the preflight bounds.
        if (!((image.naturalWidth === content.width && image.naturalHeight === content.height) ||
            (image.naturalWidth === content.height && image.naturalHeight === content.width))) {
            throw new PreviewError('unsupported')
        }
        return { kind: 'image', url, width: image.naturalWidth, height: image.naturalHeight }
    } catch {
        URL.revokeObjectURL(url)
        throw new PreviewError('unsupported')
    } finally {
        signal.removeEventListener('abort', abort)
    }
}

function disposePreview (content: DisplayPreview): void {
    if (content.kind === 'image') {
        URL.revokeObjectURL(content.url)
    }
}

@Component({
    standalone: true,
    imports: [CommonModule, TranslateModule],
    templateUrl: './sftpPreviewModal.component.pug',
    styleUrls: ['./sftpPreviewModal.component.scss'],
    changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SFTPPreviewModalComponent implements OnDestroy {
    name = ''
    remotePath = ''
    followAllowed = true
    followSeconds = 5
    preview?: SFTPPreview<DisplayPreview>

    constructor (public modal: NgbActiveModal, private changeDetector: ChangeDetectorRef) { }

    load (name: string, remotePath: string, source: PreviewSource, followAllowed: boolean, seconds: number): void {
        this.name = name
        this.remotePath = remotePath
        this.configureFollow(followAllowed, seconds)
        this.preview = new SFTPPreview({
            source,
            name,
            seconds: () => this.followSeconds,
            prepare: preparePreview,
            dispose: disposePreview,
            changed: () => this.changeDetector.markForCheck(),
        })
        this.preview.refresh()
    }

    configureFollow (allowed: boolean, seconds: number): void {
        this.followAllowed = allowed
        this.followSeconds = seconds
        if (!allowed) {
            this.preview?.setFollow(false)
        }
        this.changeDetector.markForCheck()
    }

    ngOnDestroy (): void {
        this.preview?.close()
    }
}
