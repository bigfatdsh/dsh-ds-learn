import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { LearnStore } from '../src/host/store.ts'
import { LearnService } from '../src/host/service.ts'
import { makeWorkspaceBridge } from '../src/host/index.ts'

function makeHarness(bridge) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-learn-workspace-'))
  const store = new LearnStore(path.join(dir, 'learn.sqlite'))
  const space = store.ensureDefaultSpace()
  const ctx = { get: () => undefined, logger: { warn() {} } }
  const service = new LearnService(ctx, store, dir, bridge)
  return {
    dir, store, space, service, ctx,
    cleanup: () => { try { store.close() } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }) },
  }
}

const OPTIONS = [
  { id: 'ws-2', title: '乙工作区', path: '/tmp/ws-2' },
  { id: 'ws-1', title: '甲工作区', path: '/tmp/ws-1' },
]

function fakeBridge(overrides = {}) {
  const calls = { ensure: 0, list: 0, find: 0, rename: 0 }
  return {
    calls,
    bridge: {
      ensure: async () => { calls.ensure += 1; return overrides.ensure ? overrides.ensure() : null },
      list: async () => { calls.list += 1; return overrides.list ? overrides.list() : OPTIONS },
      find: async (id) => { calls.find += 1; return overrides.find ? overrides.find(id) : (OPTIONS.find(item => item.id === id) ?? null) },
      rename: async () => { calls.rename += 1 },
    },
  }
}

test('makeWorkspaceBridge is created eagerly but resolves workspaceRegistry lazily on later calls', async () => {
  const h = makeHarness()
  try {
    let registry
    let registryAvailable = false
    const dir = h.dir
    const options = new Map()
    registry = {
      async resolveByPath(workspacePath) {
        return [...options.values()].find(item => item.path === workspacePath)
      },
      async create(workspacePath, title) {
        const workspace = {
          id: 'ws-lazy', title, path: workspacePath,
          async setTitle(next) { this.title = next },
        }
        options.set(workspace.id, workspace)
        return workspace
      },
      async list() { return [...options.values()] },
      async get(id) { return options.get(id) },
    }
    const ctx = {
      logger: { warn() {} },
      get(name) { return registryAvailable && name === 'workspaceRegistry' ? registry : undefined },
    }
    const bridge = makeWorkspaceBridge(ctx, dir)
    assert.ok(bridge, 'bridge is returned even before workspaceRegistry is available')
    const service = new LearnService(ctx, h.store, dir, bridge)
    const unbound = await service.dispatch('spaces.workspaceStatus', { spaceId: h.space.id })
    assert.equal(unbound.state, 'registry_unavailable')
    assert.equal(unbound.linked, false)
    await assert.rejects(() => service.dispatch('spaces.workspaceOptions', { spaceId: h.space.id }), error => error.code === 'WORKSPACE_UNAVAILABLE')
    registryAvailable = true
    const bound = await service.dispatch('spaces.workspaceStatus', { spaceId: h.space.id })
    // The registry is available now; the bridge must lazily create and bind a dedicated workspace.
    assert.equal(bound.state, 'linked')
    assert.equal(bound.linked, true)
    assert.equal(bound.workspaceId, 'ws-lazy')
    assert.match(bound.title, /^DS Learn · /)
    assert.equal(bound.path, path.join(dir, 'workspaces', h.space.id))
    assert.equal(h.store.getSpace(h.space.id).workspaceId, 'ws-lazy')
    const listed = await service.dispatch('spaces.workspaceOptions', { spaceId: h.space.id })
    assert.deepEqual(listed.map(item => item.id), ['ws-lazy'])
    const ensured = await service.dispatch('spaces.ensureWorkspace', { id: h.space.id })
    assert.equal(ensured.workspaceId, 'ws-lazy')
  } finally {
    h.cleanup()
  }
})

