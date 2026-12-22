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
    editing = false
    editingText = ''
    confirmOverwrite = false
    confirmDiscard = false
    discardClosing = false
    saving = false
    private openEditorOnLoad = false
    saveError = ''
    private saveText?: (text: string) => Promise<void>

    constructor (public modal: NgbActiveModal, private changeDetector: ChangeDetectorRef) { }

    get canEdit (): boolean { return !!this.saveText }

    beginEditing (): void {
        const content = this.preview?.content
        if (content?.kind === 'text') {
            this.startEditing(content.text)
        }
    }

    load (name: string, remotePath: string, source: PreviewSource, followAllowed: boolean, seconds: number,
        saveText?: (text: string) => Promise<void>, openEditorOnLoad = false): void {
        this.name = name
        this.remotePath = remotePath
        this.saveText = saveText
        this.openEditorOnLoad = openEditorOnLoad
        this.configureFollow(followAllowed, seconds)
        this.preview = new SFTPPreview({
            source,
            name,
            seconds: () => this.followSeconds,
            prepare: preparePreview,
            dispose: disposePreview,
            changed: () => {
                if (this.openEditorOnLoad && !this.editing && this.preview?.content?.kind === 'text') {
                    this.beginEditing()
                    this.openEditorOnLoad = false
                }
                this.changeDetector.markForCheck()
            },
        })
        this.preview.refresh()
    }

    startEditing (text: string): void {
        if (!this.saveText) { return }
        this.editing = true
        this.editingText = text
        this.confirmOverwrite = false
        this.confirmDiscard = false
        this.saveError = ''
        this.preview?.setFollow(false)
    }

    stopEditing (): void {
        this.editing = false
        this.confirmOverwrite = false
        this.confirmDiscard = false
        this.discardClosing = false
        this.saveError = ''
    }

    requestClose (): void {
        if (this.editing && this.preview?.content?.kind === 'text' && this.editingText !== this.preview.content.text) {
            this.confirmDiscard = true
            this.discardClosing = true
            return
        }
        this.modal.dismiss()
    }

    handleEditorEscape (event: KeyboardEvent): void {
        event.stopPropagation()
        this.requestClose()
    }

    requestStopEditing (): void {
        if (this.editing && this.preview?.content?.kind === 'text' && this.editingText !== this.preview.content.text) {
            this.confirmDiscard = true
            this.discardClosing = false
            return
        }
        this.stopEditing()
    }

    discardChanges (): void {
        const close = this.discardClosing
        this.editing = false
        this.confirmDiscard = false
        this.discardClosing = false
        if (close) { this.modal.dismiss() }
    }

    async confirmSave (): Promise<void> {
        if (!this.saveText || this.saving) { return }
        this.saving = true
        this.saveError = ''
        try {
            await this.saveText(this.editingText)
            this.modal.close('saved')
        } catch (error) {
            this.saveError = error instanceof Error ? error.message : String(error)
        } finally {
            this.saving = false
            this.changeDetector.markForCheck()
        }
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
