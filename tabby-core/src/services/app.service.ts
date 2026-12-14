import { Injectable, Inject } from '@angular/core'
import { NgbModal } from '@ng-bootstrap/ng-bootstrap'
import { Observable, Subject, BehaviorSubject, AsyncSubject, takeUntil, debounceTime } from 'rxjs'

import { BaseTabComponent } from '../components/baseTab.component'
import { SplitTabComponent } from '../components/splitTab.component'
import { RenameTabModalComponent } from '../components/renameTabModal.component'
import { SelectorOption } from '../api/selector'
import { RecoveryToken } from '../api/tabRecovery'
import { BootstrapData, BOOTSTRAP_DATA } from '../api/mainProcess'
import { HostWindowService } from '../api/hostWindow'
import { HostAppService, createSessionHandoffPort } from '../api/hostApp'

import { ConfigService } from './config.service'
import { TabRecoveryService } from './tabRecovery.service'
import { TabsService, NewTabParameters } from './tabs.service'
import { SelectorService } from './selector.service'
import { TabHandoff } from './tabHandoff'
import { tabDropIndex } from '../components/tabDropIndex'

class CompletionObserver {
    get done$ (): Observable<void> { return this.done }
    get destroyed$ (): Observable<void> { return this.destroyed }
    private done = new AsyncSubject<void>()
    private destroyed = new AsyncSubject<void>()
    private interval: number

    constructor (private tab: BaseTabComponent) {
        this.interval = setInterval(() => this.tick(), 1000) as any
        this.tab.destroyed$.pipe(takeUntil(this.destroyed$)).subscribe(() => this.stop())
    }

    async tick () {
        if (!await this.tab.getCurrentProcess()) {
            this.done.next()
            this.stop()
        }
    }

    stop () {
        clearInterval(this.interval)
        this.destroyed.next()
        this.destroyed.complete()
        this.done.complete()
    }
}

@Injectable({ providedIn: 'root' })
export class AppService {
    tabs: BaseTabComponent[] = []

    get activeTab (): BaseTabComponent|null { return this._activeTab ?? null }
    get isClosingWindow (): boolean { return this.closingWindow }

    /** Tabs ordered by last use, most-recent first */
    get mruTabs (): BaseTabComponent[] { return this._mruTabs }

    private _activeTab: BaseTabComponent | null = null
    private closedTabsStack: { token: RecoveryToken, pane: boolean }[] = []
    private closingTabs = new Set<BaseTabComponent>()
    private closingWindow = false
    private removingFailedHandoff = false
    private readonly detachedOwners = new Map<string, { tab: BaseTabComponent, index: number, restore?: () => Promise<boolean> }>()
    private readonly handoff = new TabHandoff(this, this.hostApp, this.tabRecovery)
    readonly consumedTabDrops = new WeakSet<Event>()

    /** MRU list – most-recently-used tab is at index 0 */
    private _mruTabs: BaseTabComponent[] = []
    private mruTraversing = false

    private activeTabChange = new Subject<BaseTabComponent|null>()
    private tabsChanged = new Subject<void>()
    private tabOpened = new Subject<BaseTabComponent>()
    private tabRemoved = new Subject<BaseTabComponent>()
    private tabClosed = new Subject<BaseTabComponent>()
    private tabDragActive = new BehaviorSubject<BaseTabComponent|null>(null)
    private ready = new AsyncSubject<void>()
    private recoveryStateChangedHint = new Subject<void>()

    private completionObservers = new Map<BaseTabComponent, CompletionObserver>()

    get activeTabChange$ (): Observable<BaseTabComponent|null> { return this.activeTabChange }
    get tabOpened$ (): Observable<BaseTabComponent> { return this.tabOpened }
    get tabsChanged$ (): Observable<void> { return this.tabsChanged }
    get tabRemoved$ (): Observable<BaseTabComponent> { return this.tabRemoved }
    get tabClosed$ (): Observable<BaseTabComponent> { return this.tabClosed }
    get tabDragActive$ (): Observable<BaseTabComponent|null> { return this.tabDragActive }

    /** Fires once when the app is ready */
    get ready$ (): Observable<void> { return this.ready }

