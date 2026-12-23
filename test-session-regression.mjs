// Gates control completion order. No network, credentials, disk writes or sleeps.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { CODES, GeminiWebError } from './src/failure.mjs'
import { SessionManager, SESSION_TTL_MS } from './src/session.mjs'
import { createSiteClient } from './src/site.mjs'

function gate() {
  let release
  const wait = new Promise((resolve) => { release = resolve })
  return { wait, release }
}

function fixture() {
  const account = { base: 'https://offline.invalid', userToken: 'one', password: 'dummy', carType: 'test' }
  const calls = { read: 0, login: 0, list: 0, profile: 0, enter: [], writes: [], rebuilt: 0 }
  const site = {
    login: async () => [`test=${++calls.login}`],
    listCars: async () => { calls.list++; return [{ carID: 'a', status: 1 }] },
    getProfile: async () => { calls.profile++; return { tier: 'Pro' } },
    enterCar: async (_, cookies, id) => { calls.enter.push(id); return [...cookies, `car=${id}`] },
    pageTokens: async (_, cookies) => ({ tokens: { at: 't', fsid: 's', bl: 'b' }, cookies }),
  }
  const manager = new SessionManager({
    site,
    readAccount: async () => { calls.read++; return { ...account } },
    writeSnapshot: async (snapshot) => { calls.writes.push(snapshot) },
    onRebuild: () => { calls.rebuilt++ },
  })
  return { manager, account, site, calls }
}

function delayPage(site) {
  const slow = gate()
  const page = site.pageTokens
  site.pageTokens = async (...args) => { await slow.wait; return page(...args) }
  return slow.release
}

test('ensure joins a manual selection even during account lookup', async () => {
  const { manager, calls } = fixture()
  await manager.ensure()
  const switching = manager.selectCar('b')
  const joined = manager.ensure()
  const duplicate = manager.selectCar(' b ')
  const selected = await switching
  assert.equal(await joined, selected)
  assert.equal(await duplicate, selected)
  assert.deepEqual(calls.enter, ['a', 'b'])
  assert.equal(calls.rebuilt, 1)
})

test('selecting the current car supersedes a slow switch', async () => {
  const { manager, site, calls } = fixture()
  const initial = await manager.ensure()
  const release = delayPage(site)
  const first = manager.selectCar('b')
  await nextTurn()
  assert.equal(await manager.selectCar('a'), initial)
  const result = await Promise.race([Promise.allSettled([first]), nextTurn()])
  release()
  await nextTurn()
  assert.equal(result?.[0].reason?.code, CODES.ABORTED)
  assert.equal(manager.current, initial)
  assert.equal(calls.writes.length, 1)
})

test('account change commits the initiating operation and resets failure state', async () => {
  const { manager, account } = fixture()
  await manager.ensure()
  manager.recordServerError('a')
  account.userToken = 'two'
  manager.invalidate('settings changed', undefined, { dropAuth: true })
  const result = await manager.rebuild({ force: true })
  assert.equal(manager.current, result)
  assert.equal(result.userToken, 'two')
  assert.equal(manager.recordServerError('a'), 0)
  account.userToken = 'three'
  const plan = await manager.getPlanInfo()
  assert.equal(manager.planStatus(), plan)
  account.userToken = 'four'
  const selected = await manager.selectCar('b')
  assert.equal(manager.current, selected)
})

test('concurrent callers observe one account change, including the first new plan', async () => {
  const { manager, account, calls } = fixture()
  await manager.ensure()
  account.userToken = 'next'
  manager.invalidate('settings changed', undefined, { dropAuth: true })
  const [plan, cars, session] = await Promise.all([manager.getPlanInfo(), manager.listAvailableCars(), manager.rebuild()])
  assert.equal(manager.planStatus(), plan)
  assert.equal(manager.current, session)
  assert.equal(cars[0].carId, session.carId)
  assert.equal(calls.read, 2)
})

test('a late account read cannot undo invalidation or replace a new account', async () => {
  const { manager, account, calls } = fixture()
  const slow = gate()
  const read = manager.options.readAccount
  manager.options.readAccount = () => slow.wait
  const stale = manager.ensure()
  manager.invalidate('settings changed', undefined, { dropAuth: true })
  manager.options.readAccount = read
  const active = await manager.ensure()
  slow.release({ ...account, userToken: 'old' })
  await assert.rejects(stale, { code: CODES.ABORTED })
  assert.equal(manager.current, active)
  assert.equal(calls.login, 1)
})

