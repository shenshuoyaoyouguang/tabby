#!/usr/bin/env node
/* eslint-disable @typescript-eslint/prefer-nullish-coalescing */
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { Arch, build as builder, getArchSuffix } from 'electron-builder'
import * as vars from './vars.mjs'

const isTag = (process.env.GITHUB_REF || '').startsWith('refs/tags/')
const isPublishing = !!process.env.KEYGEN_TOKEN && isTag

process.env.ARCH = (process.env.ARCH || process.arch) === 'arm' ? 'armv7l' : process.env.ARCH || process.arch

const buildOptions = {
    armv7l: process.env.ARCH === 'armv7l',
    arm64: process.env.ARCH === 'arm64',
    config: {
        npmRebuild: false,
        extraMetadata: {
            version: vars.version,
        },
        publish: process.env.KEYGEN_TOKEN ? [
            vars.keygenConfig,
            {
                provider: 'github',
                channel: `latest-${process.env.ARCH}`,
            },
        ] : undefined,
    },
    publish: isPublishing ? 'always' : 'never',
}

const allTargets = ['deb', 'tar.gz', 'rpm', 'pacman', 'appimage']
const fpmTargets = ['deb', 'rpm', 'pacman']

try {
    if (isPublishing) {
        await builder({ dir: true, linux: allTargets, ...buildOptions })
    } else {
        await builder({ dir: true, linux: ['tar.gz', 'appimage'], ...buildOptions })

        const appOutDir = path.resolve('dist', `linux${getArchSuffix(Arch[process.env.ARCH])}-unpacked`)
        const stagingRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'tabby-linux-fpm-'))

        try {
            let nextTarget = 0
            const results = await Promise.allSettled(Array.from({ length: 2 }, async () => {
                while (nextTarget < fpmTargets.length) {
                    const target = fpmTargets[nextTarget++]
                    const stagedAppDir = path.join(stagingRoot, target)
                    await fs.cp(appOutDir, stagedAppDir, { recursive: true })
                    await builder({ prepackaged: stagedAppDir, linux: [target], ...buildOptions })
                }
            }))
            const failedWorker = results.find(result => result.status === 'rejected')
            if (failedWorker) {
                throw failedWorker.reason
            }
        } finally {
            await fs.rm(stagingRoot, { recursive: true, force: true })
        }
    }
} catch (error) {
    console.error(error)
    process.exit(1)
}
