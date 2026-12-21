import React, {
  StrictMode,
  Suspense,
  act,
  use,
  useLayoutEffect,
  useState,
  useTransition,
} from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { action, box, derive, useDerived } from 'zustand/chozoh'
import type { Getter } from 'zustand/chozoh'

// Randomized tests against a simple model of versions. They need React's
// experimental store (react/react#38728), and are skipped without it.
const hasStore = 'unstable_createStore' in React

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

// CHOZOH_SEEDS runs more seeds; CHOZOH_SEED replays one.
const firstSeed = Number(process.env.CHOZOH_SEED ?? 1)
const seedCount = process.env.CHOZOH_SEED
  ? 1
  : Number(process.env.CHOZOH_SEEDS ?? 100)
const stepCount = 30
// Async actions held by a transition hit a React issue (an experiment in
// react-experiments.test.tsx pins it), so they are on only with CHOZOH_HELD.
const allowHeld = Boolean(process.env.CHOZOH_HELD)
// A box with no mounted reader loses its committed value when an urgent
// render runs during a suspended write (another React issue), so by default
// a reader is hidden only while the other one is on the screen. CHOZOH_UNREAD
// lifts that.
const allowUnread = Boolean(process.env.CHOZOH_UNREAD)

// A small seeded generator, so a failing seed can be replayed.
const createRandom = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

type Controls = {
  tick: () => void
  toggle: (index: number, urgent: boolean) => void
  start: (fn: () => Promise<void>) => void
}