test('workspaceStatus reports linked, unlinked, missing and registry_unavailable without treating unknown errors as linked', async () => {
  {
    const h = makeHarness()
    try {
      const linked = fakeBridge({ ensure: () => 'ws-1', find: id => id === 'ws-1' ? OPTIONS[1] : null })
      h.service.setBridge(linked.bridge)
      h.store.updateSpace(h.space.id, { workspaceId: 'ws-1' })
      const status = await h.service.dispatch('spaces.workspaceStatus', { spaceId: h.space.id })
      assert.deepEqual(status, { state: 'linked', linked: true, workspaceId: 'ws-1', title: '甲工作区', path: '/tmp/ws-1' })
      assert.equal(linked.calls.ensure, 0, 'a manually linked workspace is verified and not replaced by a dedicated one')
      const options = await h.service.dispatch('spaces.workspaceOptions', { spaceId: h.space.id })
      assert.deepEqual(options.map(item => item.id), ['ws-2', 'ws-1'].sort((a, b) => {
        const ta = OPTIONS.find(item => item.id === a).title
        const tb = OPTIONS.find(item => item.id === b).title
        return ta.localeCompare(tb, 'zh-CN')
      }))
    } finally { h.cleanup() }
  }
  {
    const h = makeHarness()
    try {
      const unlinked = fakeBridge({ ensure: () => null, list: () => [] })
      h.service.setBridge(unlinked.bridge)
      const status = await h.service.dispatch('spaces.workspaceStatus', { spaceId: h.space.id })
      assert.equal(status.state, 'unlinked')
      assert.equal(status.linked, false)
      assert.match(String(status.message), /未绑定|创建|工作区/)
      assert.ok(h.service.workspaceErrors.has(h.space.id))
      await assert.rejects(() => h.service.dispatch('spaces.ensureWorkspace', { id: h.space.id }), error => error.code === 'WORKSPACE_UNAVAILABLE' && /工作区/.test(error.message))
      const boot = await h.service.bootstrap()
      assert.ok(boot.spaces.some(space => space.id === h.space.id))
    } finally { h.cleanup() }
  }
  {
    const h = makeHarness()
    try {
      const missing = fakeBridge({ ensure: () => null, find: () => null, list: () => [] })
      h.service.setBridge(missing.bridge)
      h.store.updateSpace(h.space.id, { workspaceId: 'ws-stale' })
      const status = await h.service.dispatch('spaces.workspaceStatus', { spaceId: h.space.id })
      assert.equal(status.state, 'missing')
      assert.equal(status.linked, false)
      assert.equal(status.workspaceId, 'ws-stale')
      assert.match(String(status.message), /不存在|未绑定|创建/)
    } finally { h.cleanup() }
  }
  {
    const h = makeHarness()
    try {
      // No bridge is the same unavailable state as a registry that disappears.
      const status = await h.service.dispatch('spaces.workspaceStatus', { spaceId: h.space.id })
      assert.equal(status.state, 'registry_unavailable')
      assert.equal(status.linked, false)
      assert.match(String(status.message), /工作区服务|未就绪/)
      await assert.rejects(() => h.service.dispatch('spaces.workspaceOptions', { spaceId: h.space.id }), error => error.code === 'WORKSPACE_UNAVAILABLE')
    } finally { h.cleanup() }
  }
})