test('a stale failure cannot clear a newer session or start more work', async () => {
  const { manager, site, calls } = fixture()
  const initial = await manager.ensure()
  const slow = gate()
  const enter = site.enterCar
  site.enterCar = async () => { await slow.wait; throw new GeminiWebError('old', CODES.AUTH) }
  manager.invalidate('refresh', initial)
  const stale = manager.ensure()
  await nextTurn()
  manager.invalidate('reset', undefined, { dropAuth: true })
  site.enterCar = enter
  const active = await manager.ensure()
  slow.release()
  await assert.rejects(stale, { code: CODES.ABORTED })
  assert.equal(manager.current, active)
  assert.equal(calls.login, 2)
})

test('pre-cancelled calls reject even on hot paths and do no work', async () => {
  const { manager, calls } = fixture()
  await manager.ensure()
  const before = structuredClone(calls)
  const reason = new Error('caller stopped')
  const signal = AbortSignal.abort(reason)
  for (const call of [() => manager.ensure(signal), () => manager.getPlanInfo(signal),
    () => manager.listAvailableCars(signal), () => manager.selectCar('a', signal)]) {
    await assert.rejects(call, (error) => error === reason)
  }
  assert.deepEqual(calls, before)
})

test('dispose fences delayed reads even when the provider ignores signals', async () => {
  const { manager, account, calls } = fixture()
  account.snapshot = await manager.ensure()
  const slow = gate()
  manager.options.readAccount = () => slow.wait
  const pending = manager.rebuild()
  manager.dispose()
  const result = await Promise.race([Promise.allSettled([pending]), nextTurn()])
  slow.release(account)
  await nextTurn()
  assert.match(result?.[0].reason?.message ?? '', /disposed/)
  await assert.rejects(manager.getPlanInfo(), /disposed/)
  await assert.rejects(manager.listAvailableCars(), /disposed/)
  await assert.rejects(manager.selectCar('b'), /disposed/)
  assert.equal(manager.accountKey, undefined)
  assert.equal(manager.authCookies, undefined)
  assert.equal(calls.enter.length, 1)
})

test('a cancelled switch cannot publish a late success', async () => {
  const { manager, site, calls } = fixture()
  const initial = await manager.ensure()
  const release = delayPage(site)
  const caller = new AbortController()
  const pending = manager.selectCar('b', caller.signal)
  const joined = manager.ensure()
  await nextTurn()
  caller.abort()
  const settled = Promise.allSettled([pending, joined, manager.ensure()])
  const result = await Promise.race([settled, nextTurn()])
  release()
  await nextTurn()
  assert.equal(result?.[0].reason?.name, 'AbortError')
  assert.equal(result[1].value, initial)
  assert.equal(result[2].value, initial)
  assert.equal(manager.current, initial)
  assert.equal(calls.writes.length, 1)
})

test('one cancelled selector leaves the other selector in control', async () => {
  const { manager, site, calls } = fixture()
  await manager.ensure()
  const release = delayPage(site)
  const caller = new AbortController()
  const first = manager.selectCar('b', caller.signal)
  const second = manager.selectCar('b')
  await nextTurn()
  caller.abort()
  release()
  await assert.rejects(first, { name: 'AbortError' })
  assert.equal((await second).carId, 'b')
  assert.deepEqual(calls.enter, ['a', 'b'])
})

test('cancelling the first reader preserves the lookup for other waiters', async () => {
  const { manager, account, calls } = fixture()
  const slow = gate()
  manager.options.readAccount = () => { calls.read++; return slow.wait }
  const caller = new AbortController()
  const first = manager.getPlanInfo(caller.signal)
  const second = manager.listAvailableCars()
  caller.abort()
  const result = await Promise.race([Promise.allSettled([first]), nextTurn()])
  const third = manager.getPlanInfo()
  slow.release(account)
  await Promise.all([second, third])
  assert.equal(result?.[0].reason?.name, 'AbortError')
  assert.equal(calls.read, 1)
})

