import { globSync } from 'node:fs'
import { run } from 'node:test'
import { spec } from 'node:test/reporters'
import { Writable } from 'node:stream'
import { runInterruptible, withSftpFixture } from './sftp-integration-fixture.mjs'

const cwd = new URL('..', import.meta.url).pathname

// Load exactly the SSH unit/integration source list programmatically so this isolated suite
// can include the fixture test while ordinary test:ssh-term never runs it fixture-free.
function runSshTests (env, signal) {
    signal.throwIfAborted()
    const files = globSync('tabby-ssh/test/**/*.test.ts', { cwd }).sort()
    return new Promise((resolve, reject) => {
        let failures = 0
        let signalListener
        const output = Writable.toWeb(process.stdout)
        const stream = run({ cwd, files, env, signal })
            .on('test:fail', () => { failures++ })
            .compose(spec)
            .pipe(Writable.fromWeb(output))
        signalListener = () => stream.destroy(signal.reason)
        signal.addEventListener('abort', signalListener, { once: true })
        if (signal.aborted) { signalListener() }
        const finish = () => {
            signal.removeEventListener('abort', signalListener)
            signal.aborted ? reject(signal.reason)
                : failures ? reject(new Error(`SSH test suite reported ${failures} failing test(s)`)) : resolve()
        }
        stream.once('error', reject)
        stream.once('finish', finish)
    })
}

await runInterruptible(signal => withSftpFixture(({ env }) => runSshTests(env, signal), signal))