test('attachWorkspace validates registry/duplicates, writes audit, persists binding and keeps other spaces unchanged', async () => {
  const h = makeHarness()
  try {
    const other = h.store.createSpace({ name: '另一个学习区' })
    const fake = fakeBridge({ ensure: () => 'ws-dedicated' })
    h.service.setBridge(fake.bridge)
    const beforeOther = h.store.getSpace(other.id)

    const attached = await h.service.dispatch('spaces.attachWorkspace', { spaceId: h.space.id, workspaceId: 'ws-2' })
    assert.deepEqual(attached, { state: 'linked', linked: true, workspaceId: 'ws-2', title: '乙工作区', path: '/tmp/ws-2' })
    assert.equal(h.store.getSpace(h.space.id).workspaceId, 'ws-2')
    assert.equal(fake.calls.ensure, 0, 'attaching an existing workspace must not create/replace a dedicated workspace')
    const audit = h.store.db.prepare("SELECT diff FROM audit WHERE space_id=? AND kind='space.workspace.attach' ORDER BY at DESC LIMIT 1").get(h.space.id)
    const diff = JSON.parse(audit.diff)
    assert.equal(diff.old, '')
    assert.equal(diff.new, 'ws-2')
    assert.equal(diff.workspaceId, 'ws-2')
    assert.equal(diff.title, '乙工作区')
    assert.equal(h.store.getSpace(other.id).workspaceId, beforeOther.workspaceId)
    await assert.rejects(
      () => h.service.dispatch('spaces.attachWorkspace', { spaceId: other.id, workspaceId: 'ws-2' }),
      error => error.code === 'WORKSPACE_ALREADY_BOUND' && /已绑定/.test(error.message),
    )
    assert.equal(h.store.getSpace(other.id).workspaceId, beforeOther.workspaceId)
    await assert.rejects(
      () => h.service.dispatch('spaces.attachWorkspace', { spaceId: other.id, workspaceId: 'ws-missing' }),
      error => error.code === 'WORKSPACE_NOT_FOUND',
    )
    await assert.rejects(
      () => h.service.dispatch('spaces.attachWorkspace', { spaceId: other.id, workspaceId: '   ' }),
      error => error.code === 'BAD_REQUEST',
    )
    assert.equal(h.store.getSpace(other.id).workspaceId, undefined)
    const status = await h.service.dispatch('spaces.workspaceStatus', { spaceId: h.space.id })
    assert.equal(status.state, 'linked')
    assert.equal(status.workspaceId, 'ws-2')
    const options = await h.service.dispatch('spaces.workspaceOptions', { spaceId: h.space.id })
    assert.equal(options.length, 2)
    assert.equal(options.every(item => item.id && item.title), true)
  } finally {
    h.cleanup()
  }
})

test('attachWorkspace and workspaceOptions reject when the workspace bridge/registry is unavailable', async () => {
  const h = makeHarness()
  try {
    const before = h.store.getSpace(h.space.id)
    await assert.rejects(
      () => h.service.dispatch('spaces.attachWorkspace', { spaceId: h.space.id, workspaceId: 'ws-1' }),
      error => error.code === 'WORKSPACE_UNAVAILABLE',
    )
    assert.equal(h.store.getSpace(h.space.id).workspaceId, before.workspaceId)
    await assert.rejects(
      () => h.service.dispatch('spaces.workspaceOptions', { spaceId: h.space.id }),
      error => error.code === 'WORKSPACE_UNAVAILABLE',
    )
    const unavailable = fakeBridge({ list: () => null })
    unavailable.bridge.find = undefined
    h.service.setBridge(unavailable.bridge)
    await assert.rejects(
      () => h.service.dispatch('spaces.workspaceOptions', { spaceId: h.space.id }),
      error => error.code === 'WORKSPACE_UNAVAILABLE',
    )
    await assert.rejects(
      () => h.service.dispatch('spaces.attachWorkspace', { spaceId: h.space.id, workspaceId: 'ws-1' }),
      error => error.code === 'WORKSPACE_UNAVAILABLE',
    )
    const status = await h.service.dispatch('spaces.workspaceStatus', { spaceId: h.space.id })
    assert.equal(status.state, 'registry_unavailable')
  } finally {
    h.cleanup()
  }
})

