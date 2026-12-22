import * as C from 'constants'
import { posix as path } from 'path'
import { Component, ElementRef, HostListener, Input, NgZone, OnDestroy, Output, EventEmitter, Inject, forwardRef } from '@angular/core'
import { NgbModal, NgbModalRef } from '@ng-bootstrap/ng-bootstrap'
import { Subscription } from 'rxjs'
import { OPEN_READ } from 'russh'
import { FileUpload, HTMLFileUpload, DirectoryUpload, DirectoryDownload, MenuItemOptions, NotificationsService, PlatformService, CommandService, CommandLocation, ConfigService, AppService } from 'tabby-core'
import { SFTPSession, SFTPFile } from '../session/sftp'
import { SFTPOperationError, SFTPOperationOptions } from '../session/sftpCoordinator'
import { PreviewError, previewFollowSeconds, supportsTextPreview } from '../session/sftpPreview'
import { SSHSession } from '../session/ssh'
import { SFTPCreateDirectoryModalComponent } from './sftpCreateDirectoryModal.component'
import { SFTPPreviewModalComponent } from './sftpPreviewModal.component'
import { SSHTabComponent } from './sshTab.component'
import type { SSHMetrics } from '../session/sshMetrics'
import type { SSHSyncContext } from './sshSyncPanel.component'

interface PathSegment {
    name: string
    path: string
}

@Component({
    selector: 'sftp-panel',
    templateUrl: './sftpPanel.component.pug',
    styleUrls: ['./sftpPanel.component.scss'],
})
export class SFTPPanelComponent implements OnDestroy {
    @Input() session: SSHSession
    @Input() set active (value: boolean) {
        this.tabActive = value
        this.updateVisibility()
    }

    @Output() closed = new EventEmitter<void>()
    sftp: SFTPSession
    fileList: SFTPFile[]|null = null
    filteredFileList: SFTPFile[] = []
    @Input() path = '/'
    @Output() pathChange = new EventEmitter<string>()
    pathSegments: PathSegment[] = []
    @Input() cwdDetectionAvailable = false
    @Input() monitorMetrics: Pick<SSHMetrics, 'sample'|'ping'|'traceroute'>|null = null
    @Input() monitorSource = ''
    @Input() syncContext: SSHSyncContext|null = null
    activeView: 'files'|'monitor'|'sync' = 'files'
    editingPath: string|null = null
    showFilter = false
    filterText = ''
    refreshing = false
    disconnected = false
    listingFailed = false
    lastRefresh?: Date
    autoRefresh = false
    directoryPollingAllowed = true
    directoryPollSeconds = 5
    previewEnabled = true
    private followAllowed = true
    private followSeconds = 5
    private navigationGeneration = 0
    private connectionGeneration = 0
    private subscriptions = new Subscription()
    private listing?: { controller: AbortController, done: Promise<void>, automatic: boolean }
    private pendingRefresh = false
    private listingDirty = false
    private refreshTimer?: ReturnType<typeof setTimeout>
    private refreshTimerAutomatic = false
    private selection?: AbortController
    private failedRefreshes = 0
    private tabActive = true
    private inViewport = true
    private visible = true
    private sftpReady = false
    private destroyed = false
    private observer?: IntersectionObserver
    private previewModal?: NgbModalRef
    private itemClickTimer?: ReturnType<typeof setTimeout>
    selectedItemPath?: string

    constructor (
        private ngbModal: NgbModal,
        private notifications: NotificationsService,
        public platform: PlatformService,
        private commands: CommandService,
        private config: ConfigService,
        private app: AppService,
        private host: ElementRef<HTMLElement>,
        private zone: NgZone,
        @Inject(forwardRef(() => SSHTabComponent)) private tab: SSHTabComponent,
    ) { }

    async ngOnInit (): Promise<void> {
        this.applyConfig()
        this.subscriptions.add(this.config.changed$.subscribe(() => this.applyConfig()))
        this.subscriptions.add(this.app.activeTabChange$.subscribe(() => this.updateVisibility()))
        if (typeof IntersectionObserver !== 'undefined') {
            this.inViewport = false
            this.observer = new IntersectionObserver(([entry]) => this.zone.run(() => {
                this.inViewport = entry.isIntersecting
                this.updateVisibility()
            }))
            this.observer.observe(this.host.nativeElement)
        }
        this.updateVisibility()
        try {
            const sftp = await this.session.openSFTP()
            if (this.destroyed) {
                await sftp.close()
                return
            }
            this.sftp = sftp
            this.sftpReady = true
            this.connectionGeneration = sftp.coordinator.generation
            this.subscriptions.add(sftp.closed$.subscribe(() => {
                this.disconnected = true
                this.sftpReady = false
                this.cancelListing()
                this.previewModal?.componentInstance?.preview?.disconnect()
            }))
            await this.navigate(this.path)
        } catch (error) {
            if (!this.destroyed) {
                this.disconnected = true
                this.notifications.error(error instanceof Error ? error.message : String(error))
            }
        }
    }

