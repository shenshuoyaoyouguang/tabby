import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const user = 'fixture'
const host = '127.0.0.1'
const portInContainer = 2222
const root = '/home/fixture/files'

const dockerfile = `FROM alpine:3.22.1
RUN apk add --no-cache openssh-server && adduser -D fixture && passwd -d fixture \\
    && mkdir -p /home/fixture/files/locked /run/sshd \\
    && printf 'first preview\\n' > /home/fixture/files/preview.txt \\
    && printf 'existing data\\n' > /home/fixture/files/existing.txt \\
    && printf 'upper case\\n' > /home/fixture/files/Case.txt \\
    && printf 'lower case\\n' > /home/fixture/files/case.txt \\
    && printf 'disconnect fixture\\n' > /home/fixture/files/disconnect.txt \\
    && ln -s preview.txt /home/fixture/files/preview-link.txt \\
    && chown -R fixture:fixture /home/fixture/files \\
    && chown root:root /home/fixture/files/locked && chmod 0555 /home/fixture/files/locked
EXPOSE ${portInContainer}
`

// No host credentials, ssh config, agent, or project files are mounted into the container.
const daemon = `
    cp /tmp/authorized_keys /run/sshd/authorized_keys
    chown ${user}:${user} /run/sshd/authorized_keys
    chmod 0600 /run/sshd/authorized_keys
    ssh-keygen -q -t ed25519 -N '' -f /run/sshd/host_key
    exec /usr/sbin/sshd -D -e -f /dev/null -p ${portInContainer} -h /run/sshd/host_key \\
        -o 'Subsystem sftp internal-sftp' -o 'AllowUsers ${user}' \\
        -o 'AuthorizedKeysFile /run/sshd/authorized_keys' -o 'PasswordAuthentication no' \\
        -o 'KbdInteractiveAuthentication no' -o 'PermitEmptyPasswords no' \\
        -o 'PermitRootLogin no' -o 'AllowTcpForwarding no' -o 'AllowAgentForwarding no' \\
        -o 'X11Forwarding no' -o 'PermitUserEnvironment no'
`

