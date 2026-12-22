import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import * as yaml from 'js-yaml'
import { Subject } from 'rxjs'
import ts from 'typescript'

const decorator = () => () => {}
const translate = { instant: text => text }
const modules = {
    '@angular/core': {
        Component: decorator, Inject: decorator, Injectable: decorator, Input: decorator, HostBinding: decorator,
        SecurityContext: { HTML: 'HTML' },
    },
    '@biesbjerg/ngx-translate-extract-marker': { marker: text => text },
    'js-yaml': yaml,
    'utils-decorators/dist/esm/debounce/debounce': { debounce: decorator },
    'tabby-core': {
        BaseTabComponent: class {
            setTitle () {}
            subscribeUntilDestroyed (observable, callback) { observable.subscribe(callback) }
        },
        Platform: { macOS: 'macOS' },
        LocaleService: { allLanguages: [] },
        TabRecoveryProvider: class {},
    },
    '../api': { SettingsTabProvider: class {} },
    './releaseNotesTab.component': {},
    '../../node_modules/marked/lib/marked.esm.js': { marked: text => text },
}

function loadComponent (name, fetch) {
    const source = readFileSync(new URL(`../src/components/${name}.component.ts`, import.meta.url), 'utf8')
    const { outputText } = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS, experimentalDecorators: true },
    })
    const exports = {}
    compileFunction(outputText, ['exports', 'require', 'fetch'])(exports, id => modules[id], fetch)
    return exports
}

const { SettingsTabComponent } = loadComponent('settingsTab')
const draft = 'name: "new"\nversion: 7\n'

function settingsFixture () {
    let raw = 'name: old\nversion: 8\n'
    const changed$ = new Subject()
    const write = Promise.withResolvers()
    const config = {
        changed$,
        enabledServices: () => [],
        getDefaults: () => ({}),
        readRaw: () => raw,
        writeRaw (text) {
            raw = yaml.dump(yaml.load(text))
            return write.promise
        },
    }
    const tab = new SettingsTabComponent(config, {}, {}, {}, {}, {}, {}, {}, [], translate, {})
    tab.configFile = draft
    // ConfigService 在保存后通知一次，重载并迁移完成后再通知一次，然后 writeRaw 才结束。
    return {
        tab,
        saved: () => changed$.next(),
        reloaded () {
            raw = yaml.dump({ ...yaml.load(raw), version: 8 })
            changed$.next()
            write.resolve()
        },
        fail: write.reject,
    }
}

test('跨窗口交接等待配置写入完成后再获取已保存的基准', async () => {
    const { tab, saved, reloaded } = settingsFixture()
    const saving = tab.saveConfigFile()
    const moving = tab.getHandoffToken()
    saved()
    reloaded()
    await saving
    assert.equal(tab.configFile, 'name: new\nversion: 8\n')
    assert.equal((await moving).configFile, undefined)
    assert.equal((await tab.getHandoffToken()).configFile, undefined)
})

for (const stage of ['写入', '重载']) {
    test(`${stage}失败后编辑器和跨窗口草稿都保留原文`, async () => {
        const { tab, saved, fail } = settingsFixture()
        const saving = tab.saveConfigFile()
        if (stage === '重载') {
            saved()
        }
        const moving = tab.getHandoffToken()
        const error = new Error(`${stage}失败`)
        fail(error)
        await assert.rejects(saving, error)
        assert.equal(tab.configFile, draft)
        assert.equal((await moving).configFile, draft)
        assert.equal((await tab.getHandoffToken()).configFile, draft)
    })
}

test('保存过程中继续编辑，即使新输入恰好与中间序列化结果相同也不被重载覆盖', async () => {
    const { tab, saved, reloaded } = settingsFixture()
    const saving = tab.saveConfigFile()
    saved()
    tab.configFile = 'name: new\nversion: 7\n'
    const moving = tab.getHandoffToken()
    reloaded()
    await saving
    assert.equal(tab.configFile, 'name: new\nversion: 7\n')
    assert.equal((await moving).configFile, tab.configFile)
    assert.equal((await tab.getHandoffToken()).configFile, tab.configFile)
})

test('保存未结束时改回旧值，跨窗口仍传递当前编辑内容', async () => {
    const { tab, saved, reloaded } = settingsFixture()
    const saving = tab.saveConfigFile()
    saved()
    tab.configFile = 'name: old\nversion: 8\n'
    const moving = tab.getHandoffToken()
    reloaded()
    await saving
    assert.equal((await moving).configFile, 'name: old\nversion: 8\n')
    assert.equal((await tab.getHandoffToken()).configFile, (await moving).configFile)
})

test('跨窗口交接等待多次串行写入并保留后续编辑', async () => {
    const { tab } = settingsFixture()
    let raw = tab.config.readRaw()
    const writes = []
    tab.config.readRaw = () => raw
    tab.config.writeRaw = text => {
        const deferred = Promise.withResolvers()
        writes.push({
            text,
            resolve () {
                raw = yaml.dump(yaml.load(text))
                deferred.resolve()
            },
        })
        return deferred.promise
    }

    const firstDraft = 'name: first\nversion: 8\n'
    const secondDraft = 'name: second\nversion: 8\n'
    const laterEdit = 'name: later edit\nversion: 8\n'
    tab.configFile = firstDraft
    const first = tab.saveConfigFile()
    tab.configFile = secondDraft
    const second = tab.saveConfigFile()
    const moving = tab.getHandoffToken()
    assert.deepEqual(writes.map(write => write.text), [firstDraft])
    writes[0].resolve()
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(writes.map(write => write.text), [firstDraft, secondDraft])
    tab.configFile = laterEdit
    writes[1].resolve()
    await Promise.all([first, second])
    assert.equal((await moving).configFile, laterEdit)
})

function releaseNotesFixture (fetch) {
    const { ReleaseNotesComponent } = loadComponent('releaseNotesTab', fetch)
    return new ReleaseNotesComponent(translate, {}, { sanitize: (_, value) => value }, { nativeElement: { scrollTop: 0 } })
}

const response = { json: async () => [{ name: 'release', tag_name: 'v1', body: 'notes', created_at: '2026-01-01' }] }

test('更新日志同页并发请求只获取和追加一次', async () => {
    const request = Promise.withResolvers()
    let requests = 0
    const tab = releaseNotesFixture(() => {
        requests++
        return request.promise
    })
    const first = tab.loadReleases(1)
    const second = tab.loadReleases(1)
    request.resolve(response)
    await Promise.all([first, second])
    assert.equal(requests, 1)
    assert.equal(tab.lastPage, 1)
    assert.deepEqual(tab.releases.map(r => r.version), ['v1'])
})

test('更新日志请求失败不推进页码，同页可以重试', async () => {
    let attempts = 0
    const tab = releaseNotesFixture(async () => {
        if (++attempts === 1) {
            throw new Error('请求失败')
        }
        return response
    })
    await assert.rejects(tab.loadReleases(1), /请求失败/)
    assert.equal(tab.lastPage, 0)
    await tab.loadReleases(1)
    assert.equal(tab.lastPage, 1)
    assert.equal(tab.releases.length, 1)
})