    /** @hidden */
    private constructor (
        private config: ConfigService,
        private hostApp: HostAppService,
        private hostWindow: HostWindowService,
        private tabRecovery: TabRecoveryService,
        private tabsService: TabsService,
        private selector: SelectorService,
        private ngbModal: NgbModal,
        @Inject(BOOTSTRAP_DATA) private bootstrapData: BootstrapData,
    ) {
        hostApp.detachedSessionWindowClosed$.subscribe(id => {
            const detached = this.detachedOwners.get(id)
            if (!detached) {
                return
            }
            this.detachedOwners.delete(id)
            if (this.config.store.appearance.returnDetachedTabsOnClose !== false && !this.closingWindow && detached.restore) {
                void detached.restore().then(restored => {
                    if (restored) {
                        this.addTabRaw(detached.tab, detached.index)
                    } else {
                        detached.tab.destroy()
                    }
                }).catch(error => {
                    console.warn('Could not restore tab after closing its window:', error)
                    detached.tab.destroy()
                })
            } else {
                detached.tab.destroy()
            }
        })
        hostApp.incomingDetachedTab$.subscribe(launch => void this.receiveDetachedTab(launch))
        this.tabsChanged$.subscribe(() => {
            this.recoveryStateChangedHint.next()
        })

        setInterval(() => {
            this.recoveryStateChangedHint.next()
        }, 30000)

        this.recoveryStateChangedHint.pipe(debounceTime(1000)).subscribe(() => {
            if (!this.closingWindow) {
                this.tabRecovery.saveTabs(this.tabs).catch(error => console.warn('Could not save tabs:', error))
            }
        })

        // Only the initial main window should open the previous session. A promoted
        // window already has its own tabs, which become the new recovery snapshot.
        const restoreSession = this.bootstrapData.isMainWindow
        const ready = config.ready$.toPromise()
        ready.then(async () => {
            const launch = this.bootstrapData.detachedTab
            if (launch) {
                try {
                    const params = await this.tabRecovery.recoverTab(launch.recoveryToken)
                    if (!params) {
                        throw new Error('Detached tab provider unavailable')
                    }
                    const port = await this.hostApp.acceptDetachedTab(launch.handoffId)
                    const sessions = launch.sessions
                    if (params.type === SplitTabComponent) {
                        params.inputs = sessions ? { ...params.inputs, sessionHandoffSessions: sessions.map(session => ({
                            ...session,
                            port: createSessionHandoffPort(port, session.id),
                        })), sessionHandoffCloseWindowOnFailure: true, sessionHandoffId: launch.handoffId } : {
                            ...params.inputs,
                            sessionHandoffPort: port,
                            savedState: launch.terminalState,
                            savedStateIsLive: true,
                            sessionHandoffCloseWindowOnFailure: true,
                            sessionHandoffId: launch.handoffId,
                            sessionHandoffSessionId: launch.handoffId,
                        }
                    } else {
                        params.inputs = {
                            ...params.inputs,
                            sessionHandoffPort: sessions ? createSessionHandoffPort(port, sessions[0].id) : port,
                            savedState: sessions?.[0].terminalState ?? launch.terminalState,
                            savedStateIsLive: true,
                            sessionHandoffCloseWindowOnFailure: true,
                            sessionHandoffId: launch.handoffId,
                            sessionHandoffSessionId: sessions?.[0].id ?? launch.handoffId,
                        }
                    }
                    this.openNewTab(params)
                } catch (error) {
                    console.warn('Could not attach detached tab:', error)
                    this.hostWindow.close()
                }
                return
            }
            if (restoreSession && config.store.recoverTabs) {
                const tabs = await this.tabRecovery.recoverTabs()
                for (const tab of tabs) {
                    this.openNewTabRaw(tab)
                }
            }
            this.tabRecovery.enabled = this.bootstrapData.isMainWindow
        })
        hostWindow.becameMainWindow$.subscribe(async () => {
            await ready
            this.tabRecovery.enabled = true
            this.recoveryStateChangedHint.next()
        })
        hostWindow.windowCloseCancelled$.subscribe(() => {
            this.tabRecovery.enabled = true
            this.recoveryStateChangedHint.next()
        })

        this.tabClosed$.subscribe(async () => {
            if (!this.closingWindow && !this.removingFailedHandoff && !this.tabs.length && this.config.store.appearance.lastTabClosesWindow) {
                try {
                    await this.tabRecovery.saveTabs(this.tabs)
                } catch (error) {
                    console.warn('Could not save the recovery state before closing the window:', error)
                }
                if (!this.tabs.length) {
                    this.hostWindow.close()
                }
            }
        })

        hostWindow.windowFocused$.subscribe(() => this._activeTab?.emitFocused())
    }

