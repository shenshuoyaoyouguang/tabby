import { globSync } from 'node:fs'
import { run } from 'node:test'
import { spec } from 'node:test/reporters'
import { fileURLToPath } from 'node:url'
import { runInterruptible, withSftpFixture } from './sftp-integration-fixture.mjs'

const cwd = fileURLToPath(new URL('..', import.meta.url))
const testLoader = fileURLToPath(new URL('./test-register.mjs', import.meta.url))

// Load exactly the SSH unit/integration source list programmatically so this isolated suite
// can include the fixture test while ordinary test:ssh-term never runs it fixture-free.
function runSshTests (env, signal) {
    signal.throwIfAborted()
    const files = globSync('tabby-ssh/test/**/*.test.ts', { cwd }).sort()
    if (!files.length) {
        throw new Error(`No SSH test files found under ${cwd}`)
    }

    // node:test's run() env option is not honored by all supported Node 22 versions.
    // Set fixture variables before starting workers and restore the runner environment
    // after their output stream finishes.
    const originalEnvironment = new Map(Object.keys(env).map(key => [key, process.env[key]]))
    Object.assign(process.env, env)
    return new Promise((resolve, reject) => {
        let failures = 0
        let settled = false
        const testStream = run({ cwd, files, signal, execArgv: [...process.execArgv, '--import', testLoader] })
            .on('test:fail', () => { failures++ })
        const reporterStream = testStream.compose(spec)
        const restoreEnvironment = () => {
            for (const [key, value] of originalEnvironment) {
                if (value === undefined) {
                    delete process.env[key]
                } else {
                    process.env[key] = value
                }
            }
        }
        const cleanup = () => {
            signal.removeEventListener('abort', signalListener)
            restoreEnvironment()
        }
        const finish = error => {
            if (settled) { return }
            settled = true
            cleanup()
            if (error) {
                reject(error)
            } else if (signal.aborted) {
                reject(signal.reason)
            } else if (failures) {
                reject(new Error(`SSH test suite reported ${failures} failing test(s)`))
            } else {
                resolve()
            }
        }
        const signalListener = () => testStream.destroy(signal.reason)
        signal.addEventListener('abort', signalListener, { once: true })
        if (signal.aborted) { signalListener() }
        testStream.once('error', finish)
        reporterStream.once('error', finish)
        reporterStream.once('end', () => finish())
        reporterStream.pipe(process.stdout)
    })
}

await runInterruptible(signal => withSftpFixture(({ env }) => runSshTests(env, signal), signal))
