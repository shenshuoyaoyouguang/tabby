import { Injectable, Inject } from '@angular/core'
import { TabRecoveryProvider, RecoveryToken } from '../api/tabRecovery'
import { BaseTabComponent, GetRecoveryTokenOptions } from '../components/baseTab.component'
import { Logger, LogService } from './log.service'
import { ConfigService } from './config.service'
import { NewTabParameters } from './tabs.service'

/** @hidden */
@Injectable({ providedIn: 'root' })
export class TabRecoveryService {
    logger: Logger
    enabled = false
    private saveVersion = 0

    private constructor (
        @Inject(TabRecoveryProvider) private tabRecoveryProviders: TabRecoveryProvider<BaseTabComponent>[]|null,
        private config: ConfigService,
        log: LogService,
    ) {
        this.logger = log.create('tabRecovery')
    }

    private canSave (): boolean {
        return this.enabled && this.config.store.recoverTabs
    }

    async saveTabs (tabs: BaseTabComponent[]): Promise<void> {
        // Every save request supersedes older work, including requests made while
        // recovery is temporarily disabled. A pending snapshot must never become
        // current again when recovery is re-enabled.
        const version = ++this.saveVersion
        if (!this.canSave()) {
            return
        }
        // An earlier, slower snapshot must not overwrite a later save (including window close).
        const tokens = await Promise.all(tabs.map(tab => this.getFullRecoveryToken(tab, { includeState: true })))
        if (version === this.saveVersion && this.canSave()) {
            window.localStorage.tabsRecovery = JSON.stringify(tokens.filter(token => !!token))
        }
    }

    async getFullRecoveryToken (tab: BaseTabComponent, options?: GetRecoveryTokenOptions): Promise<RecoveryToken|null> {
        return this.withTabMetadata(tab, await tab.getRecoveryToken(options))
    }

    async getHandoffToken (tab: BaseTabComponent): Promise<RecoveryToken|null> {
        return tab.getHandoffToken ? this.withTabMetadata(tab, await tab.getHandoffToken()) : this.getFullRecoveryToken(tab)
    }

    private withTabMetadata (tab: BaseTabComponent, token: RecoveryToken|null): RecoveryToken|null {
        if (token) {
            token.tabTitle = tab.title
            token.tabCustomTitle = tab.customTitle
            token.tabCustomTitleVisible = tab.customTitleVisible
            token.tabPinned = tab.pinned
            if (tab.icon) {
                token.tabIcon = tab.icon
            }
            if (tab.color) {
                token.tabColor = tab.color
            }
            token.disableDynamicTitle = tab['disableDynamicTitle']
        }
        return token
    }

    async recoverTab (token: RecoveryToken): Promise<NewTabParameters<BaseTabComponent>|null> {
        for (const provider of this.config.enabledServices(this.tabRecoveryProviders ?? [])) {
            try {
                if (!await provider.applicableTo(token)) {
                    continue
                }
                const tab = await provider.recover(token)
                tab.inputs = tab.inputs ?? {}
                tab.inputs.icon = token.tabIcon ?? null
                tab.inputs.color = token.tabColor ?? null
                tab.inputs.title = token.tabTitle || ''
                tab.inputs.customTitle = token.tabCustomTitle || ''
                tab.inputs.customTitleVisible = token.tabCustomTitleVisible ?? true
                tab.inputs.pinned = token.tabPinned ?? false
                tab.inputs.disableDynamicTitle = token.disableDynamicTitle
                return tab
            } catch (error) {
                this.logger.warn('Tab recovery crashed:', token, provider, error)
            }
        }
        return null
    }

    async recoverTabs (): Promise<NewTabParameters<BaseTabComponent>[]> {
        if (window.localStorage.tabsRecovery) {
            const tabs: NewTabParameters<BaseTabComponent>[] = []
            for (const token of JSON.parse(window.localStorage.tabsRecovery)) {
                const tab = await this.recoverTab(token)
                if (tab) {
                    tabs.push(tab)
                }
            }
            return tabs
        }
        return []
    }
}
