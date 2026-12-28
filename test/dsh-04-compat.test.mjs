import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  inject as hostInject,
  apply as hostApply,
  dispatch,
} from '../lib/index.js'

function makeRt(ctx) {
  return {
    ctx,
    state: {
      version: 1,
      manualKey: null,
      opencodeManualKey: null,
      opencodeDisabled: false,
      visibility: { ollama: true, opencode: true },
      lastSnapshot: null,
      lastSnapshotAt: null,
    },
    tokenCache: new Map(),
    snapshotCache: null,
    inflight: null,
    lastCollectAt: 0,
    scanFailures: new Map(),
    ledger: { known: new Map(), retired: new Map() },
    ledgerDirty: false,
    rateLimitedUntil: 0,
    cacheDirty: false,
    warm: { running: false, cancelled: false, plan: null, disposers: new Set(), yieldFinish: null },
  }
}

const here = dirname(fileURLToPath(import.meta.url))
const repoRoot = join(here, '..')

function loadClientBundle() {
  const source = readFileSync(join(repoRoot, 'lib', 'client.js'), 'utf8')
  let registration = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(reg) {
          registration = reg
        },
      },
      setInterval,
      clearInterval,
      setTimeout,
      clearTimeout,
    },
    console,
    Date,
    Math,
    JSON,
    Intl,
    Promise,
    Set,
    Map,
    Number,
    String,
    Array,
    Object,
    RegExp,
    Error,
    TypeError,
    Symbol,
    isFinite,
    isNaN,
    parseFloat,
    parseInt,
  }
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })
  assert.ok(registration && typeof registration.factory === 'function')
  const fakeReact = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
    useRef: (init) => ({ current: init }),
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
  return registration.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error('unexpected require: ' + name)
  })
}