    private async receiveDetachedTab (launch: import('../api/hostApp').DetachedTabLaunch): Promise<void> {
        if (!launch.targetId || !launch.handoffId) {
            return
        }
        try {
            const params = await this.tabRecovery.recoverTab(launch.recoveryToken)
            if (!params) {
                this.hostApp.rejectDetachedTab(launch.handoffId)
                return
            }
            const port = await this.hostApp.acceptDetachedTab(launch.handoffId)
            const sessions = launch.sessions
            if (params.type === SplitTabComponent) {
                params.inputs = sessions ? { ...params.inputs, sessionHandoffSessions: sessions.map(session => ({
                    ...session,
                    port: createSessionHandoffPort(port, session.id),
                })), sessionHandoffCloseWindowOnFailure: false, sessionHandoffId: launch.handoffId } : {
                    ...params.inputs,
                    sessionHandoffPort: port,
                    savedState: launch.terminalState,
                    savedStateIsLive: true,
                    sessionHandoffCloseWindowOnFailure: false,
                    sessionHandoffId: launch.handoffId,
                    sessionHandoffSessionId: launch.handoffId,
                }
            } else {
                params.inputs = {
                    ...params.inputs,
                    sessionHandoffPort: sessions ? createSessionHandoffPort(port, sessions[0].id) : port,
                    savedState: sessions?.[0].terminalState ?? launch.terminalState,
                    savedStateIsLive: true,
                    sessionHandoffCloseWindowOnFailure: false,
                    sessionHandoffId: launch.handoffId,
                    sessionHandoffSessionId: sessions?.[0].id ?? launch.handoffId,
                }
            }
            const index = launch.point ? tabDropIndex(launch.point.x, launch.point.y) : null
            const tab = this.tabsService.create(params)
            if (tab instanceof SplitTabComponent) {
                this.addTabRaw(tab, index)
            } else {
                this.wrapAndAddTab(tab, index)
            }
        } catch (error) {
            this.hostApp.rejectDetachedTab(launch.handoffId)
            console.warn('Could not receive detached tab:', error)
        }
    }

    removeFailedHandoffTab (tab: BaseTabComponent): void {
        const owner = this.getParentTab(tab) ?? tab
        if (!this.tabs.includes(owner)) {
            tab.destroy()
            return
        }
        this.removingFailedHandoff = true
        try {
            owner.destroy()
        } finally {
            this.removingFailedHandoff = false
        }
    }

    addTabRaw (tab: BaseTabComponent, index: number|null = null): void {
        if (this.tabs.includes(tab)) {
            return
        }
        this.tabs.splice(this.clampTabIndexToBounds(tab, index ?? this.tabs.length), 0, tab)

        this.selectTab(tab)
        this.tabsChanged.next()
        this.tabOpened.next(tab)

        tab.recoveryStateChangedHint$.subscribe(() => this.recoveryStateChangedHint.next())

        tab.titleChange$.subscribe(title => {
            if (tab === this._activeTab) {
                this.hostWindow.setTitle(title)
            }
        })

        tab.destroyed$.subscribe(() => {
            if (!this.tabs.includes(tab)) {
                return
            }
            this.removeTab(tab)
            this.tabRemoved.next(tab)
            this.tabClosed.next(tab)
        })

        if (tab instanceof SplitTabComponent) {
            tab.tabAdded$.subscribe(() => this.emitTabsChanged())
            tab.tabRemoved$.subscribe(() => this.emitTabsChanged())
            tab.tabAdopted$.subscribe(t => {
                if (this.tabs.includes(t)) {
                    this.removeTab(t)
                    this.tabRemoved.next(t)
                }
            })
        }
    }

    canTearOffTab (tab: BaseTabComponent): boolean {
        return !this.closingWindow && !this.closingTabs.has(tab) && this.tabs.includes(tab) && this.handoff.canTearOffTab(tab)
    }

    async tearOffTab (tab: BaseTabComponent, position?: { x: number, y: number }, target?: { targetId: number, point: { x: number, y: number } }): Promise<boolean> {
        if (!this.canTearOffTab(tab)) {
            return false
        }
        this.closingTabs.add(tab)
        try {
            const opened = await this.handoff.tearOffTab(tab, position, target)
            return opened
        } finally {
            this.closingTabs.delete(tab)
        }
    }