test('concurrent settings reads share work and isolate caller cancellation', async () => {
  const { manager, site, calls } = fixture()
  const slow = gate()
  site.getProfile = async () => { calls.profile++; await slow.wait; return { tier: 'Pro' } }
  const caller = new AbortController()
  const pending = manager.getPlanInfo(caller.signal)
  const others = Promise.all([manager.getPlanInfo(), manager.listAvailableCars(), manager.ensure()])
  await nextTurn()
  caller.abort()
  slow.release()
  await assert.rejects(pending, { name: 'AbortError' })
  const [plan, cars, session] = await others
  assert.equal(manager.planStatus(), plan)
  assert.equal(cars[0].carId, session.carId)
  assert.deepEqual([calls.login, calls.profile, calls.list], [1, 1, 1])
})

test('invalid timestamps and the TTL boundary cannot revive persisted sessions', async (t) => {
  const { manager } = fixture()
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const stored = await manager.ensure()
  for (const at of [now - SESSION_TTL_MS, now + 1, NaN, undefined]) {
    const { manager: fresh, account, calls } = fixture()
    account.snapshot = { ...stored, at }
    assert.equal(fresh.restoreSession(account.snapshot), false)
    await fresh.ensure()
    assert.equal(calls.login, 1)
  }
})

test('crossing the TTL during a slow entry never publishes an expired session', async (t) => {
  const { manager, site, calls } = fixture()
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const release = delayPage(site)
  const pending = manager.ensure()
  await nextTurn()
  now += SESSION_TTL_MS
  release()
  await assert.rejects(pending, { code: CODES.AUTH })
  assert.equal(manager.current, undefined)
  assert.equal(calls.writes.length, 0)
  assert.equal((await manager.ensure()).at, now)
})

test('a slow snapshot write cannot roll back a later refresh or block ensure', async () => {
  const { manager } = fixture()
  const slow = gate()
  let stored
  manager.options.writeSnapshot = async (snapshot) => {
    if (snapshot.cookies.length === 2) await slow.wait
    stored = snapshot
  }
  const initial = await manager.ensure()
  manager.updateCookies(initial.carId, ['test=new'])
  const latest = await manager.ensure()
  slow.release()
  await nextTurn()
  assert.equal(stored, latest)
})

test('older storage cannot undo a completed selection', async () => {
  const { manager, account, calls } = fixture()
  account.snapshot = await manager.ensure()
  const current = await manager.selectCar('b')
  assert.equal(await manager.rebuild(), current)
  assert.deepEqual(calls.enter, ['a', 'b'])
})

test('a rejected stored snapshot cannot be adopted after a settings read', async () => {
  const { manager, account, calls, site } = fixture()
  account.snapshot = await fixture().manager.ensure()
  site.getProfile = async (_, cookies) => {
    if (cookies === account.snapshot.cookies) throw new GeminiWebError('expired', CODES.AUTH)
    return { tier: 'Pro' }
  }
  await manager.getPlanInfo()
  const session = await manager.ensure()
  assert.notEqual(session.cookies, account.snapshot.cookies)
  assert.deepEqual([calls.login, calls.enter.length], [1, 1])
})

test('a delayed entry cannot publish after its login has been rejected', async () => {
  const { manager, site, calls } = fixture()
  await manager.ensure()
  const previous = manager.authCookies
  const release = delayPage(site)
  const switching = manager.selectCar('b')
  await nextTurn()
  site.getProfile = async (_, cookies) => {
    if (cookies === previous) throw new GeminiWebError('expired', CODES.AUTH)
    return { tier: 'Pro' }
  }
  await manager.getPlanInfo(undefined, { force: true })
  release()
  await assert.rejects(switching, { code: CODES.ABORTED })
  assert.equal(calls.writes.length, 1)
})

test('rollback is limited to the most recent soft invalidation', async () => {
  const { manager } = fixture()
  const old = await manager.ensure()
  const current = await manager.rebuild({ force: true })
  manager.invalidate('switch', current)
  assert.equal(manager.restoreSession(old), false)
  assert.equal(manager.restoreSession(current), true)
  manager.invalidate('revoked', current, { dropAuth: true })
  assert.equal(manager.restoreSession(current), false)
})

