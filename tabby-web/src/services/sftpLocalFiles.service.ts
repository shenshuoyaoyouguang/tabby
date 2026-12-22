import { SftpLocalFiles, SftpLocalFilesError, SftpLocalFilesProvider } from 'tabby-core'

export class WebSftpLocalFiles implements SftpLocalFilesProvider {
    bind (): SftpLocalFiles {
        const unsupported = async (): Promise<never> => {
            throw new SftpLocalFilesError('web-local-files-unsupported')
        }
        return {
            capabilities: async () => ({ supported: false, reason: 'web-local-files-unsupported' }),
            authorizeRoot: unsupported,
            revokeRoot: unsupported,
            enumerate: unsupported,
            lstat: unsupported,
            readBounded: unsupported,
            createExclusive: unsupported,
            writeApprovedExisting: unsupported,
        }
    }
}
