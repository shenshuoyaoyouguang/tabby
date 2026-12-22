import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { runInterruptible, withSftpFixture } from './sftp-integration-fixture.mjs'

const require = createRequire(import.meta.url)
const cwd = fileURLToPath(new URL('../', import.meta.url))
const profileName = 'Disposable SFTP E2E'

async function getDesktopRunner () {
    if (process.platform !== 'linux' || !process.env.DISPLAY) {
        throw new Error('SFTP Electron smoke requires Linux with a display; use xvfb-run -a npm run test:sftp-e2e in headless CI')
    }
    if (!process.env.TABBY_SFTP_E2E_APP) {
        throw new Error('Set TABBY_SFTP_E2E_APP to the explicitly selected built Tabby Electron app directory (e.g. ./app after npm run build)')
    }
    const appPath = resolve(process.env.TABBY_SFTP_E2E_APP)
    try {
        const pkg = JSON.parse(await readFile(join(appPath, 'package.json'), 'utf8'))
        assert.equal(pkg.name, 'tabby')
        assert.equal(pkg.main, 'dist/main.js')
        await Promise.all(['dist/main.js', 'dist/index.html'].map(file => access(join(appPath, file))))
    } catch (error) {
        throw new Error('TABBY_SFTP_E2E_APP must point to a built Tabby Electron app directory', { cause: error })
    }
    let electron
    try {
        electron = require(process.env.TABBY_SFTP_PLAYWRIGHT_PATH || 'playwright')._electron
        assert.equal(typeof electron?.launch, 'function')
    } catch (error) {
        throw new Error('SFTP Electron smoke requires Playwright Electron; set TABBY_SFTP_PLAYWRIGHT_PATH to its installed package directory', { cause: error })
    }
    return { appPath, electron }
}