    /** Remove the view without closing the live session backing the new window. */
    releaseTab (tab: BaseTabComponent, handoffId: string, restore?: () => Promise<boolean>): void {
        this.detachedOwners.set(handoffId, { tab, index: this.tabs.indexOf(tab), restore })
        tab.destroyed$.subscribe(() => {
            this.detachedOwners.delete(handoffId)
            this.hostApp.releaseDetachedTab(handoffId)
        })
        this.removeTab(tab)
        this.tabRemoved.next(tab)
    }

    removeTab (tab: BaseTabComponent): void {
        const index = this.tabs.indexOf(tab)
        if (index === -1) {
            return
        }
        this.tabs = this.tabs.filter(t => t !== tab)
        this._mruTabs = this._mruTabs.filter(t => t !== tab)
        if (tab === this._activeTab) {
            this.selectTab(this.tabs.length ? this.tabs[Math.min(index, this.tabs.length - 1)] : null)
        }
        this.tabsChanged.next()
    }

    /**
     * Adds a new tab **without** wrapping it in a SplitTabComponent
     * @param inputs  Properties to be assigned on the new tab component instance
     */
    openNewTabRaw <T extends BaseTabComponent> (params: NewTabParameters<T>): T {
        const tab = this.tabsService.create(params)
        this.addTabRaw(tab)
        return tab
    }

    /**
     * Adds a new tab while wrapping it in a SplitTabComponent
     * @param inputs  Properties to be assigned on the new tab component instance
     */
    openNewTab <T extends BaseTabComponent> (params: NewTabParameters<T>): T {
        if (params.type as any === SplitTabComponent) {
            return this.openNewTabRaw(params)
        }
        const tab = this.tabsService.create(params)
        this.wrapAndAddTab(tab)
        return tab
    }

    /**
     * Adds an existing tab while wrapping it in a SplitTabComponent
     */
    wrapAndAddTab (tab: BaseTabComponent, index: number|null = null): SplitTabComponent {
        const splitTab = this.tabsService.create({ type: SplitTabComponent })
        splitTab.addTab(tab, null, 'r')
        this.addTabRaw(splitTab, index)
        return splitTab
    }

    async reopenLastTab (): Promise<BaseTabComponent|null> {
        const entry = this.closedTabsStack.pop()
        if (!entry) {
            return null
        }
        const recovered = await this.tabRecovery.recoverTab(entry.token)
        if (!recovered) {
            return null
        }
        const tab = this.tabsService.create(recovered)
        const index = this.activeTab ? this.tabs.indexOf(this.activeTab) + 1 : null
        if (entry.pane) {
            return this.wrapAndAddTab(tab, index)
        }
        this.addTabRaw(tab, index)
        return tab
    }

    selectTab (tab: BaseTabComponent|null): void {
        // Notifications can refer to a pane, or to a tab that has since closed.
        if (tab && !this.tabs.includes(tab)) {
            const parent = this.getParentTab(tab)
            if (parent) {
                this.selectTab(parent)
                parent.focus(tab)
            }
            return
        }
        this.recordSelection(tab)
        this.activateTab(tab)
    }

    private recordSelection (tab: BaseTabComponent|null): void {
        this.mruTraversing = false
        if (tab) {
            this._mruTabs = [tab, ...this._mruTabs.filter(t => t !== tab)]
        }
    }

    private activateTab (tab: BaseTabComponent|null): void {
        if (this._activeTab === tab) {
            tab?.emitFocused()
            return
        }
        if (this._activeTab) {
            this._activeTab.clearActivity()
            this._activeTab.emitBlurred()
            this._activeTab.emitVisibility(false)
        }
        this._activeTab = tab
        this.activeTabChange.next(tab)
        setImmediate(() => {
            if (tab && this._activeTab === tab) {
                tab.emitFocused()
                tab.emitVisibility(true)
            }
        })
        this.hostWindow.setTitle(tab ? tab.customTitle || tab.title : undefined)
    }

    getParentTab (tab: BaseTabComponent): SplitTabComponent|null {
        for (const topLevelTab of this.tabs) {
            if (topLevelTab instanceof SplitTabComponent) {
                if (topLevelTab.getAllTabs().includes(tab)) {
                    return topLevelTab
                }
            }
        }
        return null
    }

