/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { Component, Injectable, Injector } from '@angular/core'
import { TranslateService } from '@ngx-translate/core'
import { RecoveryToken, TabRecoveryProvider } from '../api/tabRecovery'
import { BaseTabComponent, GetRecoveryTokenOptions } from './baseTab.component'
import { AppService } from '../services/app.service'
import { ConfigService } from '../services/config.service'
import { LocaleService } from '../services/locale.service'

/** @hidden */
@Component({
    selector: 'welcome-page',
    templateUrl: './welcomeTab.component.pug',
    styleUrls: ['./welcomeTab.component.scss'],
})
export class WelcomeTabComponent extends BaseTabComponent {
    enableGlobalHotkey = true
    enableAnalytics: boolean = this.config.store.enableAnalytics
    analyticsSettingChanged = false
    allLanguages = LocaleService.allLanguages
    private closingAndDisabling = false

    constructor (
        public config: ConfigService,
        public locale: LocaleService,
        translate: TranslateService,
        private injector: Injector,
    ) {
        super(injector)
        this.setTitle(translate.instant('Welcome'))
    }

    async getHandoffToken (): Promise<WelcomeHandoffToken> {
        return {
            type: 'welcome-handoff',
            enableGlobalHotkey: this.enableGlobalHotkey,
            enableAnalytics: this.enableAnalytics,
            analyticsSettingChanged: this.analyticsSettingChanged,
        }
    }

    async getRecoveryToken (options?: GetRecoveryTokenOptions & { forUndo?: boolean }): Promise<WelcomeHandoffToken|null> {
        return this.closingAndDisabling && options?.forUndo ? this.getHandoffToken() : null
    }

    onEnableAnalyticsChanged (enabled: boolean): void {
        this.enableAnalytics = enabled
        this.analyticsSettingChanged = true
    }

    async closeAndDisable () {
        if (this.analyticsSettingChanged) {
            this.config.store.enableAnalytics = this.enableAnalytics
        }
        this.config.store.enableWelcomeTab = false
        this.config.store.pluginBlacklist = []
        if (!this.enableGlobalHotkey) {
            this.config.store.hotkeys['toggle-window'] = []
        }
        await this.config.save()
        this.closingAndDisabling = true
        try {
            await this.injector.get(AppService).closeTab(this, true, true)
        } finally {
            this.closingAndDisabling = false
        }
    }
}

interface WelcomeHandoffToken extends RecoveryToken {
    type: 'welcome-handoff'
    enableGlobalHotkey: boolean
    enableAnalytics: boolean
    analyticsSettingChanged?: boolean
}

@Injectable()
export class WelcomeTabRecoveryProvider extends TabRecoveryProvider<WelcomeTabComponent> {
    async applicableTo (token: RecoveryToken) {
        return token.type === 'welcome-handoff'
    }

    async recover ({ enableGlobalHotkey, enableAnalytics, analyticsSettingChanged }: WelcomeHandoffToken) {
        return { type: WelcomeTabComponent, inputs: { enableGlobalHotkey, enableAnalytics, analyticsSettingChanged } }
    }
}