await runInterruptible(async signal => {
    const { appPath, electron } = await getDesktopRunner()
    await withSftpFixture(async ({ directory, env, updateFile }) => {
        const configDirectory = join(directory, 'config')
        const userData = join(directory, 'electron-data')
        const downloads = join(directory, 'downloads')
        await Promise.all([configDirectory, userData, downloads].map(path => mkdir(path)))
        const port = Number(env.TABBY_SFTP_FIXTURE_PORT)
        const host = env.TABBY_SFTP_FIXTURE_HOST
        const user = env.TABBY_SFTP_FIXTURE_USER
        const root = env.TABBY_SFTP_FIXTURE_ROOT
        const keyData = Buffer.from(env.TABBY_SFTP_FIXTURE_HOST_KEY, 'base64')
        await writeFile(join(configDirectory, 'config.yaml'), JSON.stringify({
            language: 'en-US', enableWelcomeTab: false, showProfileTree: true, enableAnalytics: false,
            enableAutomaticUpdates: false, recoverTabs: false,
            accessibility: { animations: false },
            profiles: [{
                id: 'ssh:disposable-sftp-e2e', type: 'ssh', name: profileName,
                options: { host, port, user, auth: 'publicKey', privateKeys: [env.TABBY_SFTP_FIXTURE_KEY_PATH] },
            }],
            ssh: {
                verifyHostKeys: true,
                knownHosts: [{ host, port, type: 'ssh-ed25519', digest: createHash('sha256').update(keyData).digest('base64') }],
                sftpPreview: true, sftpPreviewFollow: true, sftpPreviewFollowSeconds: 2, sftpDirectoryPolling: true,
            },
        }), { mode: 0o600 })
        signal.throwIfAborted()
        const desktop = await electron.launch({
            executablePath: require('electron'),
            args: [appPath, `--user-data-dir=${userData}`, '--enable-logging=stderr'],
            cwd,
            env: { ...process.env, TABBY_DEV: '1', TABBY_CONFIG_DIRECTORY: configDirectory, TABBY_PLUGINS: '', XDG_CONFIG_HOME: configDirectory },
            timeout: 30_000,
        })
        desktop.on('console', message => console.log(`[electron] ${message.text()}`))
        try {
            const downloadPath = join(downloads, 'preview.txt')
            // Only the native OS picker is replaced. File transfer still uses the real desktop provider and OpenSSH.
            await desktop.evaluate(({ dialog }, filePath) => {
                dialog.showSaveDialog = async () => ({ canceled: false, filePath })
            }, downloadPath)
            const window = await desktop.firstWindow({ timeout: 20_000 })
            window.setDefaultTimeout(10_000)
            await window.setViewportSize({ width: 1440, height: 900 })
            window.on('console', message => console.log(`[renderer:${message.type()}] ${message.text()}`))
            window.on('pageerror', error => console.error('[renderer:pageerror]', error))
            // Launch the configured SSH profile through the profile tree's
            // documented double-click interaction.
            const profileRow = window.locator('profile-tree .tree-item').filter({ hasText: profileName })
            console.log('Configured SSH profile row count:', await profileRow.count())
            await profileRow.dblclick()
            const sshTab = window.locator('ssh-tab')
            const sshTabHeader = window.locator('tab-header').filter({ hasText: profileName })
            const sftpButton = sshTab.locator('terminal-toolbar button').filter({ hasText: 'SFTP' })
            try {
                // Wait for the SSH session to finish connecting before selecting
                // its tab, since inactive tabs keep their toolbar hidden.
                await sftpButton.waitFor({ state: 'attached', timeout: 30_000 })
                await sftpButton.click({ force: true })
                await sftpButton.waitFor({ state: 'visible', timeout: 30_000 })
            } catch (error) {
                console.error('SFTP button did not become available. Visible app text:',
                    (await window.locator('body').innerText().catch(() => '<unavailable>')).slice(0, 4000))
                console.error('SSH tab count and content:', await sshTab.count(),
                    (await sshTab.allInnerTexts().catch(() => [])).join('\n').slice(0, 2000))
                console.error('SSH toolbar state:', {
                    activeHeaderClass: await sshTabHeader.getAttribute('class').catch(() => null),
                    toolbarCount: await sshTab.locator('terminal-toolbar').count(),
                    buttonLabels: await sshTab.locator('button').allTextContents().catch(() => []),
                })
                const sftpButtonElement = sshTab.locator('terminal-toolbar button').filter({ hasText: 'SFTP' })
                console.error('SFTP button element state:', {
                    count: await sftpButtonElement.count(),
                    visible: await sftpButtonElement.first().isVisible().catch(() => false),
                    ancestors: await sftpButtonElement.first().evaluate(element => {
                        const result = []
                        let node = element
                        while (node && result.length < 6) {
                            const style = getComputedStyle(node)
                            result.push({ tag: node.tagName, className: node.className, display: style.display, visibility: style.visibility, opacity: style.opacity })
                            node = node.parentElement
                        }
                        return result
                    }).catch(() => []),
                })
                await window.screenshot({ path: join(directory, 'sftp-e2e-failure.png') }).catch(() => undefined)
                throw error
            }
            await sftpButton.click()
            const panel = window.locator('sftp-panel')
            await panel.locator('.breadcrumb').dblclick()
            const remotePath = panel.locator('.header input[type=text]')
            await remotePath.fill(root)
            await remotePath.press('Enter')
            const file = (name) => panel.getByRole('button', { name, exact: true })
            await file('preview.txt').click()
            const preview = window.locator('ngb-modal-window').filter({ hasText: 'Read-only preview' })
            await preview.waitFor({ state: 'visible' })
            try {
                await preview.locator('.preview-text').waitFor({ state: 'visible' })
            } catch (error) {
                console.error('SFTP preview did not load text:', (await preview.innerText().catch(() => '<unavailable>')).slice(0, 2000))
                throw error
            }
            assert.equal((await preview.locator('.preview-text').textContent())?.trim(), 'first preview')
            await preview.getByRole('checkbox', { name: 'Follow updates' }).check()
            await updateFile('preview.txt', 'followed preview update')
            await preview.getByText('followed preview update', { exact: true }).waitFor({ state: 'visible' })
            await preview.getByRole('button', { name: 'Download', exact: true }).click()

            const expected = 'followed preview update\n'
            let downloaded
            for (let i = 0; i < 50 && downloaded !== expected; i++) {
                downloaded = await readFile(downloadPath, 'utf8').catch(error => {
                    if (error.code !== 'ENOENT') { throw error }
                })
                if (downloaded !== expected) { await delay(100, undefined, { signal }) }
            }
            assert.equal(downloaded, expected, 'desktop download must match the updated fixture bytes')
            await preview.waitFor({ state: 'hidden' })

            const externalEntry = file('external-update.txt')
            assert.equal(await externalEntry.count(), 0)
            await updateFile('external-update.txt', 'external file')
            await panel.locator('.header > button').first().click()
            await externalEntry.waitFor()
            await panel.getByRole('button', { name: 'Close SFTP panel', exact: true }).click()
            await panel.waitFor({ state: 'detached' })
        } finally {
            await desktop.close()
        }
        console.log('SFTP Electron smoke passed: browse, preview, follow, download, refresh, panel close. Folder authorization and sync lifecycle are not covered by this smoke.')
    }, signal)
})