    /** Switches between the current tab and the previously active one */
    toggleLastTab (): void {
        const previous = this._mruTabs.find(tab => tab !== this.activeTab)
        if (previous) {
            this.selectTab(previous)
        }
    }

    /**
     * Switch to the next tab in Most-Recently-Used order.
     * Call [[commitMRUTraversal]] when the user releases the modifier key.
     */
    nextMRUTab (): void {
        this.stepMRUTab(1)
    }

    /**
     * Switch to the previous tab in Most-Recently-Used order.
     * Call [[commitMRUTraversal]] when the user releases the modifier key.
     */
    previousMRUTab (): void {
        this.stepMRUTab(-1)
    }

    private stepMRUTab (delta: number): void {
        const count = this._mruTabs.length
        if (count <= 1) {
            return
        }
        this.mruTraversing = true
        const index = this._activeTab ? this._mruTabs.indexOf(this._activeTab) : 0
        this.activateTab(this._mruTabs[(index + delta + count) % count])
    }

    /**
     * Finish an MRU traversal session: move the currently-previewed tab to the
     * front of the MRU list so the next traversal starts from it.
     * Should be called when the user releases the modifier key.
     */
    commitMRUTraversal (): void {
        if (this.mruTraversing) {
            this.recordSelection(this._activeTab)
        }
    }

    nextTab (): void {
        if (!this._activeTab) {
            return
        }
        if (this.tabs.length > 1) {
            const tabIndex = this.tabs.indexOf(this._activeTab)
            if (tabIndex < this.tabs.length - 1) {
                this.selectTab(this.tabs[tabIndex + 1])
            } else if (this.config.store.appearance.cycleTabs) {
                this.selectTab(this.tabs[0])
            }
        }
    }

    previousTab (): void {
        if (!this._activeTab) {
            return
        }
        if (this.tabs.length > 1) {
            const tabIndex = this.tabs.indexOf(this._activeTab)
            if (tabIndex > 0) {
                this.selectTab(this.tabs[tabIndex - 1])
            } else if (this.config.store.appearance.cycleTabs) {
                this.selectTab(this.tabs[this.tabs.length - 1])
            }
        }
    }

    moveSelectedTabLeft (): void {
        if (!this._activeTab) {
            return
        }
        if (this.tabs.length > 1) {
            const tabIndex = this.tabs.indexOf(this._activeTab)
            const bounds = this.getTabReorderBounds(this._activeTab)
            if (tabIndex > bounds.min) {
                this.swapTabs(this._activeTab, this.tabs[tabIndex - 1])
            } else if (this.config.store.appearance.cycleTabs && bounds.max > bounds.min) {
                this.moveTabToIndex(this._activeTab, bounds.max)
            }
        }
    }

    moveSelectedTabRight (): void {
        if (!this._activeTab) {
            return
        }
        if (this.tabs.length > 1) {
            const tabIndex = this.tabs.indexOf(this._activeTab)
            const bounds = this.getTabReorderBounds(this._activeTab)
            if (tabIndex < bounds.max) {
                this.swapTabs(this._activeTab, this.tabs[tabIndex + 1])
            } else if (this.config.store.appearance.cycleTabs && bounds.max > bounds.min) {
                this.moveTabToIndex(this._activeTab, bounds.min)
            }
        }
    }

    swapTabs (a: BaseTabComponent, b: BaseTabComponent): void {
        const i1 = this.tabs.indexOf(a)
        const i2 = this.tabs.indexOf(b)
        if (i1 === -1 || i2 === -1 || a.pinned !== b.pinned) {
            return
        }
        this.tabs[i1] = b
        this.tabs[i2] = a
        this.tabsChanged.next()
    }

    getPinnedTabCount (): number {
        return this.tabs.filter(x => x.pinned).length
    }

    pinTab (tab: BaseTabComponent): void {
        if (tab.pinned) {
            return
        }
        tab.pinned = true
        this.moveTabToIndex(tab, this.getPinnedTabCount() - 1)
    }

    unpinTab (tab: BaseTabComponent): void {
        if (!tab.pinned) {
            return
        }
        tab.pinned = false
        this.moveTabToIndex(tab, this.getPinnedTabCount())
    }

