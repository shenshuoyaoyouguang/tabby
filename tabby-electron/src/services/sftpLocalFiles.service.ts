import { Injectable } from '@angular/core'
import { ElectronService } from './electron.service'
import { ElectronHostWindow } from './hostWindow.service'
import { ElectronSftpLocalFilesRegistry } from './sftpLocalFilesRegistry'

@Injectable()
export class ElectronSftpLocalFiles extends ElectronSftpLocalFilesRegistry {
    constructor (electron: ElectronService, hostWindow: ElectronHostWindow) {
        super(async () => {
            const result = await electron.dialog.showOpenDialog(hostWindow.getWindow(), { properties: ['openDirectory', 'showHiddenFiles'] })
            return result.canceled ? null : result.filePaths[0] ?? null
        })
    }
}