test('v0.9.6 DSH 0.4 兼容：Host 不硬依赖 timer，可在仅提供 std:timer 的上下文零告警激活并清理', () => {
  assert.equal(Array.isArray(hostInject), true)
  assert.equal(hostInject.includes('webServer'), true, 'Host 仍应声明 webServer 依赖')
  assert.equal(hostInject.includes('timer'), false, 'host must not hard-depend on timer')

  const originalDshHome = process.env.DSH_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'osta-dsh04-host-'))
  process.env.DSH_HOME = tempHome
  const disposers = []
  const routes = []
  const intervals = []
  const timeouts = []
  let intervalDisposed = 0
  let timeoutDisposed = 0
  let routeDisposed = 0

  try {
    const stdTimer = {
      interval(fn, ms) {
        intervals.push({ fn, ms })
        return () => {
          intervalDisposed += 1
        }
      },
      timeout(fn, ms) {
        timeouts.push({ fn, ms })
        return () => {
          timeoutDisposed += 1
        }
      },
    }
    const webServer = {
      register(route) {
        routes.push(route)
        return () => {
          routeDisposed += 1
        }
      },
    }
    const fakeCtx04 = {
      webServer,
      get(name) {
        if (name === 'std:timer') return stdTimer
        if (name === 'webServer') return webServer
        return undefined
      },
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') disposers.push(cleanup)
      },
    }

    hostApply(fakeCtx04)

    assert.equal(routes.length, 1, 'registers route')
    assert.equal(routes[0].path, '/ollama-statistical')
    assert.equal(routes[0].kind, 'prefix')
    assert.equal(intervals.length, 1, '后台保活应通过 std:timer.interval 注册')
    assert.equal(timeouts.length, 1, '启动预热应通过 std:timer.timeout 注册')

    for (const d of disposers) d()
    assert.equal(routeDisposed, 1, 'dispose 时应释放路由')
    assert.equal(intervalDisposed, 1, 'interval disposed')
    assert.equal(timeoutDisposed, 1, 'timeout disposed')
  } finally {
    if (originalDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalDshHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('v0.9.6 DSH 0.4 compat: host falls back to native timers and cleans up on dispose', () => {
  const originalDshHome = process.env.DSH_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'osta-dsh04-fallback-'))
  process.env.DSH_HOME = tempHome
  const disposers = []
  const routes = []
  try {
    const fakeCtxBare = {
      webServer: {
        register(route) {
          routes.push(route)
          return () => {}
        },
      },
      get() {
        return undefined
      },
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') disposers.push(cleanup)
      },
    }
    assert.doesNotThrow(() => hostApply(fakeCtxBare))
    assert.equal(routes.length, 1)
    assert.equal(disposers.length, 4, 'route + interval + warmup + warm cleanup')
    for (const d of disposers) d()
  } finally {
    if (originalDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalDshHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('v0.9.6 DSH 0.4 兼容：clear-key mode=disable 优先调用 credentials.unset(ref) 而非 deleteRecord', async () => {
  const originalDshHome = process.env.DSH_HOME
  const tempHome = mkdtempSync(join(tmpdir(), 'osta-dsh04-cred-'))
  process.env.DSH_HOME = tempHome
  const unsetCalls = []
  const deleteRecordCalls = []
  try {
    const rt = makeRt({
      get(name) {
        if (name === 'credentials') {
          return {
            async unset(ref) {
              unsetCalls.push(ref)
            },
            async deleteRecord(key) {
              deleteRecordCalls.push(key)
              throw new TypeError('credential key must be "<scope>/<id>"')
            },
          }
        }
        return undefined
      },
    })
    const res = await dispatch(rt, 'clear-key', { provider: 'opencode', mode: 'disable' })
    assert.equal(res.ok, true)
    assert.equal(res.value.disabled, true)
    assert.deepEqual(unsetCalls, ['OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY'])
    assert.deepEqual(deleteRecordCalls, [], '存在 unset 时不应把 CredentialRef 传给 deleteRecord')
  } finally {
    if (originalDshHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalDshHome
    rmSync(tempHome, { recursive: true, force: true })
  }
})

test('v0.9.6 DSH 0.4 compat: client/package.json drop timer and honor locale disposer', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'))
  assert.equal(Array.isArray(pkg.dsh?.client?.inject), true)
  assert.equal(pkg.dsh.client.inject.includes('timer'), false, 'package.json dsh.client.inject 不得包含 timer')
  assert.deepEqual(pkg.dsh.client.inject, ['slots', 'connection', 'locale'])
  assert.equal(pkg.dsh?.compatibility?.dshReleases?.['0.4.0-rc.1'], 'compatible')

  const client = loadClientBundle()
  assert.equal(client.inject.includes('timer'), false, 'client exports.inject 不得包含 timer')
  assert.deepEqual(Array.from(client.inject), ['slots', 'connection', 'locale'])

  let dictDisposed = 0
  const effects = []
  const slotNames = []
  const fakeCtx04 = {
    get(name) {
      if (name === 'slots') {
        return {
          inject(slotName, fn) {
            slotNames.push(slotName)
            return fn()
          },
          register() {
            return () => {}
          },
        }
      }
      if (name === 'connection') {
        return { rpc: { call: async () => ({ ok: true, value: {} }) } }
      }
      if (name === 'locale') {
        return {
          getLocale: () => ({ active: 'zh', locales: [], revision: 0 }),
          register(_ns, _dicts) {
            return () => {
              dictDisposed += 1
            }
          },
          bind: () => (k) => k,
        }
      }
      if (name === 'std:timer') {
        return {
          interval: () => () => {},
          timeout: () => () => {},
        }
      }
      return undefined
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effects.push(cleanup)
    },
  }

  client.apply(fakeCtx04)
  assert.deepEqual(slotNames, ['sidebar.panellist', 'main', 'sidebar.footer.action'])
  for (const cleanup of effects) cleanup()
  assert.equal(dictDisposed, 1, 'locale disposer called on unload')
})