    ngOnDestroy (): void {
        this.destroyed = true
        clearTimeout(this.itemClickTimer)
        clearTimeout(this.itemClickTimer)
        this.observer?.disconnect()
        this.subscriptions.unsubscribe()
        this.updateVisibility()
        if (this.sftpReady) {
            void this.sftp.close()
        }
    }

    setView (view: 'files'|'monitor'|'sync'): void {
        if (this.activeView === view) { return }
        if (this.activeView === 'files' && view !== 'files') {
            this.listingDirty = true
        }
        this.activeView = view
        this.updateVisibility()
    }

    @HostListener('document:visibilitychange')
    updateVisibility (): void {
        const activeTab = this.app.activeTab
        let tab = this.tab.parent
        while (tab && tab !== activeTab) {
            tab = tab.parent
        }
        const visible = !this.destroyed && this.activeView === 'files' && this.tabActive && this.inViewport && !this.host.nativeElement.ownerDocument.hidden &&
            (activeTab === this.tab || tab !== null)
        if (visible === this.visible) {
            return
        }
        this.visible = visible
        if (!visible) {
            this.cancelListing()
            this.closePreview()
        } else if (this.fileList === null || this.autoRefresh || this.listingDirty) {
            this.listingDirty = false
            this.refreshDirectory()
        }
    }

