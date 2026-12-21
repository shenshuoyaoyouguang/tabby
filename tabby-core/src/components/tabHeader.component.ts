/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { Component, EmbeddedViewRef, Input, HostBinding, HostListener, NgZone } from '@angular/core'
import { auditTime } from 'rxjs'
import { CdkDragEnd, CdkDragStart, DragDropRegistry, DragRef, DropListRef } from '@angular/cdk/drag-drop'

import { BaseTabComponent, TabProgress } from './baseTab.component'
// must load before app.service: splitTab <-> app.service is a cycle that only resolves in this order
import { SplitTabComponent } from './splitTab.component'
import { AppService } from '../services/app.service'
import { HostAppService, Platform } from '../api/hostApp'
import { ConfigService } from '../services/config.service'
import { CommandService } from '../services/commands.service'
import { MenuItemOptions } from '../api/menu'
import { PlatformService } from '../api/platform'
import { CommandContext, CommandLocation } from '../api/commands'

import { BaseComponent } from './base.component'

/** @hidden */
@Component({
    selector: 'tab-header',
    templateUrl: './tabHeader.component.pug',
    styleUrls: ['./tabHeader.component.scss'],
})
export class TabHeaderComponent extends BaseComponent {
    @Input() index: number
    @Input() @HostBinding('class.active') active: boolean
    @Input() tab: BaseTabComponent
    @Input() progress: TabProgress
    Platform = Platform
    private drag?: 'move'|'candidate'|'detach'|'cancel'
    private dragListeners?: AbortController
    private previewBody?: HTMLElement

    constructor (
        public app: AppService,
        public config: ConfigService,
        public hostApp: HostAppService,
        private platform: PlatformService,
        private commands: CommandService,
        private zone: NgZone,
        private dragRegistry: DragDropRegistry<DragRef, DropListRef>,
    ) {
        super()
    }

    ngOnInit () {
        this.subscribeUntilDestroyed(this.tab.progress$.pipe(
            auditTime(300),
        ), progress => {
            this.zone.run(() => {
                this.progress = progress
            })
        })
    }

    async buildContextMenu (): Promise<MenuItemOptions[]> {
        const contexts: CommandContext[] = [{ tab: this.tab }]

        // Top-level tab menu
        if (this.tab instanceof SplitTabComponent) {
            const tab = this.tab.getFocusedTab()
            if (tab) {
                contexts.push({ tab })
            }
        }

        return this.commands.buildContextMenu(contexts, CommandLocation.TabHeaderMenu)
    }