    toggleTabPinned (tab: BaseTabComponent): void {
        if (tab.pinned) {
            this.unpinTab(tab)
        } else {
            this.pinTab(tab)
        }
    }

    getTabReorderBounds (tab: BaseTabComponent): { min: number, max: number } {
        // Compute positions among the other tabs, for both insertion and reordering.
        const present = this.tabs.includes(tab)
        const pinned = this.getPinnedTabCount() - (present && tab.pinned ? 1 : 0)
        return tab.pinned
            ? { min: 0, max: pinned }
            : { min: pinned, max: this.tabs.length - (present ? 1 : 0) }
    }

    clampTabIndexToBounds (tab: BaseTabComponent, index: number): number {
        const bounds = this.getTabReorderBounds(tab)
        return Math.max(bounds.min, Math.min(bounds.max, index))
    }

    moveTabToIndex (tab: BaseTabComponent, index: number): void {
        const currentIndex = this.tabs.indexOf(tab)
        if (currentIndex === -1) {
            return
        }
        const targetIndex = this.clampTabIndexToBounds(tab, index)
        if (currentIndex === targetIndex) {
            this.tabsChanged.next()
            return
        }
        this.tabs.splice(currentIndex, 1)
        this.tabs.splice(targetIndex, 0, tab)
        this.tabsChanged.next()
    }

    renameTab (tab: BaseTabComponent): void {
        const modal = this.ngbModal.open(RenameTabModalComponent)
        modal.componentInstance.value = tab.customTitle || tab.title
        modal.result.then(result => {
            tab.setCustomTitle(result)
            if (tab === this._activeTab) {
                this.hostWindow.setTitle(tab.customTitle || tab.title)
            }
            this.emitTabsChanged()
        }).catch(() => null)
    }

    /** @hidden */
    emitTabsChanged (): void {
        this.tabsChanged.next()
    }

    async closeTab (tab: BaseTabComponent, checkCanClose = true, ignorePinned = false): Promise<void> {
        await this.closeOrRestartTab(tab, { checkCanClose, ignorePinned })
    }

    /** Recheck ownership after async prompts and snapshots, including any panes added meanwhile. */
    private watchCloseTarget (tab: BaseTabComponent): () => boolean {
        if (tab instanceof SplitTabComponent) {
            const panes = new Set(tab.getAllTabs())
            return () => this.tabs.includes(tab) && tab.getAllTabs().every(pane => panes.has(pane))
        }
        return () => this.tabs.includes(tab)
    }

    private async closeOrRestartTab (
        tab: BaseTabComponent,
        { checkCanClose, ignorePinned, restart = false }: { checkCanClose: boolean, ignorePinned: boolean, restart?: boolean },
    ): Promise<BaseTabComponent|null> {
        const parent = this.getParentTab(tab)
        const owner = parent ?? tab
        if (this.closingWindow || this.closingTabs.has(owner) || !this.tabs.includes(owner) || (tab.effectivelyPinned && !ignorePinned)) {
            return null
        }
        // Closing the last pane closes the whole tab. Keep the wrapper's title and layout for undo.
        const target = parent?.getAllTabs().length === 1 ? parent : tab
        const ownerUnchanged = this.watchCloseTarget(owner)
        const stillOpen = () => ownerUnchanged() && (!parent || parent.getAllTabs().includes(tab)) &&
            (ignorePinned || !tab.effectivelyPinned)

        this.closingTabs.add(owner)
        try {
            if ((checkCanClose && !await target.canClose()) || !stillOpen()) {
                return null
            }
            const token = await this.tabRecovery.getFullRecoveryToken(target, { includeState: true })
            if (restart) {
                const recovered = token && await this.tabRecovery.recoverTab(token)
                if (!recovered || !stillOpen()) {
                    return null
                }
                const reopened = this.tabsService.create(recovered)
                this.addTabRaw(reopened, this.tabs.indexOf(owner) + 1)
                target.destroy()
                return reopened
            }
            if (!stillOpen()) {
                return null
            }
            if (token) {
                this.closedTabsStack.push({ token, pane: target !== owner })
                this.closedTabsStack = this.closedTabsStack.slice(-5)
            }
            target.destroy()
            return null
        } finally {
            this.closingTabs.delete(owner)
        }
    }

    async duplicateTab (tab: BaseTabComponent): Promise<BaseTabComponent|null> {
        const dup = await this.tabsService.duplicate(tab)
        if (dup) {
            this.addTabRaw(dup, this.tabs.indexOf(tab) + 1)
        }
        return dup
    }