test('updateCookies fences same-car late responses and keeps two-argument compatibility', async () => {
  const { manager, calls } = fixture()
  const old = await manager.ensure()
  const current = await manager.rebuild({ force: true })
  assert.equal(old.carId, current.carId)
  assert.equal(manager.updateCookies(old.carId, ['test=late'], old.epoch), undefined)
  assert.equal(manager.current, current)
  assert.equal(calls.writes.length, 2)
  assert.equal(manager.updateCookies(current.carId, ['test=valid'], current.epoch), manager.current.cookies)
  assert.deepEqual(manager.current.cookies, ['test=valid', 'car=a'])
  assert.equal(manager.updateCookies(current.carId, ['test=legacy']), manager.current.cookies)
  assert.deepEqual(manager.current.cookies, ['test=legacy', 'car=a'])
  assert.equal(manager.invalidate('refreshed', current), true)
})

test('an observer of a failed manual selection can still use the live original session', async () => {
  const { manager, site } = fixture()
  const initial = await manager.ensure()
  site.enterCar = async () => { throw new GeminiWebError('chosen car unavailable', CODES.SERVER, { carScoped: true }) }
  const change = manager.selectCar('b')
  const observer = manager.ensure()
  await assert.rejects(change, { code: CODES.SERVER })
  assert.equal(await observer, initial)
  assert.equal(manager.current, initial)
})

test('unscoped HTTP client failures do not trigger a scan of other cars', async () => {
  const { manager, site, calls } = fixture()
  site.listCars = async () => ['a', 'b', 'c'].map(carID => ({ carID, status: 1 }))
  site.enterCar = async (_base, _cookies, car) => {
    calls.enter.push(car)
    throw new GeminiWebError('HTTP 404', CODES.UNKNOWN)
  }
  await assert.rejects(manager.ensure(), { code: CODES.UNKNOWN })
  assert.deepEqual(calls.enter, ['a'])
  assert.equal(manager.deadCars().size, 0)
})

test('concurrent response deltas merge into the latest jar in either order, including queued writes', async () => {
  for (const reverse of [false, true]) {
    const { manager, calls } = fixture()
    const [a, b] = await Promise.all([manager.ensure(), manager.ensure()])
    const slow = gate()
    manager.options.writeSnapshot = async (snapshot) => { await slow.wait; calls.writes.push(snapshot) }
    const deltas = [['test=2'], ['car=b', 'poll=1', 'poll=2']]
    if (reverse) deltas.reverse()
    const first = manager.updateCookies(a.carId, deltas[0], a.epoch)
    const merged = manager.updateCookies(b.carId, deltas[1], b.epoch)
    assert.deepEqual(a.cookies, ['test=1', 'car=a'])
    assert.notEqual(merged, first)
    assert.deepEqual(merged, ['test=2', 'car=b', 'poll=2'])
    assert.equal((await manager.ensure()).cookies, merged)
    slow.release()
    await nextTurn()
    assert.equal(calls.writes.at(-1).cookies, merged)
  }
})

test('ignored cookie updates return undefined without writing or replacing the snapshot', async (t) => {
  const { manager, calls } = fixture()
  const session = await manager.ensure()
  assert.equal(manager.updateCookies('other', ['test=x'], session.epoch), undefined)
  assert.equal(manager.updateCookies('a', [], session.epoch), undefined)
  t.mock.method(Date, 'now', () => session.at + SESSION_TTL_MS)
  assert.equal(manager.updateCookies('a', ['test=x'], session.epoch), undefined)
  assert.equal(manager.current, session)
  assert.deepEqual(calls.writes, [session])
})

test('resetAccount stops a shared login and fences late completion even for the same account', async () => {
  const { manager, site, calls } = fixture()
  const slow = gate()
  const login = site.login
  let oldSignal
  site.login = async (_base, _account, signal) => { oldSignal = signal; calls.login++; return slow.wait }
  const old = Promise.allSettled([manager.ensure(), manager.getPlanInfo(), manager.listAvailableCars()])
  await nextTurn()
  assert.equal(calls.login, 1)
  manager.resetAccount('saved')
  assert.equal(oldSignal.aborted, true)
  const results = await Promise.race([old, nextTurn()])
  assert.deepEqual(results?.map(r => r.reason?.code), Array(3).fill(CODES.ABORTED))
  site.login = login
  const active = await manager.ensure()
  slow.release(['test=stale'])
  await nextTurn()
  assert.equal(manager.current, active)
  assert.deepEqual(manager.authCookies, ['test=2'])
  assert.deepEqual(calls.enter, ['a'])
  assert.deepEqual(calls.writes, [active])
})

