import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createConnection, createServer } from 'node:net'
import { test, type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import ts from 'typescript'
import { firstValueFrom, timeout } from 'rxjs'
import * as publication from '../src/session/sftpPublish.ts'
import { SFTPCoordinator } from '../src/session/sftpCoordinator.ts'

const appRequire = createRequire(new URL('../../app/package.json', import.meta.url))
const require = createRequire(import.meta.url)
const russh = appRequire('russh') as typeof import('russh')
const {
    TABBY_SFTP_FIXTURE_HOST: host, TABBY_SFTP_FIXTURE_PORT: portText,
    TABBY_SFTP_FIXTURE_USER: user, TABBY_SFTP_FIXTURE_KEY_PATH: keyPath,
    TABBY_SFTP_FIXTURE_HOST_KEY: hostKey, TABBY_SFTP_FIXTURE_ROOT: root,
} = process.env
const port = Number(portText)
assert.ok(host === '127.0.0.1' && Number.isInteger(port) && port > 0 && port <= 65535 &&
    user === 'fixture' && keyPath && hostKey && root === '/home/fixture/files',
'Run this test through npm run test:ssh-sftp-integration; it requires the disposable loopback fixture')
const privateKey = readFileSync(keyPath, 'utf8')
const exclusive = russh.OPEN_WRITE | russh.OPEN_CREATE | 0x20 // SFTP v3 SSH_FXF_EXCL
const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined }
const injector = { get: () => ({ create: () => logger }) }

