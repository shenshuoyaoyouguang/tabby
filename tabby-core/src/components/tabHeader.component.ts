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
    private pressedAt?: number
    private drag?: 'move'|'detach'|'cancel'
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
        const held = this.pressedAt !== undefined && event.timeStamp - this.pressedAt >= 200
        this.pressedAt = undefined
        this.dragListeners = new AbortController()
        const options = { signal: this.dragListeners.signal }
        if ('clientX' in event && held && this.app.canTearOffTab(this.tab)) {
            this.drag = 'detach'
            // CDK has moved the real header to document.body and left its clone in the bar.
            const bar = source.getPlaceholderElement().closest('.tab-bar')
            const preview = source.getRootElement().ownerDocument.querySelector<HTMLElement>('tab-header.cdk-drag-preview')
            const root: HTMLElement = (this.tab.hostView as EmbeddedViewRef<any>).rootNodes[0]
            this.previewBody = root.closest('tab-body') ?? undefined
            // Show the actual dragged terminal without changing selection, focus or MRU.
            this.previewBody?.classList.add('tab-drag-preview')
            const screen = root.querySelector('.xterm-screen') ?? root
            const { x, y, width, height } = screen.getBoundingClientRect()
            this.hostApp.startTabDrag({ x, y, width, height }, this.tab.customTitle || this.tab.title, this.app.tabs.length === 1)
            const move = (e: MouseEvent) => {
                const bounds = bar?.getBoundingClientRect()
                const outside = !!bounds && this.beyondBar(bounds, e.clientX, e.clientY)
                if (preview) {
                    preview.style.visibility = outside ? 'hidden' : ''
                }
                this.hostApp.moveTabDrag(outside)
            }
            move(event)
            window.addEventListener('mousemove', move, options)
        } else {
            this.drag = 'move'
            this.app.emitTabDragStarted(this.tab)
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
        // CDK emits ended before the list's dropped event, both carrying the same native event.
        const bar = source.getRootElement().closest('.tab-bar')?.getBoundingClientRect()
        const { x, y } = dropPoint
        const inBar = bar && x >= bar.left && x < bar.right && y >= bar.top && y < bar.bottom
        const mouse = event.type === 'mouseup' && 'button' in event && event.button === 0
        const validRelease = mouse || drag === 'move' && event.type === 'touchend'
        if (drag === 'cancel' || !bar || !validRelease || drag === 'detach' && !inBar) {
            this.app.consumedTabDrops.add(event)
        }
        const dropping = drag === 'detach' && bar && mouse && this.beyondBar(bar, x, y) &&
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
        this.finishPreview()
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
        if ($event.button === 0) {
            this.pressedAt = $event.timeStamp
        }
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
