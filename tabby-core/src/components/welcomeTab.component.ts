/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { Component, Injectable, Injector } from '@angular/core'
import { TranslateService } from '@ngx-translate/core'
import { RecoveryToken, TabRecoveryProvider } from '../api/tabRecovery'
import { BaseTabComponent } from './baseTab.component'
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
    allLanguages = LocaleService.allLanguages

    constructor (
        public config: ConfigService,
        public locale: LocaleService,
        translate: TranslateService,
        injector: Injector,
    ) {
        super(injector)
        this.setTitle(translate.instant('Welcome'))
    }

    async getHandoffToken (): Promise<WelcomeHandoffToken> {
        return {
            type: 'welcome-handoff',
            enableGlobalHotkey: this.enableGlobalHotkey,
            enableAnalytics: this.enableAnalytics,
        }
    }

    async closeAndDisable () {
        this.config.store.enableAnalytics = this.enableAnalytics
        this.config.store.enableWelcomeTab = false
        this.config.store.pluginBlacklist = []
        if (!this.enableGlobalHotkey) {
            this.config.store.hotkeys['toggle-window'] = []
        }
        await this.config.save()
        this.destroy()
    }
}

interface WelcomeHandoffToken extends RecoveryToken {
    type: 'welcome-handoff'
    enableGlobalHotkey: boolean
    enableAnalytics: boolean
}

@Injectable()
export class WelcomeTabRecoveryProvider extends TabRecoveryProvider<WelcomeTabComponent> {
    async applicableTo (token: RecoveryToken) {
        return token.type === 'welcome-handoff'
    }

    async recover ({ enableGlobalHotkey, enableAnalytics }: WelcomeHandoffToken) {
        return { type: WelcomeTabComponent, inputs: { enableGlobalHotkey, enableAnalytics } }
    }
}
