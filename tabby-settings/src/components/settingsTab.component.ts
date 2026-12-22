/* eslint-disable @typescript-eslint/explicit-module-boundary-types */
import { marker as _ } from '@biesbjerg/ngx-translate-extract-marker'
import * as yaml from 'js-yaml'
import { debounce } from 'utils-decorators/dist/esm/debounce/debounce'
import { Component, Inject, Injectable, Input, HostBinding, Injector } from '@angular/core'
import {
    ConfigService,
    BaseTabComponent,
    HostAppService,
    Platform,
    HomeBaseService,
    UpdaterService,
    PlatformService,
    HostWindowService,
    AppService,
    LocaleService,
    TranslateService,
    RecoveryToken,
    TabRecoveryProvider,
} from 'tabby-core'

import { SettingsTabProvider } from '../api'
import { ReleaseNotesComponent } from './releaseNotesTab.component'

/** @hidden */
@Component({
    selector: 'settings-tab',
    templateUrl: './settingsTab.component.pug',
    styleUrls: [
        './settingsTab.component.scss',
    ],
})
export class SettingsTabComponent extends BaseTabComponent {
    @Input() activeTab: string
    Platform = Platform
    configDefaults: any
    configFile: string
    private savedConfigFile: string
    private pendingConfigWrites = new Set<Promise<void>>()
    private configWriteQueue: Promise<void> = Promise.resolve()
    isShellIntegrationInstalled = false
    checkingForUpdate = false
    updateAvailable = false
    showConfigDefaults = false
    allLanguages = LocaleService.allLanguages
    @HostBinding('class.pad-window-controls') padWindowControls = false

    constructor (
        public config: ConfigService,
        public hostApp: HostAppService,
        public hostWindow: HostWindowService,
        public homeBase: HomeBaseService,
        public platform: PlatformService,
        public locale: LocaleService,
        public updater: UpdaterService,
        private app: AppService,
        @Inject(SettingsTabProvider) public settingsProviders: SettingsTabProvider[],
        translate: TranslateService,
        injector: Injector,
    ) {
        super(injector)
        this.setTitle(translate.instant(_('Settings')))
        this.settingsProviders = config.enabledServices(this.settingsProviders)
        this.settingsProviders = this.settingsProviders.filter(x => !!x.getComponentType())
        this.settingsProviders.sort((a, b) => a.weight - b.weight + a.title.localeCompare(b.title))

        this.configDefaults = yaml.dump(config.getDefaults())

        const onConfigChange = () => {
            // writeRaw 在重载前也会发出变更通知，期间保留编辑器和已保存的基准文本。
            if (!this.pendingConfigWrites.size) {
                this.syncConfigFile(this.savedConfigFile)
            }
            this.padWindowControls = hostApp.platform === Platform.macOS
                && config.store.appearance.tabsLocation !== 'top'
        }

        this.subscribeUntilDestroyed(config.changed$, onConfigChange)
        onConfigChange()
    }

    async ngOnInit () {
        this.isShellIntegrationInstalled = await this.platform.isShellIntegrationInstalled()
    }

    async toggleShellIntegration () {
        if (!this.isShellIntegrationInstalled) {
            await this.platform.installShellIntegration()
        } else {
            await this.platform.uninstallShellIntegration()
        }
        this.isShellIntegrationInstalled = await this.platform.isShellIntegrationInstalled()
    }

    ngOnDestroy () {
        this.config.save()
    }

    restartApp () {
        this.hostApp.relaunch()
    }

    @debounce(500)
    saveConfiguration (requireRestart?: boolean) {
        this.config.save()
        if (requireRestart) {
            this.config.requestRestart()
        }
    }

    async saveConfigFile () {
        if (!this.isConfigFileValid()) {
            return
        }
        const draft = this.configFile
        const persist = async () => {
            await this.config.writeRaw(draft)
            this.syncConfigFile(draft)
        }
        const write = this.pendingConfigWrites.size ? this.configWriteQueue.then(persist) : persist()
        this.configWriteQueue = write.catch(() => undefined)
        this.pendingConfigWrites.add(write)
        try {
            await write
        } finally {
            this.pendingConfigWrites.delete(write)
        }
    }

    private syncConfigFile (previous: string) {
        this.savedConfigFile = this.config.readRaw()
        if (this.configFile === previous) {
            this.configFile = this.savedConfigFile
        }
    }

    showConfigFile () {
        this.platform.showItemInFolder(this.platform.getConfigPath()!)
    }

    isConfigFileValid () {
        try {
            yaml.load(this.configFile)
            return true
        } catch {
            return false
        }
    }

    async checkForUpdates () {
        this.checkingForUpdate = true
        this.updateAvailable = await this.updater.check()
        this.checkingForUpdate = false
    }

    async getHandoffToken (): Promise<SettingsHandoffToken> {
        // A destination must receive the post-write baseline. Waiting for the
        // serialized queue also prevents an older in-flight write from landing
        // after the destination has taken ownership of the draft.
        while (this.pendingConfigWrites.size) {
            await Promise.allSettled([...this.pendingConfigWrites])
        }
        return {
            type: 'settings-handoff',
            activeTab: this.activeTab,
            showConfigDefaults: this.showConfigDefaults,
            configFile: this.configFile !== this.savedConfigFile ? this.configFile : undefined,
        }
    }

    showReleaseNotes () {
        this.app.openNewTabRaw({
            type: ReleaseNotesComponent,
        })
    }
}

interface SettingsHandoffToken extends RecoveryToken {
    type: 'settings-handoff'
    activeTab?: string
    showConfigDefaults: boolean
    configFile?: string
}

@Injectable()
export class SettingsTabRecoveryProvider extends TabRecoveryProvider<SettingsTabComponent> {
    async applicableTo (token: RecoveryToken) {
        return token.type === 'settings-handoff'
    }

    async recover ({ activeTab, showConfigDefaults, configFile }: SettingsHandoffToken) {
        return {
            type: SettingsTabComponent,
            inputs: {
                activeTab,
                showConfigDefaults,
                ...(configFile !== undefined ? { configFile } : {}),
            },
        }
    }
}