test('resetAccount ends reads, manual selection and rebuild even if site calls ignore abort', async () => {
  for (const stage of ['account', 'list', 'profile', 'enter', 'page', 'select']) {
    const { manager, site, account, calls } = fixture()
    const previous = await manager.ensure()
    const slow = gate()
    let oldSignal
    const delay = (fn, index) => async (...args) => {
      oldSignal = args[index]
      await slow.wait
      return fn(...args)
    }
    const read = manager.options.readAccount
    const original = { ...site }
    if (stage === 'account') manager.options.readAccount = () => slow.wait
    if (stage === 'list') site.listCars = delay(site.listCars, 2)
    if (stage === 'profile') site.getProfile = delay(site.getProfile, 2)
    if (stage === 'enter') site.enterCar = delay(site.enterCar, 4)
    if (stage === 'page' || stage === 'select') site.pageTokens = delay(site.pageTokens, 2)
    const task = stage === 'list' ? manager.listAvailableCars()
      : stage === 'profile' ? manager.getPlanInfo(undefined, { force: true })
      : stage === 'select' ? manager.selectCar('other') : manager.rebuild({ force: true })
    const outcome = Promise.allSettled([task])
    await nextTurn()
    manager.discardCar('other')
    manager.recordServerError('a')
    manager.resetAccount('forgotten')
    if (stage !== 'account') assert.equal(oldSignal.aborted, true, stage)
    const result = await Promise.race([outcome, nextTurn()])
    assert.equal(result?.[0].reason?.code, CODES.ABORTED, stage)
    assert.equal(manager.restoreSession(previous), false)
    assert.equal(manager.planStatus(), undefined)
    assert.equal(manager.deadCars().size, 0)
    assert.equal(manager.recordServerError('a'), 0)
    assert.equal(manager.carId, undefined)
    assert.equal(manager.accountKey, undefined)
    assert.equal(manager.authCookies, undefined)
    Object.assign(site, original)
    manager.options.readAccount = read
    account.userToken = 'next'
    const active = await manager.ensure()
    assert.equal(active.userToken, 'next')
    assert.ok(active.epoch > previous.epoch)
    slow.release({ ...account, userToken: 'old' })
    await nextTurn()
    assert.equal(manager.current, active)
    assert.deepEqual(calls.writes, [previous, active])
    manager.dispose()
    manager.resetAccount('too late')
    await assert.rejects(manager.ensure(), /disposed/)
  }
})

test('a rebuild uses the concurrent profile refresh once, whether login is pending or complete', async () => {
  for (const inFlight of [true, false]) {
    const { manager, site, calls } = fixture()
    const first = await manager.ensure()
    const stale = manager.authCookies
    const response = gate()
    const refresh = gate()
    const enter = site.enterCar
    const login = site.login
    const attempts = []
    site.enterCar = async (...args) => {
      attempts.push(args[1][0])
      if (args[1] === stale) { await response.wait; throw new GeminiWebError('expired', CODES.AUTH) }
      return enter(...args)
    }
    site.getProfile = async (_, cookies) => {
      if (cookies === stale) throw new GeminiWebError('expired', CODES.AUTH)
      return { tier: 'Pro' }
    }
    site.login = async () => { const jar = await login(); await refresh.wait; return jar }
    manager.invalidate('re-enter', first)
    const building = manager.ensure()
    await nextTurn()
    const plan = manager.getPlanInfo(undefined, { force: true })
    await nextTurn()
    assert.equal(calls.login, 2)
    if (!inFlight) { refresh.release(); await plan }
    response.release()
    const outcome = Promise.allSettled([building, plan])
    await nextTurn()
    refresh.release()
    const [session, profile] = await outcome
    assert.equal(session.status, 'fulfilled')
    assert.equal(profile.status, 'fulfilled')
    assert.equal(session.value, manager.current)
    assert.deepEqual(attempts, ['test=1', 'test=2'])
    assert.equal(calls.login, 2)
    assert.equal(calls.writes.length, 2)
  }
})