    async restartTab (tab: BaseTabComponent): Promise<BaseTabComponent|null> {
        if (!this.tabs.includes(tab)) {
            return null
        }
        return this.closeOrRestartTab(tab, { checkCanClose: true, ignorePinned: true, restart: true })
    }

    /** Attempts to close all tabs, returning false if any tab blocked closure. */
    async closeAllTabs (): Promise<boolean> {
        return this.closeAll(false)
    }

    async closeWindow (): Promise<void> {
        await this.closeAll(true)
    }

    private async closeAll (closeWindow: boolean): Promise<boolean> {
        if (this.closingWindow || this.closingTabs.size) {
            return false
        }
        this.closingWindow = true
        try {
            const targets = new Map(this.tabs.map(tab => [tab, this.watchCloseTarget(tab)]))
            for (const tab of targets.keys()) {
                if (!await tab.canClose()) {
                    return false
                }
            }
            if (closeWindow) {
                await this.tabRecovery.saveTabs(this.tabs)
            }
            // Never destroy a new tab that was not part of the confirmation pass.
            if (this.tabs.some(tab => !targets.get(tab)?.())) {
                return false
            }
            if (closeWindow && this.config.store.appearance.returnDetachedTabsOnClose !== false) {
                const panes = this.tabs.flatMap(tab => tab instanceof SplitTabComponent ? tab.getAllTabs() : [tab])
                await Promise.all(panes.map(pane => (pane as BaseTabComponent & { returnSessionToOwner?: () => Promise<void> }).returnSessionToOwner?.()))
            }
            if (this.tabs.some(tab => !targets.has(tab) || !targets.get(tab)?.())) {
                for (const tab of [...this.tabs]) {
                    if (targets.get(tab)?.()) {
                        tab.destroy()
                    }
                }
                return false
            }
            for (const tab of [...this.tabs]) {
                tab.destroy()
            }
            if (closeWindow) {
                this.hostWindow.close()
                this.tabRecovery.enabled = false
            }
            return true
        } finally {
            this.closingWindow = false
        }
    }

    /** @hidden */
    emitReady (): void {
        this.ready.next()
        this.ready.complete()
        this.hostApp.emitReady()
    }

    /** @hidden */
    emitTabDragStarted (tab: BaseTabComponent): void {
        this.tabDragActive.next(tab)
    }

    /** @hidden */
    emitTabDragEnded (): void {
        this.tabDragActive.next(null)
    }

    /**
     * Returns an observable that fires once
     * the tab's internal "process" (see [[BaseTabProcess]]) completes
     */
    observeTabCompletion (tab: BaseTabComponent): Observable<void> {
        if (!this.completionObservers.has(tab)) {
            const observer = new CompletionObserver(tab)
            observer.destroyed$.subscribe(() => {
                this.stopObservingTabCompletion(tab)
            })
            this.completionObservers.set(tab, observer)
        }
        return this.completionObservers.get(tab)!.done$
    }

    stopObservingTabCompletion (tab: BaseTabComponent): void {
        this.completionObservers.delete(tab)
    }

    // Deprecated
    showSelector <T> (name: string, options: SelectorOption<T>[]): Promise<T> {
        return this.selector.show(name, options)
    }

    explodeTab (tab: SplitTabComponent): SplitTabComponent[] {
        const result: SplitTabComponent[] = []
        for (const child of tab.getAllTabs().slice(1)) {
            tab.removeTab(child)
            result.push(this.wrapAndAddTab(child))
        }
        return result
    }

    combineTabsInto (into: SplitTabComponent): void {
        this.explodeTab(into)

        let allChildren: BaseTabComponent[] = []
        for (const tab of this.tabs) {
            if (into === tab) {
                continue
            }
            let children = [tab]
            if (tab instanceof SplitTabComponent) {
                children = tab.getAllTabs()
            }
            allChildren = allChildren.concat(children)
        }

        let x = 1
        let previous: BaseTabComponent|null = null
        const stride = Math.ceil(Math.sqrt(allChildren.length + 1))
        for (const child of allChildren) {
            into.add(child, x ? previous : null, x ? 'r' : 'b')
            previous = child
            x = (x + 1) % stride
        }

        into.equalize()
    }
}
