import { BaseTabComponent } from '../components/baseTab.component'
import { SplitTabComponent } from '../components/splitTab.component'
import { TabRecoveryService } from './tabRecovery.service'
import { HostAppService, createSessionHandoffPort } from '../api/hostApp'

interface HandoffTab extends BaseTabComponent {
    prepareSessionHandoff?: () => Promise<HandoffSession>
    restoreSessionHandoff: (state: string, resume?: () => Buffer[]) => Promise<void>
}

interface HandoffSession {
    terminalState: string
    attach: (port: MessagePort) => Promise<void>
    commit: () => void
    cancel: () => void
    resume: () => Buffer[]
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
        private app: { tabs: BaseTabComponent[], releaseTab: (tab: BaseTabComponent, id: string, restore?: () => Promise<void>) => void },
        private hostApp: HostAppService,
        private recovery: TabRecoveryService,
    ) { }

    canTearOffTab (tab: BaseTabComponent): boolean {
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
        const ownerStillPresent = () => this.app.tabs.includes(tab) &&
            (!(tab instanceof SplitTabComponent) || tab.getAllTabs().length === sessionTabs.length && tab.getAllTabs().every((session, i) => session === sessionTabs[i]))
        const id = `tab-${Date.now()}-${Math.random().toString(36).slice(2)}`
        const handoffs: HandoffSession[] = []
        try {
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
            this.app.releaseTab(tab, id, () => Promise.all(sessionTabs.map((session, index) =>
                session.restoreSessionHandoff(sessions[index].terminalState, handoffs[index].resume))).then(() => undefined))
            return true
        } catch (error) {
            handoffs.forEach(handoff => handoff.cancel())
            console.warn('Could not transfer tab to a new window:', error)
            return false
        }
    }
}
