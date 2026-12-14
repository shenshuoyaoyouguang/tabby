import { Observable, Subject } from 'rxjs'

export abstract class HostWindowService {

    /**
     * Fired once the window is visible
     */
    get windowShown$ (): Observable<void> { return this.windowShown }

    /**
     * Fired when the window close button is pressed
     */
    get windowCloseRequest$ (): Observable<void> { return this.windowCloseRequest }
    get windowCloseCancelled$ (): Observable<void> { return this.windowCloseCancelled }
    get windowMoved$ (): Observable<void> { return this.windowMoved }
    get windowFocused$ (): Observable<void> { return this.windowFocused }

    /** Fired when this window takes over session persistence from a closed main window. */
    get becameMainWindow$ (): Observable<void> { return this.becameMainWindow }

    protected becameMainWindow = new Subject<void>()
    protected windowShown = new Subject<void>()
    protected windowCloseRequest = new Subject<void>()
    protected windowCloseCancelled = new Subject<void>()
    protected windowMoved = new Subject<void>()
    protected windowFocused = new Subject<void>()

    abstract readonly isFullscreen: boolean
    abstract reload (): void
    abstract setTitle (title?: string): void
    abstract toggleFullscreen (): void
    abstract minimize (): void
    abstract isMaximized (): boolean
    abstract toggleMaximize (): void
    abstract close (): void

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    openDevTools (): void { }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    bringToFront (): void { }

    // eslint-disable-next-line @typescript-eslint/no-empty-function
    flashFrame (): void { }
}