    async navigate (newPath: string, fallbackOnError = true): Promise<void> {
        if (!this.sftpReady || this.disconnected || this.destroyed) {
            return
        }
        const generation = ++this.navigationGeneration
        const previousPath = this.path
        this.cancelListing()
        this.closePreview()
        this.path = newPath
        this.pathChange.next(this.path)
        this.clearFilter()

        let p = newPath
        this.pathSegments = []
        while (p !== '/' && p !== '.') {
            this.pathSegments.unshift({ name: path.basename(p), path: p })
            const parent = path.dirname(p)
            if (parent === p) {
                break
            }
            p = parent
        }

        this.lastRefresh = undefined
        this.listingFailed = false
        this.failedRefreshes = 0
        this.fileList = null
        this.filteredFileList = []
        await this.listing?.done
        if (generation !== this.navigationGeneration || !this.canList) {
            return
        }
        await this.readDirectory(false)
        // readDirectory mutates listingFailed asynchronously; keep the fallback guard explicit.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (this.isCurrentNavigation(generation) && this.listingFailed && fallbackOnError && previousPath !== newPath) {
            await this.navigate(previousPath, false)
        }
    }

    refreshDirectory (): void {
        if (!this.canList) {
            return
        }
        if (this.listing) {
            this.pendingRefresh = true
            return
        }
        this.scheduleRefresh(100, false)
    }

    setAutoRefresh (enabled: boolean, seconds = this.directoryPollSeconds): void {
        this.directoryPollSeconds = previewFollowSeconds(seconds)
        this.autoRefresh = enabled && this.directoryPollingAllowed
        if (this.refreshTimerAutomatic) {
            clearTimeout(this.refreshTimer)
            this.refreshTimer = undefined
        }
        if (!this.autoRefresh && this.listing?.automatic) {
            this.listing.controller.abort()
        }
        this.schedulePoll()
    }

    trackItem (_index: number, item: SFTPFile): string {
        return item.fullPath
    }

    private isCurrentNavigation (generation: number): boolean {
        return generation === this.navigationGeneration
    }

    private get canList (): boolean {
        return this.visible && this.sftpReady && !this.disconnected
    }

    private operationOptions (signal: AbortSignal, deadline: number, queue: boolean): SFTPOperationOptions {
        return { owner: this.sftp.owner, generation: this.connectionGeneration, signal, deadline, queue }
    }

    private applyConfig (): void {
        const ssh = this.config.store.ssh
        this.previewEnabled = ssh?.sftpPreview !== false
        this.followAllowed = ssh?.sftpPreviewFollow !== false
        this.followSeconds = previewFollowSeconds(ssh?.sftpPreviewFollowSeconds)
        this.directoryPollingAllowed = ssh?.sftpDirectoryPolling !== false
        if (!this.directoryPollingAllowed) {
            this.setAutoRefresh(false)
        }
        if (!this.previewEnabled) {
            this.closePreview()
        } else {
            this.previewModal?.componentInstance.configureFollow(this.followAllowed, this.followSeconds)
        }
    }

    private cancelListing (): void {
        clearTimeout(this.refreshTimer)
        this.refreshTimer = undefined
        this.selection?.abort()
        this.pendingRefresh = false
        this.listing?.controller.abort()
        this.refreshing = false
    }

    private scheduleRefresh (delay: number, automatic: boolean): void {
        clearTimeout(this.refreshTimer)
        this.refreshTimerAutomatic = automatic
        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = undefined
            void this.readDirectory(automatic)
        }, delay)
    }

    private schedulePoll (): void {
        if (this.autoRefresh && this.canList && !this.listing && this.refreshTimer === undefined) {
            const seconds = this.failedRefreshes >= 3 ? Math.max(30, this.directoryPollSeconds) : this.directoryPollSeconds
            this.scheduleRefresh(seconds * 1000, true)
        }
    }

    private async readDirectory (automatic: boolean): Promise<void> {
        if (!this.canList || this.listing) {
            return
        }
        clearTimeout(this.refreshTimer)
        this.refreshTimer = undefined
        const generation = this.navigationGeneration
        const directory = this.path
        const controller = new AbortController()
        const { signal } = controller
        this.refreshing = true
        const done = Promise.resolve().then(async () => {
            try {
                signal.throwIfAborted()
                const files = await this.sftp.readdir(directory, this.operationOptions(signal, Date.now() + 10_000, !automatic))
                if (signal.aborted || generation !== this.navigationGeneration) {
                    return
                }
                const body = this.host.nativeElement.querySelector<HTMLElement>('.body')
                const scrollTop = body?.scrollTop
                this.fileList = files.sort((a, b) => Number(b.isDirectory) - Number(a.isDirectory) || a.name.localeCompare(b.name))
                this.updateFilteredList()
                if (body && scrollTop !== undefined) {
                    this.host.nativeElement.ownerDocument.defaultView?.requestAnimationFrame(() => {
                        if (this.canList && !signal.aborted && this.isCurrentNavigation(generation)) {
                            body.scrollTop = scrollTop
                        }
                    })
                }
                this.listingFailed = false
                this.failedRefreshes = 0
                this.lastRefresh = new Date()
            } catch (error) {
                if (signal.aborted || generation !== this.navigationGeneration || (automatic && error instanceof SFTPOperationError && error.code === 'busy')) {
                    return
                }
                this.listingFailed = true
                this.failedRefreshes++
                if (this.fileList === null) {
                    this.fileList = []
                }
                if (!automatic) {
                    this.notifications.error(error instanceof Error ? error.message : String(error))
                }
            } finally {
                this.listing = undefined
                this.refreshing = false
                if (this.pendingRefresh) {
                    this.pendingRefresh = false
                    this.refreshDirectory()
                } else {
                    this.schedulePoll()
                }
            }
        })
        this.listing = { controller, done, automatic }
        await done
    }

    getFileType (fileExtension: string): string {
        const codeExtensions = ['js', 'ts', 'py', 'java', 'cpp', 'h', 'cs', 'html', 'css', 'rb', 'php', 'swift', 'go', 'kt', 'sh', 'json', 'cc', 'c', 'xml', 'yaml', 'yml', 'toml', 'ini', 'conf', 'md', 'csv']
        const imageExtensions = ['jpg', 'jpeg', 'png', 'gif', 'bmp']
        const pdfExtensions = ['pdf']
        const archiveExtensions = ['zip', 'rar', 'tar', 'gz']
        const wordExtensions = ['doc', 'docx']
        const videoExtensions = ['mp4', 'avi', 'mkv', 'mov']
        const powerpointExtensions = ['ppt', 'pptx']
        const textExtensions = ['txt', 'log']
        const audioExtensions = ['mp3', 'wav', 'flac']
        const excelExtensions = ['xls', 'xlsx']

        const lowerCaseExtension = fileExtension.toLowerCase()

        if (codeExtensions.includes(lowerCaseExtension)) {
            return 'code'
        } else if (imageExtensions.includes(lowerCaseExtension)) {
            return 'image'
        } else if (pdfExtensions.includes(lowerCaseExtension)) {
            return 'pdf'
        } else if (archiveExtensions.includes(lowerCaseExtension)) {
            return 'archive'
        } else if (wordExtensions.includes(lowerCaseExtension)) {
            return 'word'
        } else if (videoExtensions.includes(lowerCaseExtension)) {
            return 'video'
        } else if (powerpointExtensions.includes(lowerCaseExtension)) {
            return 'powerpoint'
        } else if (textExtensions.includes(lowerCaseExtension)) {
            return 'text'
        } else if (audioExtensions.includes(lowerCaseExtension)) {
            return 'audio'
        } else if (excelExtensions.includes(lowerCaseExtension)) {
            return 'excel'
        } else {
            return 'unknown'
        }
    }

    getIcon (item: SFTPFile): string {
        if (item.isDirectory) {
            return 'fas fa-folder text-info'
        }
        if (item.isSymlink) {
            return 'fas fa-link text-warning'
        }
        const fileMatch = /\.([^.]+)$/.exec(item.name)
        const extension = fileMatch ? fileMatch[1] : null
        if (extension !== null) {
            const fileType = this.getFileType(extension)

            switch (fileType) {
                case 'unknown':
                    return 'fas fa-file'
                default:
                    return `fa-solid fa-file-${fileType} `
            }
        }
        return 'fas fa-file'
    }

    goUp (): void {
        this.navigate(path.dirname(this.path))
    }

    handleItemClick (item: SFTPFile): void {
        this.selectedItemPath = item.fullPath
        clearTimeout(this.itemClickTimer)
        if (item.isDirectory) { return }
        this.itemClickTimer = setTimeout(() => { void this.open(item) }, 220)
    }

    handleItemDoubleClick (item: SFTPFile, event: MouseEvent): void {
        event.preventDefault()
        event.stopPropagation()
        clearTimeout(this.itemClickTimer)
        this.selectedItemPath = item.fullPath
        if (item.isDirectory || item.isSymlink || this.isEditableTextFile(item)) {
            void this.open(item, this.isEditableTextFile(item))
        } else {
            void this.open(item)
        }
    }

    private isEditableTextFile (item: SFTPFile): boolean {
        if (item.isDirectory || item.isSymlink || (item.mode & C.S_IFMT) !== C.S_IFREG) { return false }
        return supportsTextPreview(item.name)
    }

    async open (item: SFTPFile, edit = false): Promise<void> {
        if (!this.canList) {
            return
        }
        this.selection?.abort()
        const controller = new AbortController()
        this.selection = controller
        const { signal } = controller
        try {
            if (item.isDirectory) {
                await this.navigate(item.fullPath)
            } else if (item.isSymlink) {
                const stat = await this.sftp.stat(item.fullPath, this.operationOptions(signal, Date.now() + 10_000, true))
                if (!signal.aborted) {
                    if (stat.isDirectory) {
                        await this.navigate(item.fullPath)
                    } else {
                        await this.previewItem(item, false)
                    }
                }
            } else {
                await this.previewItem(item, edit)
            }
        } catch (error) {
            if (!signal.aborted) {
                this.notifications.error(error instanceof Error ? error.message : String(error))
            }
        } finally {
            if (this.selection === controller) {
                this.selection = undefined
            }
        }
    }

    private async previewItem (item: SFTPFile, editable = false): Promise<void> {
        if (!this.canList) {
            return
        }
        if (!this.previewEnabled) {
            await this.downloadItem(item)
            return
        }
        this.closePreview()
        const modal = this.ngbModal.open(SFTPPreviewModalComponent, {
            size: editable ? 'xl' : 'lg', fullscreen: editable, backdrop: editable ? 'static' : true,
            keyboard: !editable, ariaLabelledBy: 'sftp-preview-title',
        })
        this.previewModal = modal
        const component: SFTPPreviewModalComponent = modal.componentInstance
        component.load(item.name, item.fullPath, {
            stat: async ({ signal, deadline, queue }) => {
                // Native stat follows links; refuse a symlink identified by the directory listing.
                if (item.isSymlink) {
                    throw new PreviewError('unsupported')
                }
                const file = await this.sftp.stat(item.fullPath, this.operationOptions(signal, deadline, queue))
                return {
                    size: file.size,
                    modified: file.modified,
                    isDirectory: file.isDirectory,
                    isSymlink: file.isSymlink,
                    isRegularFile: (file.mode & C.S_IFMT) === C.S_IFREG,
                }
            },
            openRead: ({ signal, deadline, queue }) => this.sftp.open(item.fullPath, OPEN_READ, this.operationOptions(signal, deadline, queue)),
        }, this.followAllowed, this.followSeconds, editable ? async text => {
            if (!this.canList || this.disconnected) { throw new Error('The SFTP connection is closed.') }
            const transfer = new HTMLFileUpload(new File([text], path.basename(item.fullPath), { type: 'text/plain' }))
            const signal = new AbortController().signal
            const options = this.operationOptions(signal, Date.now() + 120_000, true)
            await this.sftp.upload(item.fullPath, transfer, options)
            await this.sftp.chmod(item.fullPath, item.mode & 0o7777, options)
        } : undefined, editable)
        const result = await modal.result.catch(() => false)
        component.preview?.close()
        if (this.previewModal === modal) {
            this.previewModal = undefined
        }
        if (result === 'saved') {
            this.refreshDirectory()
        } else if (result === true) {
            await this.downloadItem(item)
        }
    }

    private closePreview (): void {
        const modal = this.previewModal
        this.previewModal = undefined
        modal?.componentInstance?.preview?.close()
        modal?.dismiss()
    }

    async downloadItem (item: SFTPFile): Promise<void> {
        if (item.isDirectory) {
            await this.downloadFolder(item)
            return
        }

        if (item.isSymlink) {
            const target = path.resolve(this.path, await this.sftp.readlink(item.fullPath))
            const stat = await this.sftp.stat(target)
            if (stat.isDirectory) {
                await this.downloadFolder(item)
                return
            }
            await this.download(item.fullPath, stat.mode, stat.size)
            return
        }

        await this.download(item.fullPath, item.mode, item.size)
    }

    async downloadFromButton (item: SFTPFile): Promise<void> {
        try {
            await this.downloadItem(item)
        } catch (error) {
            this.notifications.error(error instanceof Error ? error.message : String(error))
        }
    }

    async openCreateDirectoryModal (): Promise<void> {
        const modal = this.ngbModal.open(SFTPCreateDirectoryModalComponent)
        const directoryName = await modal.result.catch(() => null)
        if (directoryName?.trim()) {
            this.sftp.mkdir(path.join(this.path, directoryName)).then(() => {
                this.notifications.notice('The directory was created successfully')
                this.navigate(path.join(this.path, directoryName))
            }).catch(() => {
                this.notifications.error('The directory could not be created')
            })
        }
    }

    async upload (): Promise<void> {
        const transfers = await this.platform.startUpload({ multiple: true })
        await Promise.all(transfers.map(t => this.uploadOne(t)))
    }

    async uploadFolder (): Promise<void> {
        const transfer = await this.platform.startUploadDirectory()
        await this.uploadOneFolder(transfer)
    }

    async uploadOneFolder (transfer: DirectoryUpload, accumPath = ''): Promise<void> {
        const savedPath = this.path
        for(const t of transfer.getChildrens()) {
            if (t instanceof DirectoryUpload) {
                try {
                    await this.sftp.mkdir(path.posix.join(this.path, accumPath, t.getName()))
                } catch {
                    // Intentionally ignoring errors from making duplicate dirs.
                }
                await this.uploadOneFolder(t, path.posix.join(accumPath, t.getName()))
            } else {
                await this.sftp.upload(path.posix.join(this.path, accumPath, t.getName()), t)
            }
        }
        if (this.path === savedPath) {
            this.refreshAfterUpload()
        }
    }

    async uploadOne (transfer: FileUpload): Promise<void> {
        const savedPath = this.path
        await this.sftp.upload(path.join(this.path, transfer.getName()), transfer)
        if (this.path === savedPath) {
            this.refreshAfterUpload()
        }
    }

    private refreshAfterUpload (): void {
        if (this.visible) {
            this.listingDirty = false
            this.refreshDirectory()
        } else {
            this.listingDirty = true
        }
    }

    async download (itemPath: string, mode: number, size: number): Promise<void> {
        const transfer = await this.platform.startDownload(path.basename(itemPath), mode, size)
        if (!transfer) {
            return
        }
        this.sftp.download(itemPath, transfer)
    }

    async downloadFolder (folder: SFTPFile): Promise<void> {
        try {
            const transfer = await this.platform.startDownloadDirectory(folder.name, 0)
            if (!transfer) {
                return
            }

            // Start background size calculation and download simultaneously
            const sizeCalculationPromise = this.calculateFolderSizeAndUpdate(folder, transfer)
            const downloadPromise = this.downloadFolderRecursive(folder, transfer, '')

            try {
                await Promise.all([sizeCalculationPromise, downloadPromise])
                transfer.setStatus('')
                transfer.setCompleted(true)
            } catch (error) {
                transfer.cancel()
                throw error
            } finally {
                transfer.close()
            }
        } catch (error) {
            this.notifications.error(`Failed to download folder: ${error.message}`)
            throw error
        }
    }

    private async calculateFolderSizeAndUpdate (folder: SFTPFile, transfer: DirectoryDownload) {
        let totalSize = 0
        const items = await this.sftp.readdir(folder.fullPath)
        for (const item of items) {
            if (item.isDirectory) {
                totalSize += await this.calculateFolderSizeAndUpdate(item, transfer)
            } else {
                totalSize += item.size
            }
            transfer.setTotalSize(totalSize)
        }
        return totalSize
    }

    private async downloadFolderRecursive (folder: SFTPFile, transfer: DirectoryDownload, relativePath: string): Promise<void> {
        const items = await this.sftp.readdir(folder.fullPath)

        for (const item of items) {
            if (transfer.isCancelled()) {
                throw new Error('Download cancelled')
            }

            const itemRelativePath = relativePath ? `${relativePath}/${item.name}` : item.name

            transfer.setStatus(itemRelativePath)
            if (item.isDirectory) {
                await transfer.createDirectory(itemRelativePath)
                await this.downloadFolderRecursive(item, transfer, itemRelativePath)
            } else {
                const fileDownload = await transfer.createFile(itemRelativePath, item.mode, item.size)
                await this.sftp.download(item.fullPath, fileDownload)
            }
        }
    }

    getModeString (item: SFTPFile): string {
        const s = 'SGdrwxrwxrwx'
        const e = '   ---------'
        const c = [
            0o4000, 0o2000, C.S_IFDIR,
            C.S_IRUSR, C.S_IWUSR, C.S_IXUSR,
            C.S_IRGRP, C.S_IWGRP, C.S_IXGRP,
            C.S_IROTH, C.S_IWOTH, C.S_IXOTH,
        ]
        let result = ''
        for (let i = 0; i < c.length; i++) {
            result += item.mode & c[i] ? s[i] : e[i]
        }
        return result
    }

    async buildContextMenu (item: SFTPFile): Promise<MenuItemOptions[]> {
        return this.commands.buildContextMenu([{ sftpItem: item, sftpPanel: this }], CommandLocation.SFTPItemMenu)
    }

    async showContextMenu (item: SFTPFile, event: MouseEvent): Promise<void> {
        if (this.disconnected) {
            event.preventDefault()
            return
        }
        event.preventDefault()
        const menu = await this.buildContextMenu(item)
        // The connection may close while the menu items are being built.
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (!this.disconnected) {
            this.platform.popupContextMenu(menu, event)
        }
    }

    get shouldShowCWDTip (): boolean {
        return !window.localStorage.sshCWDTipDismissed
    }

    dismissCWDTip (): void {
        window.localStorage.sshCWDTipDismissed = 'true'
    }

    editPath (): void {
        this.editingPath = this.path
    }

    confirmPath (): void {
        if (this.editingPath === null) {
            return
        }
        this.navigate(this.editingPath)
        this.editingPath = null
    }

    close (): void {
        this.tabActive = false
        this.updateVisibility()
        this.closed.emit()
    }

    clearFilter (): void {
        this.showFilter = false
        this.filterText = ''
        this.updateFilteredList()
    }

    onFilterChange (): void {
        this.updateFilteredList()
    }

    private updateFilteredList (): void {
        if (!this.fileList) {
            this.filteredFileList = []
            return
        }

        if (!this.showFilter || this.filterText.trim() === '') {
            this.filteredFileList = this.fileList
            return
        }

        this.filteredFileList = this.fileList.filter(item =>
            item.name.toLowerCase().includes(this.filterText.toLowerCase()),
        )
    }
}
