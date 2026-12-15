import { BaseTabComponent } from '../components/baseTab.component'
import { SplitTabComponent } from '../components/splitTab.component'
import { TabRecoveryService } from './tabRecovery.service'
import { HostAppService, createSessionHandoffPort } from '../api/hostApp'

interface HandoffTab extends BaseTabComponent {
    sessionHandoffId?: string
    sessionHandoffSessionId?: string
    prepareSessionReturn?: () => Promise<boolean>
    cancelSessionReturn?: () => void
    returnSessionToOwner?: (merging: boolean) => Promise<void>
    prepareSessionHandoff?: () => Promise<HandoffSession>
    restoreSessionHandoff: (state: string, resume?: () => { state: string, output: Buffer[] }) => Promise<void>
}

interface HandoffSession {
    terminalState: string
    isAlive: () => boolean
    attach: (port: MessagePort) => Promise<void>
    commit: () => void
    cancel: () => void
    resume: () => { state: string, output: Buffer[] }
}

function annotateSessionIndices (token: any, next: { value: number }): any {
    if (token?.type === 'app:split-tab' && Array.isArray(token.children)) {
        return { ...token, children: token.children.map(child => annotateSessionIndices(child, next)) }
    }
    return token && typeof token === 'object' ? { ...token, sessionHandoffIndex: next.value++ } : token
}

/** Coordinates ownership transfer after the destination has acknowledged attachment. */
export class TabHandoff {
    constructor (
        private app: { tabs: BaseTabComponent[], releaseTab: (tab: BaseTabComponent, id: string, restore?: () => Promise<boolean>) => void },
        private hostApp: HostAppService,
        private recovery: TabRecoveryService,
    ) { }

    canTearOffTab (tab: BaseTabComponent): boolean {
        if (tab.getHandoffToken) {
            return true
        }
        const sessions = tab instanceof SplitTabComponent ? tab.getAllTabs() : [tab]
        return sessions.length > 0 && sessions.every(session =>
            typeof (session as HandoffTab).prepareSessionHandoff === 'function' &&
            typeof (session as HandoffTab).restoreSessionHandoff === 'function')
    }

    async tearOffTab (tab: BaseTabComponent, position?: { x: number, y: number }, target?: { targetId: number, point: { x: number, y: number } }): Promise<boolean> {
        if (!this.canTearOffTab(tab) || !this.app.tabs.includes(tab)) {
            return false
        }
        const sessionTabs = (tab instanceof SplitTabComponent ? tab.getAllTabs() : [tab]) as HandoffTab[]
        const panes: BaseTabComponent[] = sessionTabs
        const focused = tab instanceof SplitTabComponent ? tab.getFocusedTab() : null
        const maximized = tab instanceof SplitTabComponent ? tab.getMaximizedTab() : null
        const focusedPane = focused ? panes.indexOf(focused) : -1
        const maximizedPane = maximized ? panes.indexOf(maximized) : -1
        const ownerStillPresent = () => this.app.tabs.includes(tab) &&
            (!(tab instanceof SplitTabComponent) || tab.getAllTabs().length === sessionTabs.length && tab.getAllTabs().every((session, i) => session === sessionTabs[i]))
        const id = `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`
        const handoffs: HandoffSession[] = []
        try {
            if (tab.getHandoffToken) {
                const recoveryToken = await this.recovery.getHandoffToken(tab)
                if (!recoveryToken || !ownerStillPresent()) {
                    return false
                }
                const opened = await this.hostApp.openDetachedTab({
                    handoffId: id, recoveryToken, viewOnly: true, terminalState: '', position, ...target,
                }, port => new Promise<void>((resolve, reject) => {
                    port.onmessage = event => {
                        port.close()
                        if (event.data === 'attached') {
                            resolve()
                        } else {
                            reject(new Error('View handoff rejected'))
                        }
                    }
                }))
                if (opened) {
                    this.hostApp.releaseDetachedTab(id)
                    tab.destroy()
                }
                return opened
            }
            // Returning an intact group directly avoids creating an A -> B -> A proxy chain.
            const previous = sessionTabs[0].sessionHandoffId
            if (target && previous && sessionTabs.every(pane => pane.sessionHandoffId === previous && pane.sessionHandoffSessionId &&
                pane.prepareSessionReturn && pane.cancelSessionReturn && pane.returnSessionToOwner)) {
                const sessionIds = sessionTabs.map(pane => pane.sessionHandoffSessionId!)
                const returning = await this.hostApp.beginTabReturn(previous, sessionIds, target, {
                    tabTitle: tab.title, tabCustomTitle: tab.customTitle, tabPinned: tab.pinned,
                    tabColor: tab.color, tabIcon: tab.icon,
                    split: tab instanceof SplitTabComponent ? {
                        layout: tab.getHandoffLayout(), focused: focusedPane, maximized: maximizedPane,
                        order: sessionIds.map(sessionId => tab.sessionHandoffSessions?.findIndex(session => session.id === sessionId) ?? -1),
                    } : undefined,
                })
                if (returning) {
                    const ready = await Promise.all(sessionTabs.map(pane => pane.prepareSessionReturn!().catch(() => false)))
                    if (!ownerStillPresent() || !ready.every(Boolean)) {
                        sessionTabs.forEach(pane => pane.cancelSessionReturn!())
                        this.hostApp.cancelTabReturn(previous)
                        return false
                    }
                    await Promise.all(sessionTabs.map(pane => pane.returnSessionToOwner!(true)))
                    if (ownerStillPresent()) {
                        tab.destroy()
                    }
                    return true
                }
            }
            for (const session of sessionTabs) {
                handoffs.push(await session.prepareSessionHandoff!())
            }
            if (!ownerStillPresent()) {
                handoffs.forEach(handoff => handoff.cancel())
                return false
            }
            const token = await this.recovery.getFullRecoveryToken(tab)
            if (!token || !ownerStillPresent()) {
                handoffs.forEach(handoff => handoff.cancel())
                return false
            }
            const recoveryToken = annotateSessionIndices(token, { value: 0 })
            if (tab instanceof SplitTabComponent) {
                recoveryToken.focusedPane = focusedPane
                recoveryToken.maximizedPane = maximizedPane
            }
            const sessions = handoffs.map((handoff, index) => ({ id: `${id}-${index}`, terminalState: handoff.terminalState }))
            const opened = await this.hostApp.openDetachedTab({
                handoffId: id,
                recoveryToken,
                terminalState: handoffs[0].terminalState,
                sessions,
                position,
                targetId: target?.targetId,
                point: target?.point,
            }, port => Promise.all(
                handoffs.map((handoff, index) => handoff.attach(createSessionHandoffPort(port, sessions[index].id))),
            ).then(() => undefined))
            if (!opened || !ownerStillPresent()) {
                handoffs.forEach(handoff => handoff.cancel())
                return false
            }
            handoffs.forEach(handoff => handoff.commit())
            this.app.releaseTab(tab, id, async () => {
                const live = handoffs.map((handoff, index) => ({ handoff, session: sessionTabs[index], index }))
                    .filter(item => item.handoff.isAlive())
                const restored = await Promise.all(live.map(async ({ handoff, session, index }) => {
                    try {
                        await session.restoreSessionHandoff(sessions[index].terminalState, handoff.resume)
                        return true
                    } catch (error) {
                        console.warn('Could not restore a returned terminal pane:', error)
                        session.destroy()
                        return false
                    }
                }))
                return restored.some(Boolean)
            })
            return true
        } catch (error) {
            handoffs.forEach(handoff => handoff.cancel())
            console.warn('Could not transfer tab to a new window:', error)
            return false
        }
    }
}
