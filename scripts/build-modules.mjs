#!/usr/bin/env node
import * as vars from './vars.mjs'
import log from 'npmlog'
import webpack from 'webpack'
import { promisify } from 'node:util'

const configs = [
    '../app/webpack.config.main.mjs',
    '../app/webpack.config.mjs',
    ...vars.allPackages.map(x => `../${x}/webpack.config.mjs`),
];
const concurrency = 2;

(async () => {
    try {
        let next = 0
        await Promise.all(Array.from({ length: concurrency }, async () => {
            while (next < configs.length) {
                const c = configs[next++]
                log.info('build', c)
                const stats = await promisify(webpack)((await import(c)).default())
                console.log(stats.toString({ colors: true }))
                if (stats.hasErrors()) {
                    throw new Error(`Webpack failed: ${c}`)
                }
            }
        }))
    } catch (error) {
        log.error('build', String(error))
        process.exit(1)
    }
})()