const runSeed = async (seed: number) => {
  const random = createRandom(seed)
  const below = (n: number) => Math.floor(random() * n)
  const steps: string[] = []
  const failures: string[] = []
  const fail = (message: string) => {
    failures.push(`seed ${seed}, step ${steps.length}: ${message}`)
  }

  // The model. Every write uses a new, larger number, so a value names the
  // write that made it. React commits the writes of one event together, but
  // a later event can commit before an earlier one that suspended, as with
  // useState. So each event is all or nothing on screen, and each box only
  // moves forward. An async action held by a transition is one event.
  let counter = 0
  const events: { a?: number; b?: number }[] = []
  let latest: [number, number] = [0, 0]
  const record = (get: Getter) => {
    latest = [get(a), get(b)]
  }

  const a = box(0)
  const b = box(0)
  const sum = derive((get) => get(a) + get(b))
  const scaled = derive((get) => get(sum) * 10)
  const branch = derive((get) => (get(a) % 2 ? `odd ${get(b)}` : 'even'))
  const requests: number[] = []
  const pending = new Map<number, (() => void)[]>()
  const user = derive((get) => {
    const id = get(a)
    requests.push(id)
    return new Promise<string>((resolve) => {
      pending.set(id, [...(pending.get(id) ?? []), () => resolve(`u${id}`)])
    })
  })

  const writeA = action((get, set, x: number) => {
    set(a, x)
    record(get)
  })
  const writeB = action((get, set, y: number) => {
    set(b, y)
    record(get)
  })
  const writeBoth = action((get, set, x: number, y: number) => {
    set(a, x)
    set(b, y)
    record(get)
  })
  // The number written after the await is picked when it's written, so
  // values still grow in the order chozoh sees the writes.
  const writeAround = action(
    async (get, set, x: number, wait: Promise<void>, held: boolean) => {
      set(a, x)
      record(get)
      await wait
      const y = ++counter
      events.push(held ? { a: x, b: y } : { b: y })
      set(b, y)
      record(get)
    },
  )

  const errors = vi.spyOn(console, 'error').mockImplementation((...args) => {
    fail(`console.error: ${String(args[0]).slice(0, 120)}`)
  })

  const makeRoot = (r: number) => {
    let maxA = 0
    let maxB = 0
    const controls = {} as Controls
    const shown = [true, true, true]
    const seen = (where: string, av: number, bv?: number) => {
      if (process.env.CHOZOH_DEBUG) {
        console.log(
          `  root ${r} ${where} ${av}${bv === undefined ? '' : `,${bv}`}`,
        )
      }
      if (av < maxA) fail(`root ${r} ${where} went back to a=${av}`)
      maxA = Math.max(maxA, av)
      if (bv === undefined) return
      if (bv < maxB) fail(`root ${r} ${where} went back to b=${bv}`)
      maxB = Math.max(maxB, bv)
      for (const event of events) {
        const shown = [
          ...(event.a === undefined ? [] : [av >= event.a]),
          ...(event.b === undefined ? [] : [bv >= event.b]),
        ]
        if (shown.includes(true) && shown.includes(false)) {
          fail(
            `root ${r} ${where} shows ${av},${bv}, half of ${JSON.stringify(event)}`,
          )
        }
      }
    }
    const Reader = ({ where }: { where: string }) => {
      const av = use(a)
      const bv = use(b)
      const s = useDerived(sum)
      const sc = useDerived(scaled)
      const br = useDerived(branch)
      useLayoutEffect(() => {
        seen(where, av, bv)
        if (s !== av + bv) fail(`root ${r} ${where}: sum ${s} for ${av},${bv}`)
        if (sc !== s * 10) fail(`root ${r} ${where}: scaled ${sc} for ${s}`)
        if (br !== (av % 2 ? `odd ${bv}` : 'even')) {
          fail(`root ${r} ${where}: branch ${br} for ${av},${bv}`)
        }
      })
      return (
        <p>
          {where} {av},{bv}
        </p>
      )
    }
    const UserReader = () => {
      const av = use(a)
      const name = use(useDerived(user))
      useLayoutEffect(() => {
        seen('user', av)
        if (name !== `u${av}`) fail(`root ${r} user: ${name} for a=${av}`)
      })
      return <p>user {name}</p>
    }
    const App = () => {
      const [tick, setTick] = useState(0)
      const [visible, setVisible] = useState(() => [...shown])
      const [, startTransition] = useTransition()
      controls.tick = () => setTick((t) => t + 1)
      controls.toggle = (index, urgent) => {
        const flip = () =>
          setVisible((v) => v.map((on, i) => (i === index ? !on : on)))
        if (urgent) flip()
        else startTransition(flip)
      }
      controls.start = (fn) => startTransition(fn)
      return (
        <>
          <i>tick {tick}</i>
          {visible[0] && <Reader where="reader0" />}
          {visible[1] && <Reader where="reader1" />}
          <Suspense fallback={<b>loading</b>}>
            {visible[2] && <UserReader />}
          </Suspense>
        </>
      )
    }
    const container = document.createElement('div')
    const report = (kind: string) => (error: unknown) =>
      fail(`root ${r} ${kind}: ${String(error).slice(0, 120)}`)
    const root = createRoot(container, {
      onUncaughtError: report('uncaught error'),
      onCaughtError: report('caught error'),
      onRecoverableError: report('recoverable error'),
    })
    return { root, container, controls, shown, App }
  }

  const strict = random() < 0.3
  const roots = Array.from({ length: random() < 0.3 ? 2 : 1 }, (_, r) =>
    makeRoot(r),
  )
  steps.push(`roots=${roots.length}${strict ? ' strict' : ''}`)
  let gate: { promise: Promise<void>; open: () => void } | undefined
  const respond = (id: number) => {
    pending.get(id)?.forEach((resolve) => resolve())
    pending.delete(id)
  }

  // Each step names itself, so a failure shows how it got there.
  const step = async () => {
    if (process.env.CHOZOH_DEBUG) console.log(`after ${steps.at(-1)}`)
    const r = below(roots.length)
    const { controls, shown, container } = roots[r]!
    switch (below(9)) {
      case 0: {
        const x = ++counter
        steps.push(`a=${x}`)
        events.push({ a: x })
        return act(async () => writeA(x))
      }
      case 1: {
        const y = ++counter
        steps.push(`b=${y}`)
        events.push({ b: y })
        return act(async () => writeB(y))
      }
      case 2: {
        const x = ++counter
        const y = ++counter
        steps.push(`a=${x},b=${y}`)
        events.push({ a: x, b: y })
        return act(async () => writeBoth(x, y))
      }
      case 3: {
        if (gate) {
          const { open } = gate
          gate = undefined
          steps.push('open')
          return act(async () => open())
        }
        let open = () => {}
        const promise = new Promise<void>((resolve) => (open = resolve))
        gate = { promise, open }
        const x = ++counter
        const held = allowHeld && random() < 0.5
        steps.push(`async a=${x} await b${held ? ` held by root ${r}` : ''}`)
        if (!held) events.push({ a: x })
        return act(async () => {
          if (held) controls.start(() => writeAround(x, promise, held))
          else writeAround(x, promise, held)
        })
      }
      case 4:
      case 5: {
        steps.push(`tick root ${r}`)
        return act(async () => controls.tick())
      }
      case 6: {
        const index = below(3)
        const urgent = random() < 0.5
        const other = 1 - index
        if (
          !allowUnread &&
          index < 2 &&
          shown[index] &&
          !(shown[other] && container.textContent?.includes(`reader${other}`))
        ) {
          steps.push(`keep reader${index} root ${r}`)
          return
        }
        shown[index] = !shown[index]
        steps.push(`toggle ${index} root ${r}${urgent ? '' : ' in transition'}`)
        return act(async () => controls.toggle(index, urgent))
      }
      default: {
        const ids = [...pending.keys()]
        if (!ids.length) {
          steps.push('nothing to answer')
          return
        }
        const id = ids[below(ids.length)]!
        steps.push(`answer ${id}`)
        return act(async () => respond(id))
      }
    }
  }

  try {
    await act(async () => {
      roots.forEach(({ root, App }) => {
        root.render(
          strict ? (
            <StrictMode>
              <App />
            </StrictMode>
          ) : (
            <App />
          ),
        )
      })
    })
    for (let i = 0; i < stepCount && !failures.length; i++) await step()

    // Settle: finish the async action, show every reader, answer everything.
    steps.push('settle')
    if (gate) await act(async () => gate?.open())
    for (const { controls, shown } of roots) {
      for (let index = 0; index < shown.length; index++) {
        if (shown[index]) continue
        shown[index] = true
        await act(async () => controls.toggle(index, true))
      }
    }
    for (let round = 0; pending.size && round < 20; round++) {
      await act(async () => [...pending.keys()].forEach(respond))
    }
    const [x, y] = latest
    const expected = `tickreader0 ${x},${y}reader1 ${x},${y}user u${x}`
    roots.forEach(({ container }, r) => {
      const text = container.textContent?.replace(/tick \d+/, 'tick')
      if (text !== expected) {
        fail(`root ${r} settled on "${text}", not "${expected}"`)
      }
    })
  } finally {
    await act(async () => roots.forEach(({ root }) => root.unmount()))
    errors.mockRestore()
  }
  if (failures.length) failures.push(`steps: ${steps.join(' | ')}`)
  return { failures, requests }
}

describe.skipIf(!hasStore)('model: random writes, renders and answers', () => {
  it('matches the model', async () => {
    const failures: string[] = []
    for (let seed = firstSeed; seed < firstSeed + seedCount; seed++) {
      const result = await runSeed(seed)
      failures.push(...result.failures)
      if (failures.length) break
    }
    expect(failures).toEqual([])
  }, 600_000)
})