test('numeric car IDs are canonical for selection, snapshots, cooldown and request exclusion', async () => {
  const { manager, site, calls } = fixture()
  const cars = Object.freeze([7, 8, '009'].map(carID => Object.freeze({ carID, status: 1 })))
  site.listCars = async () => cars
  const [active, listed] = await Promise.all([manager.ensure(), manager.listAvailableCars()])
  assert.equal(active.carId, '7')
  assert.deepEqual(listed.map(c => c.carId), ['7', '8', '009'])
  assert.equal(await manager.selectCar(listed[0].carId), active)
  assert.deepEqual(calls.enter, ['7'])
  assert.equal(calls.writes[0].carId, '7')
  const restarted = fixture()
  restarted.account.snapshot = structuredClone(calls.writes[0])
  assert.equal((await restarted.manager.ensure()).carId, '7')
  assert.equal(restarted.calls.login, 0)
  manager.invalidate('rotate', active)
  manager.discardCar('7')
  assert.ok((await manager.listAvailableCars())[0].cooldownUntil > Date.now())
  const next = await manager.rebuild({ avoidCarIds: new Set(['8']) })
  assert.equal(next.carId, '009')
  assert.deepEqual(calls.enter, ['7', '009'])
})

test('resetAccount aborts the underlying login transport before a late 503 can retry', async () => {
  const { manager, site, calls } = fixture()
  const headers = gate()
  let transport
  site.login = createSiteClient(async (_url, { signal }) => {
    calls.login++
    transport = signal
    return headers.wait
  }).login
  const task = manager.ensure()
  await nextTurn()
  const login = manager.loginPending
  const outcome = Promise.allSettled([task, login])
  manager.resetAccount('forgotten')
  assert.equal(transport.aborted, true)
  headers.release(new Response('unavailable', { status: 503 }))
  const results = await Promise.race([outcome, nextTurn()])
  assert.deepEqual(results?.map(r => r.reason?.code), [CODES.ABORTED, CODES.ABORTED])
  assert.equal(calls.login, 1)
  assert.equal(calls.writes.length, 0)
})

test('ordinary invalidation and individual cancellation leave other login waiters alone', async () => {
  const { manager, site, calls } = fixture()
  const slow = gate()
  const login = site.login
  let signal
  site.login = async (...args) => { signal = args[2]; await slow.wait; return login(...args) }
  const caller = new AbortController()
  const first = manager.ensure(caller.signal)
  const joined = manager.ensure()
  await nextTurn()
  caller.abort()
  await assert.rejects(first, { name: 'AbortError' })
  assert.equal(signal.aborted, false)
  slow.release()
  const active = await joined
  manager.invalidate('soft refresh', active)
  assert.equal(signal.aborted, false)
  const rebuilt = await manager.ensure()
  assert.equal(rebuilt.carId, active.carId)
  assert.notEqual(rebuilt.epoch, active.epoch)
  assert.equal(calls.login, 1)
})

test('an automatic retry with the replacement login is bounded and loses to a new selection', async () => {
  for (const finish of ['refused', 'superseded', 'recovered']) {
    const { manager, site, calls } = fixture()
    const initial = await manager.ensure()
    const stale = manager.authCookies
    const slow = gate()
    const retry = gate()
    const enter = site.enterCar
    const attempts = []
    site.enterCar = async (...args) => {
      const [, jar, id] = args
      if (id === 'a') {
        attempts.push(jar[0])
        if (jar === stale) await slow.wait
        else {
          await retry.wait
          if (finish === 'refused') throw new GeminiWebError('still expired', CODES.AUTH)
        }
      }
      return enter(...args)
    }
    site.getProfile = async (_, jar) => {
      if (jar === stale) throw new GeminiWebError('expired', CODES.AUTH)
      return { tier: 'Pro' }
    }
    manager.invalidate('refresh', initial)
    const pending = manager.ensure()
    await nextTurn()
    await manager.getPlanInfo(undefined, { force: true })
    // A successful binding from the rejected login must never reach pageTokens.
    slow.release()
    await nextTurn()
    assert.deepEqual(attempts, ['test=1', 'test=2'])
    assert.equal(manager.current, undefined)
    const selected = finish === 'superseded' ? await manager.selectCar('b') : undefined
    retry.release()
    if (finish === 'recovered') {
      assert.deepEqual((await pending).cookies, ['test=2', 'car=a'])
    } else {
      await assert.rejects(pending, { code: selected ? CODES.ABORTED : CODES.AUTH })
      assert.equal(manager.current, selected)
    }
    assert.equal(calls.login, 2)
    assert.equal(attempts.length, 2)
    assert.equal(calls.writes.length, finish === 'refused' ? 1 : 2)
  }
})