test('manual attachWorkspace wins over an in-flight auto ensure and keeps linked ws-2', async () => {
  const h = makeHarness()
  try {
    let release = () => {}
    let reachedResolve
    const reached = new Promise(resolve => { reachedResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    h.service.setBridge({
      async ensure() {
        reachedResolve()
        await gate
        return 'ws-lazy'
      },
      async list() { return OPTIONS },
      async find(id) { return OPTIONS.find(item => item.id === id) ?? null },
    })
    const ensuring = h.service.dispatch('spaces.ensureWorkspace', { id: h.space.id })
    await reached
    const attached = await h.service.dispatch('spaces.attachWorkspace', { spaceId: h.space.id, workspaceId: 'ws-2' })
    assert.equal(attached.state, 'linked')
    assert.equal(attached.workspaceId, 'ws-2')
    release()
    const ensured = await ensuring
    assert.equal(ensured.workspaceId, 'ws-2', 'late auto ensure must not overwrite the user-selected workspace')
    assert.equal(h.store.getSpace(h.space.id).workspaceId, 'ws-2')
    const status = await h.service.dispatch('spaces.workspaceStatus', { spaceId: h.space.id })
    assert.equal(status.state, 'linked')
    assert.equal(status.workspaceId, 'ws-2')
    assert.equal(status.title, '乙工作区')
  } finally {
    h.cleanup()
  }
})

test('a stale missing workspace is auto-repaired while an attached valid binding is preserved', async () => {
  const h = makeHarness()
  try {
    const repaired = { id: 'ws-repaired', title: '修复工作区', path: '/tmp/ws-repaired' }
    h.service.setBridge({
      ensure: async () => 'ws-repaired',
      list: async () => [...OPTIONS, repaired],
      find: async id => id === repaired.id ? repaired : (OPTIONS.find(item => item.id === id) ?? null),
    })
    h.store.updateSpace(h.space.id, { workspaceId: 'ws-stale' })
    const status = await h.service.dispatch('spaces.workspaceStatus', { spaceId: h.space.id })
    assert.equal(status.state, 'linked')
    assert.equal(status.workspaceId, 'ws-repaired')
    assert.equal(status.title, '修复工作区')
    assert.equal(h.store.getSpace(h.space.id).workspaceId, 'ws-repaired')
  } finally {
    h.cleanup()
  }
})

test('concurrent ensure calls for the same unbound space do not repeatedly overwrite the first binding', async () => {
  const h = makeHarness()
  try {
    let calls = 0
    const gates = []
    const reached = []
    const bridge = {
      async ensure() {
        const index = ++calls
        let release
        const wait = new Promise(resolve => { release = resolve })
        let mark
        const seen = new Promise(resolve => { mark = resolve })
        gates[index] = { release, wait }
        reached[index] = seen
        mark()
        await wait
        return `ws-${index}`
      },
      async list() { return [{ id: 'ws-1', title: '一' }, { id: 'ws-2', title: '二' }] },
      async find(id) { return id === 'ws-1' || id === 'ws-2' ? { id, title: id === 'ws-1' ? '一' : '二' } : null },
    }
    h.service.setBridge(bridge)
    const first = h.service.dispatch('spaces.ensureWorkspace', { id: h.space.id })
    await reached[1]
    const second = h.service.dispatch('spaces.ensureWorkspace', { id: h.space.id })
    await reached[2]
    gates[1].release()
    const firstResult = await first
    assert.equal(firstResult.workspaceId, 'ws-1')
    gates[2].release()
    const secondResult = await second
    assert.equal(secondResult.workspaceId, 'ws-1')
    assert.equal(calls, 2)
    assert.equal(h.store.getSpace(h.space.id).workspaceId, 'ws-1')
  } finally {
    h.cleanup()
  }
})

test('workspaceOptions deduplicates repeated registry ids keeping the first entry and title order', async () => {
  const h = makeHarness()
  try {
    const fake = fakeBridge({
      list: () => [
        { id: 'ws-2', title: '乙工作区', path: '/tmp/ws-2' },
        { id: 'ws-1', title: '甲工作区', path: '/tmp/ws-1' },
        { id: 'ws-1', title: '重复的甲', path: '/tmp/ws-1-dup' },
        { id: 'ws-2', title: '重复的乙', path: '/tmp/ws-2-dup' },
      ],
    })
    h.service.setBridge(fake.bridge)
    const options = await h.service.dispatch('spaces.workspaceOptions', { spaceId: h.space.id })
    assert.deepEqual(options, [
      { id: 'ws-2', title: '乙工作区', path: '/tmp/ws-2' },
      { id: 'ws-1', title: '甲工作区', path: '/tmp/ws-1' },
    ].sort((a, b) => a.title.localeCompare(b.title, 'zh-CN')))
  } finally {
    h.cleanup()
  }
})
