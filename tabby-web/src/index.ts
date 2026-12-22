import { NgModule } from '@angular/core'
import { CommonModule } from '@angular/common'
import { ConfigProvider, HostAppService, HostWindowService, LogService, PlatformService, SFTP_LOCAL_FILES_PROVIDER, UpdaterService } from 'tabby-core'

import { WebPlatformService } from './platform'
import { ConsoleLogService } from './services/log.service'
import { NullUpdaterService } from './services/updater.service'
import { WebHostWindow } from './services/hostWindow.service'
import { WebHostApp } from './services/hostApp.service'
import { MessageBoxModalComponent } from './components/messageBoxModal.component'
import { WebConfigProvider } from './config'
import { WebSftpLocalFiles } from './services/sftpLocalFiles.service'

import './styles.scss'

@NgModule({
    imports: [
        CommonModule,
    ],
    providers: [
        { provide: PlatformService, useClass: WebPlatformService },
        { provide: LogService, useClass: ConsoleLogService },
        { provide: UpdaterService, useClass: NullUpdaterService },
        { provide: HostWindowService, useClass: WebHostWindow },
        { provide: HostAppService, useClass: WebHostApp },
        { provide: ConfigProvider, useClass: WebConfigProvider, multi: true },
        { provide: SFTP_LOCAL_FILES_PROVIDER, useClass: WebSftpLocalFiles },
    ],
    declarations: [
        MessageBoxModalComponent,
    ],
})
export default class WebModule { } // eslint-disable-line @typescript-eslint/no-extraneous-class