export async function assertFixturePrerequisites (signal) {
    const probe = async (command, args, name) => {
        try {
            return await exec(command, args, { timeout: 10_000, signal })
        } catch (error) {
            signal.throwIfAborted()
            throw new Error(`SFTP fixture requires ${name}: ${error.code ?? 'probe failed'}`)
        }
    }
    const docker = 'Docker CLI and a running local daemon'
    const endpoint = (!process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST) ||
        (await probe('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], docker)).stdout.trim()
    if (!/^(unix|npipe):\/\//.test(endpoint)) {
        throw new Error('SFTP fixture requires a local Docker socket; remote Docker contexts are not supported')
    }
    await probe('docker', ['version', '--format', '{{.Server.Version}}'], docker)
    await probe('ssh', ['-V'], 'OpenSSH client tools (ssh, ssh-keygen and sftp)')
}

export async function withSftpFixture (run, signal) {
    await assertFixturePrerequisites(signal)
    const directory = await mkdtemp(join(tmpdir(), 'tabby-sftp-'))
    const name = `tabby-sftp-${randomUUID()}`
    const image = `${name}:fixture`
    let cleanupError
    let primaryError
    try {
        const keyPath = join(directory, 'client_key')
        const knownHosts = join(directory, 'known_hosts')
        const buildContext = join(directory, 'image')
        const authorized = join(directory, 'authorized_keys')
        await mkdir(buildContext)
        await writeFile(join(buildContext, 'Dockerfile'), dockerfile)
        try {
            await exec('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath], { timeout: 10_000, signal })
        } catch (error) {
            signal.throwIfAborted()
            throw new Error(`SFTP fixture could not generate a temporary key; check OpenSSH ssh-keygen: ${error.code ?? 'failed'}`)
        }
        await chmod(keyPath, 0o600)
        await copyFile(`${keyPath}.pub`, authorized)
        await chmod(authorized, 0o644)

        try {
            await exec('docker', ['build', '--tag', image, buildContext], { timeout: 180_000, signal })
        } catch (error) {
            signal.throwIfAborted()
            throw new Error(`SFTP fixture could not build the OpenSSH image: ${error.stderr?.trim() || error.code || 'failed'}`)
        }
        // Bounded commands are allowed to finish before cleanup on a signal, so Docker
        // cannot finish creating a container *after* the finally block removed it.
        signal.throwIfAborted()
        await exec('docker', [
            'run', '--detach', '--name', name, '--publish', `${host}::${portInContainer}`,
            '--mount', `type=bind,source=${authorized},target=/tmp/authorized_keys,readonly`,
            image, '/bin/sh', '-ec', daemon,
        ], { timeout: 30_000 })
        signal.throwIfAborted()
        const { stdout: binding } = await exec('docker', ['port', name, `${portInContainer}/tcp`], { timeout: 10_000, signal })
        const port = /^127\.0\.0\.1:(\d+)$/.exec(binding.trim())?.[1]
        if (!port) {
            throw new Error('SFTP fixture did not bind exclusively to IPv4 loopback')
        }

        const deadline = Date.now() + 15_000
        let publicKey
        let ready = false
        while (Date.now() < deadline) {
            signal.throwIfAborted()
            try {
                const { stdout } = await exec('docker', ['exec', name, 'ssh-keygen', '-y', '-f', '/run/sshd/host_key'], { timeout: 3_000, signal })
                publicKey = /^ssh-ed25519 ([A-Za-z0-9+/=]+)(?:\s|$)/.exec(stdout)?.[1]
                if (!publicKey) {
                    throw new Error('SFTP fixture host key was not Ed25519')
                }
                await writeFile(knownHosts, `[${host}]:${port} ssh-ed25519 ${publicKey}\n`, { mode: 0o600 })
                await exec('sftp', [
                    '-F', '/dev/null', '-b', '/dev/null', '-P', port, '-i', keyPath,
                    '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-o', 'StrictHostKeyChecking=yes',
                    '-o', `UserKnownHostsFile=${knownHosts}`, '-o', 'GlobalKnownHostsFile=/dev/null',
                    '-o', 'ConnectTimeout=2', `${user}@${host}`,
                ], { timeout: 3_000, signal })
                ready = true
                break
            } catch (error) {
                if (error.code === 'ENOENT') {
                    throw new Error('SFTP fixture requires the OpenSSH sftp client')
                }
                await delay(250, undefined, { signal })
            }
        }
        if (!ready) {
            const { stderr } = await exec('docker', ['logs', '--tail', '10', name], { timeout: 5_000, signal })
            throw new Error(`OpenSSH fixture failed the local key-authenticated SFTP readiness check${stderr ? `: ${stderr.trim()}` : ''}`)
        }

        const updateFile = (file, text) => exec('docker', [
            'exec', '--user', user, name, '/bin/sh', '-c', 'printf "%s\\n" "$1" > "$2"', '--', text, `${root}/${file}`,
        ], { timeout: 5_000, signal })
        await run({ directory, updateFile, env: {
            TABBY_SFTP_FIXTURE_HOST: host,
            TABBY_SFTP_FIXTURE_PORT: port,
            TABBY_SFTP_FIXTURE_USER: user,
            TABBY_SFTP_FIXTURE_KEY_PATH: keyPath,
            TABBY_SFTP_FIXTURE_HOST_KEY: publicKey,
            TABBY_SFTP_FIXTURE_ROOT: root,
        } })
    } catch (error) {
        primaryError = error
        throw error
    } finally {
        // Try all cleanup steps even if the test, interrupt, or an earlier step failed.
        for (const args of [['rm', '-f', name], ['image', 'rm', image]]) {
            try {
                await exec('docker', args, { timeout: 20_000 })
            } catch (error) {
                if (!/No such (container|image)/i.test(error.stderr ?? '')) {
                    cleanupError ??= new Error(`SFTP fixture Docker cleanup failed for ${name}; clean it up with Docker: ${error.code ?? 'failed'}`)
                }
            }
        }
        try {
            await rm(directory, { recursive: true, force: true })
        } catch (error) {
            cleanupError ??= error
        }
        if (cleanupError) {
            if (primaryError) {
                console.error(`Secondary SFTP fixture cleanup failure for ${name}`, cleanupError)
            } else {
                throw cleanupError
            }
        }
    }
}

export function runInterruptible (run) {
    const controller = new AbortController()
    const interrupt = signal => controller.abort(new Error(`SFTP runner interrupted by ${signal}`))
    process.on('SIGINT', interrupt)
    process.on('SIGTERM', interrupt)
    return (async () => {
        try {
            await run(controller.signal)
            controller.signal.throwIfAborted()
        } catch (error) {
            console.error(error.message)
            process.exitCode = 1
        } finally {
            process.off('SIGINT', interrupt)
            process.off('SIGTERM', interrupt)
        }
    })()
}

export async function runChild (command, args, options, signal) {
    signal.throwIfAborted()
    await new Promise((resolve, reject) => {
        // Wait for close even after abort, so the child cannot use a removed fixture.
        const child = spawn(command, args, { stdio: 'inherit', ...options, signal })
        let error
        let killTimer
        const kill = () => { killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000) }
        signal.addEventListener('abort', kill, { once: true })
        child.once('error', value => { error = value })
        child.once('close', (code, killedBy) => {
            signal.removeEventListener('abort', kill)
            clearTimeout(killTimer)
            if (signal.aborted || error || code !== 0) {
                reject(signal.reason ?? error ?? new Error(`${command} failed (${killedBy ?? `exit ${code}`})`))
            } else {
                resolve()
            }
        })
    })
}