    onTabDragStart ({ event, source }: CdkDragStart) {
        this.drag = 'move'
        this.dragListeners = new AbortController()
        const options = { signal: this.dragListeners.signal }
        this.app.emitTabDragStarted(this.tab)
        if ('clientX' in event && this.hostApp.platform !== Platform.Web && this.app.canTearOffTab(this.tab)) {
            this.drag = 'candidate'
            // The placeholder can move into a split zone. Keep the original bar throughout the drag.
            const bar = source.getPlaceholderElement().closest('.tab-bar')
            const preview = source.getRootElement().ownerDocument.querySelector<HTMLElement>('tab-header.cdk-drag-preview')
            const move = (e: MouseEvent) => {
                const outside = !!bar && this.beyondBar(bar.getBoundingClientRect(), e.clientX, e.clientY) && !this.overSplit(e.clientX, e.clientY)
                if (outside && this.drag === 'candidate') {
                    this.drag = 'detach'
                    const root: HTMLElement = (this.tab.hostView as EmbeddedViewRef<any>).rootNodes[0]
                    this.previewBody = root.closest('tab-body') ?? undefined
                    this.previewBody?.classList.add('tab-drag-preview')
                    const { x, y, width, height } = (root.querySelector('.xterm-screen') ?? root).getBoundingClientRect()
                    this.hostApp.startTabDrag({ x, y, width, height }, this.tab.displayTitle, this.app.tabs.length === 1)
                }
                if (this.drag === 'detach') {
                    this.previewBody?.classList.toggle('tab-drag-preview', outside)
                    if (preview) {
                        preview.style.visibility = outside ? 'hidden' : ''
                    }
                    this.hostApp.moveTabDrag(outside)
                }
            }
            move(event)
            window.addEventListener('mousemove', move, options)
        }

        const cancel = () => {
            this.finishPreview()
            this.drag = 'cancel'
            // CDK 15 listens for mouseup/touchend only. Finish its preview even if focus was lost.
            this.dragRegistry.pointerUp.next(new MouseEvent('mouseup'))
        }
        window.addEventListener('blur', cancel, options)
        window.addEventListener('pointercancel', cancel, options)
        window.addEventListener('keydown', e => {
            if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                cancel()
            }
        }, { ...options, capture: true })
    }

    private overSplit (x: number, y: number): boolean {
        return !!document.elementFromPoint(x, y)?.closest('split-tab-drop-zone.active .cdk-drop-list')
    }

    private beyondBar (bar: DOMRect, x: number, y: number): boolean {
        return x <= bar.left - 20 || x >= bar.right + 20 || y <= bar.top - 20 || y >= bar.bottom + 20
    }

    private finishPreview (dropping = false) {
        this.dragListeners?.abort()
        if (this.drag === 'detach') {
            this.previewBody?.classList.remove('tab-drag-preview')
            this.previewBody = undefined
            if (!dropping) {
                this.hostApp.endTabDrag()
            }
        }
    }

    async onTabDragEnd ({ event, source, dropPoint }: CdkDragEnd) {
        const drag = this.drag
        if (!drag) {
            this.app.consumedTabDrops.add(event)
            return
        }
        // CDK emits ended before the list's dropped event, both carrying the same native event.
        const bar = source.getRootElement().closest('.tab-bar')?.getBoundingClientRect()
        const { x, y } = dropPoint
        const inBar = bar && x >= bar.left && x < bar.right && y >= bar.top && y < bar.bottom
        const mouse = event.type === 'mouseup' && 'button' in event && event.button === 0
        // The final mouseup may cross the threshold without a preceding mousemove.
        const detachable = drag === 'candidate' || drag === 'detach'
        const split = detachable && !inBar && this.overSplit(x, y)
        const validRelease = mouse || drag === 'move' && event.type === 'touchend'
        if (drag === 'cancel' || !bar || !validRelease || detachable && !inBar && !split) {
            this.app.consumedTabDrops.add(event)
        }
        const dropping = detachable && !!bar && !split && mouse && this.beyondBar(bar, x, y) &&
            Number.isFinite(event.screenX) && Number.isFinite(event.screenY) && this.app.canTearOffTab(this.tab)
        this.finishPreview(dropping)
        this.drag = undefined
        setTimeout(() => {
            this.app.emitTabDragEnded()
            if (!this.app.consumedTabDrops.has(event)) {
                this.app.emitTabsChanged()
            }
        })
        if (dropping) {
            const point = { x: event.screenX, y: event.screenY }
            const result = await this.hostApp.dropTabDrag(point, this.app.tabs.length === 1).catch(() => {
                this.hostApp.endTabDrag()
                return null
            })
            if (result?.targetId !== undefined) {
                if (result.point) {
                    await this.app.tearOffTab(this.tab, undefined, { targetId: result.targetId, point: result.point })
                }
                return
            }
            if (result?.position) {
                await this.app.tearOffTab(this.tab, result.position)
            }
        }
    }

    ngOnDestroy () {
        if (this.drag) {
            this.finishPreview()
            this.drag = undefined
            this.app.emitTabDragEnded()
        }
        super.ngOnDestroy()
    }

    @HostBinding('class.flex-width') get isFlexWidthEnabled (): boolean {
        return this.config.store.appearance.flexTabs
    }

    @HostBinding('style.background-color') get tintedActiveTabBackground (): string|null {
        if (!this.active || !this.tab.color) {
            return null
        }
        return `color-mix(in srgb, ${this.tab.color} 20%, var(--body-bg))`
    }

    @HostListener('dblclick', ['$event']) onDoubleClick ($event: MouseEvent): void {
        this.app.renameTab(this.tab)
        $event.stopPropagation()
    }

    @HostListener('mousedown', ['$event']) async onMouseDown ($event: MouseEvent) {
        if ($event.which === 2) {
            $event.preventDefault()
        }
    }

    @HostListener('mouseup', ['$event']) async onMouseUp ($event: MouseEvent) {
        if ($event.which === 2) {
            await this.app.closeTab(this.tab)
        }
    }

    @HostListener('contextmenu', ['$event']) async onContextMenu ($event: MouseEvent) {
        $event.preventDefault()
        this.platform.popupContextMenu(await this.buildContextMenu(), $event)
    }
}