test('a cold build retries only a superseded login, ignoring late empty lists and bindings', async () => {
  for (const stage of ['list', 'enter', 'auth']) {
    const { manager, site, calls } = fixture()
    const slow = gate()
    const list = site.listCars
    const enter = site.enterCar
    site.listCars = async (...args) => {
      if (stage === 'list' && args[1][0] === 'test=1') { await slow.wait; return [] }
      return list(...args)
    }
    site.enterCar = async (...args) => {
      if (stage === 'auth') throw new GeminiWebError('new login rejected', CODES.AUTH)
      if (args[1][0] === 'test=1') await slow.wait
      return enter(...args)
    }
    const outcome = Promise.allSettled([manager.ensure()])
    if (stage === 'auth') {
      assert.equal((await outcome)[0].reason?.code, CODES.AUTH)
      assert.equal(calls.login, 1)
      continue
    }
    await nextTurn()
    site.getProfile = async (_, jar) => {
      if (jar[0] === 'test=1') throw new GeminiWebError('expired', CODES.AUTH)
      return { tier: 'Pro' }
    }
    await manager.getPlanInfo(undefined, { force: true })
    slow.release()
    const [result] = await outcome
    assert.equal(result.status, 'fulfilled', result.reason?.message)
    assert.deepEqual(result.value.cookies, ['test=2', 'car=a'])
    assert.equal(calls.login, 2)
    assert.deepEqual(calls.writes, [result.value])
  }
})

test('reset drops queued old writes and preserves the new snapshot behind an outstanding write', async () => {
  const { manager, account, calls } = fixture()
  const slow = gate()
  manager.options.writeSnapshot = async (snapshot) => {
    if (snapshot.userToken === 'one') await slow.wait
    calls.writes.push(snapshot)
  }
  const previous = await manager.ensure()
  manager.updateCookies('a', ['test=queued'], previous.epoch)
  manager.resetAccount('account changed')
  account.userToken = 'two'
  const current = await manager.ensure()
  assert.equal(manager.updateCookies('a', ['test=late'], previous.epoch), undefined)
  const merged = manager.updateCookies('a', ['test=current'], current.epoch)
  assert.equal(calls.writes.length, 0)
  slow.release()
  await nextTurn()
  assert.deepEqual(calls.writes, [previous, manager.current])
  assert.deepEqual(merged, ['test=current', 'car=a'])
  assert.equal(calls.writes.at(-1).cookies, merged)
})

test('a settings read with a fresh login can reuse a newer login from another reader once', async () => {
  const { manager, site, calls } = fixture()
  const slow = gate()
  const attempts = []
  site.listCars = async (_, jar) => {
    attempts.push(jar[0])
    if (jar[0] === 'test=1') { await slow.wait; throw new GeminiWebError('expired', CODES.AUTH) }
    return [{ carID: 'b', status: 1 }]
  }
  const listing = manager.listAvailableCars()
  await nextTurn()
  site.getProfile = async (_, jar) => {
    if (jar[0] === 'test=1') throw new GeminiWebError('expired', CODES.AUTH)
    return { tier: 'Pro' }
  }
  await manager.getPlanInfo(undefined, { force: true })
  slow.release()
  assert.equal((await listing)[0].carId, 'b')
  assert.deepEqual(attempts, ['test=1', 'test=2'])
  assert.equal(calls.login, 2)
  assert.equal(calls.writes.length, 0)
})