// Same TS loader boundary as sftpSession.test.ts. The transport, handles and publication
// algorithm are real; only the Angular log DI token is replaced, and legacy upload is trapped.
const compiled = ts.transpileModule(readFileSync(new URL('../src/session/sftp.ts', import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText
const module = { exports: {} as { SFTPSession: typeof import('../src/session/sftp').SFTPSession } }
// eslint-disable-next-line @typescript-eslint/no-implied-eval
new Function('require', 'module', 'exports', compiled)((name: string) => {
    if (name === 'russh') { return russh }
    if (name === 'tabby-core') { return { LogService: Symbol('LogService') } }
    if (name === './sftpCoordinator') { return { SFTPCoordinator } }
    if (name === './sftpPublish') {
        return {
            ...publication,
            publishUpload: () => assert.fail('Sync publication must not call legacy overwrite publishUpload'),
        }
    }
    return require(name)
}, module, module.exports)
const { SFTPSession } = module.exports

async function connect (t: TestContext, targetPort = port) {
    const transport = await russh.SshTransport.newSocket(`${host}:${targetPort}`)
    const client = await russh.SSHClient.connect(transport, async key =>
        key.algorithm() === 'ssh-ed25519' && key.base64() === hostKey,
    { connectionTimeoutSeconds: 5 })
    const key = await russh.KeyPair.parse(privateKey)
    let auth: Awaited<ReturnType<typeof client.authenticateWithKeyPair>>
    try {
        auth = await client.authenticateWithKeyPair(user!, key, null)
        assert.ok(auth instanceof russh.AuthenticatedSSHClient, 'fixture key authentication must succeed')
    } catch (error) {
        await client.disconnect()
        throw error
    }
    // Hooks added later in a test (for example proxy sockets) may also close the transport.
    t.after(() => auth.disconnect().catch(() => undefined))
    const channel = await auth.activateSFTP(await auth.openSessionChannel())
    t.after(() => channel.close().catch(() => undefined))
    const coordinator = new SFTPCoordinator()
    const session = new SFTPSession(channel, injector as never, coordinator)
    return { client: auth, channel, session, coordinator }
}

async function readText (session: InstanceType<typeof SFTPSession>, path: string) {
    const handle = await session.open(path, russh.OPEN_READ)
    const chunks: Buffer[] = []
    try {
        for (let chunk = await handle.read(); chunk.length; chunk = await handle.read()) {
            chunks.push(Buffer.from(chunk))
        }
        return Buffer.concat(chunks).toString('utf8')
    } finally {
        await handle.close()
    }
}

async function* bytes (text: string) {
    yield Buffer.from(text)
}

async function proxyFixtureConnection (t: TestContext) {
    const sockets: ReturnType<typeof createConnection>[] = []
    let serverSocket: ReturnType<typeof createConnection> | undefined
    const server = createServer(clientSocket => {
        serverSocket = createConnection({ host, port })
        sockets.push(clientSocket, serverSocket)
        for (const socket of sockets) { socket.on('error', () => socket.destroy()) }
        clientSocket.pipe(serverSocket).pipe(clientSocket)
    })
    server.listen(0, host)
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const drop = () => { sockets.forEach(socket => socket.destroy()) }
    t.after(async () => {
        drop()
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    })
    return {
        port: address.port,
        drop,
        suppressReplies: () => {
            assert.ok(serverSocket)
            serverSocket.pause()
        },
    }
}

const options = { timeout: 20_000 }

test('OpenSSH fixture lists case-distinct files and a symlink without treating it as its referent', options, async t => {
    const { session } = await connect(t)
    const entries = await session.readdir(root!)
    for (const name of ['Case.txt', 'case.txt']) {
        assert.ok(entries.some(entry => entry.name === name && !entry.isSymlink))
    }
    assert.equal(entries.find(entry => entry.name === 'preview-link.txt')?.isSymlink, true)
    assert.equal(await session.readlink(`${root}/preview-link.txt`), 'preview.txt')
})

test('OpenSSH rejects exclusive create in a read-only directory without creating the target', options, async t => {
    const { session } = await connect(t)
    await assert.rejects(session.open(`${root}/locked/denied.txt`, exclusive), /permission.?denied/i)
    assert.ok(!(await session.readdir(`${root}/locked`)).some(entry => entry.name === 'denied.txt'))
})

test('exclusive creation writes a new file without changing an existing target', options, async t => {
    const { session } = await connect(t)
    const file = `${root}/new.txt`
    await publication.publishNewFile({ kind: 'exclusiveCreate', createExclusive: p => session.open(p, exclusive) }, file, bytes('new data\n'))
    assert.equal(await readText(session, file), 'new data\n')
    await assert.rejects(session.open(`${root}/existing.txt`, exclusive))
    assert.equal(await readText(session, `${root}/existing.txt`), 'existing data\n')
})

test('an external create between discovery and publication wins without an overwrite fallback', options, async t => {
    const { session } = await connect(t)
    const { session: external } = await connect(t)
    const race = `${root}/race.txt`
    assert.ok(!(await session.readdir(root!)).some(entry => entry.fullPath === race))
    const handle = await external.open(race, exclusive)
    try {
        await handle.write(Buffer.from('external winner\n'))
    } finally {
        await handle.close()
    }
    await assert.rejects(publication.publishNewFile({ kind: 'exclusiveCreate', createExclusive: p => session.open(p, exclusive) },
        race, bytes('would overwrite\n')), { code: 'publication-unconfirmed' })
    assert.equal(await readText(external, race), 'external winner\n')
})

test('unverified production publication refuses a new path and never calls existing upload', options, async t => {
    const { session } = await connect(t)
    const missing = `${root}/must-not-create.txt`
    session.upload = async () => assert.fail('Sync publication must not call SFTPSession.upload')
    assert.equal(session.publishCapabilities.exclusiveCreate, false)
    assert.equal(session.publishCapabilities.atomicNoReplaceRename, false)
    await assert.rejects(session.publishNewFile(missing, bytes('would write\n')), { code: 'unsupported' })
    assert.ok(!(await session.readdir(root!)).some(entry => entry.fullPath === missing))
})

test('disposing one SFTP owner closes its open handle without closing another owner’s shared channel', options, async t => {
    const { channel, coordinator, session } = await connect(t)
    const otherOwner = new SFTPSession(channel, injector as never, coordinator)
    const path = `${root}/disconnect.txt`
    const handle = await session.open(path, russh.OPEN_READ)
    const next = otherOwner.open(path, russh.OPEN_READ)
    await session.close()
    await assert.rejects(handle.read(), { code: 'cancelled' })
    const replacement = await next
    try {
        assert.equal(Buffer.from(await replacement.read()).toString('utf8'), 'disconnect fixture\n')
    } finally {
        await replacement.close()
        await otherOwner.close()
    }
    await coordinator.invalidate()
})

test('a lost exclusive OPEN reply is unconfirmed and reconnect does not overwrite the resulting file', options, async t => {
    const proxy = await proxyFixtureConnection(t)
    const { client, session } = await connect(t, proxy.port)
    const { session: observer } = await connect(t)
    const target = `${root}/lost-reply.txt`
    const disconnected = firstValueFrom(client.disconnect$.pipe(timeout(8_000)))
    // Take both rejection observers before dropping any bytes, even if a test assertion fails later.
    void disconnected.catch(() => undefined)
    proxy.suppressReplies()
    const unconfirmed = assert.rejects(publication.publishNewFile({ kind: 'exclusiveCreate', createExclusive: p => session.open(p, exclusive) },
        target, bytes('must not proceed to write\n')), { code: 'publication-unconfirmed', recoveryPath: target })
    void unconfirmed.catch(() => undefined)
    try {
        let appeared = false
        for (let attempts = 0; attempts < 50 && !appeared; attempts++) {
            appeared = (await observer.readdir(root!)).some(entry => entry.fullPath === target)
            if (!appeared) { await delay(50) }
        }
        assert.ok(appeared, 'OpenSSH processed exclusive OPEN before the connection was dropped')
    } finally {
        proxy.drop()
    }
    await Promise.all([disconnected, unconfirmed])
    const { session: reconnected } = await connect(t)
    assert.equal(await readText(reconnected, target), '')
    await assert.rejects(reconnected.open(target, exclusive))
    assert.equal(await readText(reconnected, target), '')
})
