import React, {
  Component,
  StrictMode,
  Suspense,
  act,
  startTransition,
  use,
  useActionState,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
} from 'react'
import { useFormStatus } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { action, box, derive, subscribe, useDerived } from 'zustand/chozoh'
import type { Box, Derived } from 'zustand/chozoh'
import { withStorage } from 'zustand/chozoh/utils'

// Experiments that check the design's claims against React's experimental
// store (react/react#38728). Without it, they are skipped.
const hasStore = 'unstable_createStore' in React

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const roots: (() => void)[] = []
afterEach(() => {
  roots.splice(0).forEach((unmount) => act(unmount))
})

const createContainer = () => {
  const container = document.createElement('div')
  const root = createRoot(container)
  roots.push(() => root.unmount())
  return { container, show: (element: React.ReactNode) => root.render(element) }
}

const mount = async (element: React.ReactNode) => {
  const { container, show } = createContainer()
  await act(async () => show(element))
  return container
}

const setter = <T,>(b: Box<T>) => action((_get, set, value: T) => set(b, value))

// React DevTools' hook inspector, built from the PR. Without it, the DevTools
// experiments are skipped.
type HookNode = { name: string; value: unknown; subHooks: HookNode[] }
const debugToolsName = 'react-debug-tools'
const debugTools = (await import(/* @vite-ignore */ debugToolsName).catch(
  () => null,
)) as { inspectHooksOfFiber: (fiber: unknown) => HookNode[] } | null

// Inspects a component's hooks as DevTools does, with the browsers' default
// stack depth.
const inspectHooks = (container: HTMLElement, type: unknown) => {
  const key = Object.keys(container).find((name) =>
    name.startsWith('__reactContainer$'),
  ) as string
  // The container keeps the first root fiber; its root points at the
  // current tree.
  type Fiber = { type: unknown; child: Fiber | null; sibling: Fiber | null }
  const host = (
    container as unknown as Record<string, { stateNode: { current: Fiber } }>
  )[key]!
  const stack: (Fiber | null)[] = [host.stateNode.current]
  let fiber: Fiber | null | undefined
  while ((fiber = stack.pop()) !== undefined) {
    if (fiber?.type === type) {
      break
    }
    if (fiber) {
      stack.push(fiber.sibling, fiber.child)
    }
  }
  const limit = Error.stackTraceLimit
  Error.stackTraceLimit = 10
  try {
    const simplify = (nodes: HookNode[]): HookNode[] =>
      nodes.map(({ name, value, subHooks }) => ({
        name,
        value,
        subHooks: simplify(subHooks),
      }))
    return simplify(debugTools!.inspectHooksOfFiber(fiber))
  } finally {
    Error.stackTraceLimit = limit
  }
}

// A fetch stand-in whose requests are resolved by the test.
const createFetcher = () => {
  const requests: number[] = []
  const resolvers = new Map<number, ((name: string) => void)[]>()
  const fetchUser = (id: number) => {
    requests.push(id)
    return new Promise<string>((resolve) => {
      resolvers.set(id, [...(resolvers.get(id) || []), resolve])
    })
  }
  // Resolves every pending request for the id.
  const respond = (id: number) =>
    act(async () => resolvers.get(id)?.forEach((r) => r(`user ${id}`)))
  return { requests, fetchUser, respond }
}

// A promise the test resolves, to hold a render in Suspense.
const createGate = () => {
  let open = () => {}
  const promise = new Promise<void>((resolve) => {
    open = resolve
  })
  return { promise, open: () => act(async () => open()) }
}

// Renders `a,b`, suspends while `a` is 1 and the gate is closed, and records
// every committed frame.
const createPair = () => {
  const a = box(0)
  const b = box(0)
  const gate = createGate()
  const frames: string[] = []
  const Pair = () => {
    const av = use(a)
    const bv = use(b)
    if (av === 1) {
      use(gate.promise)
    }
    useLayoutEffect(() => {
      frames.push(`${av},${bv}`)
    })
    return (
      <p>
        {av},{bv}
      </p>
    )
  }
  const app = (
    <Suspense fallback={<p>loading</p>}>
      <Pair />
    </Suspense>
  )
  return { a, b, gate, frames, app }
}

describe.skipIf(!hasStore)('experiments: equal writes and events', () => {
  it('an equal write keeps an action tied to a pending write of the box', async () => {
    const { a, b, gate, frames, app } = createPair()
    await mount(app)
    await act(async () => setter(a)(1))
    expect(frames).toEqual(['0,0'])

    // a is already 1, so set(a, 1) only ties this action to the pending write.
    await act(async () =>
      action((_get, set) => {
        set(a, 1)
        set(b, 1)
      })(),
    )
    expect(frames).toEqual(['0,0'])

    await gate.open()
    expect(frames).toEqual(['0,0', '1,1'])
  })

  it('without the equal write, the other box commits alone', async () => {
    const { a, b, gate, frames, app } = createPair()
    await mount(app)
    await act(async () => setter(a)(1))
    await act(async () => setter(b)(1))
    expect(frames).toEqual(['0,0', '0,1'])

    await gate.open()
    expect(frames).toEqual(['0,0', '0,1', '1,1'])
  })

  it('two actions in one event render together', async () => {
    const { a, b, gate, frames, app } = createPair()
    await mount(app)
    await act(async () => {
      setter(a)(1)
      setter(b)(1)
    })
    expect(frames).toEqual(['0,0'])

    await gate.open()
    expect(frames).toEqual(['0,0', '1,1'])
  })

  it('two actions on either side of an await are separate events', async () => {
    const { a, b, gate, frames, app } = createPair()
    await mount(app)
    await act(async () => {
      setter(a)(1)
      await Promise.resolve()
      setter(b)(1)
    })
    expect(frames).toEqual(['0,0', '0,1'])

    await gate.open()
    expect(frames).toEqual(['0,0', '0,1', '1,1'])
  })
})

describe.skipIf(!hasStore)(
  'experiments: StrictMode, abandoned renders, retries',
  () => {
    it('computes once and shares one result under StrictMode', async () => {
      const count = box(1)
      const compute = vi.fn((get) => ({ value: get(count) * 2 }))
      const doubled = derive<{ value: number }>(compute)
      const results = new Set<{ value: number }>()
      const Doubled = () => {
        const result = useDerived(doubled)
        results.add(result)
        return <p>{result.value}</p>
      }
      const view = await mount(
        <StrictMode>
          <Doubled />
          <Doubled />
        </StrictMode>,
      )
      expect(view).toHaveTextContent('22')
      expect(compute).toHaveBeenCalledTimes(1)
      expect(results.size).toBe(1)

      await act(async () => setter(count)(2))
      expect(view).toHaveTextContent('44')
      expect(compute).toHaveBeenCalledTimes(2)
      expect(results.size).toBe(2)
    })

    it('fetches once on a suspended mount under StrictMode', async () => {
      const { requests, fetchUser, respond } = createFetcher()
      const userId = box(1)
      const user = derive(async (get) => fetchUser(get(userId)))
      const User = () => <p>{use(useDerived(user))}</p>
      const view = await mount(
        <StrictMode>
          <Suspense fallback={<p>loading</p>}>
            <User />
          </Suspense>
        </StrictMode>,
      )
      expect(view).toHaveTextContent('loading')
      await respond(1)
      expect(view).toHaveTextContent('user 1')
      expect(requests).toEqual([1])
    })

    it('drops a superseded render and shows the last write', async () => {
      const { requests, fetchUser, respond } = createFetcher()
      const userId = box(1)
      const user = derive(async (get) => fetchUser(get(userId)))
      const User = () => <p>{use(useDerived(user))}</p>
      const view = await mount(
        <Suspense fallback={<p>loading</p>}>
          <User />
        </Suspense>,
      )
      await respond(1)
      await act(async () => setter(userId)(2))
      await act(async () => setter(userId)(3))
      expect(requests).toEqual([1, 2, 3])
      expect(view).toHaveTextContent('user 1')

      await respond(2)
      expect(view).toHaveTextContent('user 1')
      await respond(3)
      expect(view).toHaveTextContent('user 3')
      expect(requests).toEqual([1, 2, 3])
    })

    it('keeps a suspended mount’s promise across an unrelated urgent render', async () => {
      const { requests, fetchUser, respond } = createFetcher()
      const userId = box(1)
      const user = derive(async (get) => fetchUser(get(userId)))
      let bump = () => {}
      const User = () => <p>{use(useDerived(user))}</p>
      const App = () => {
        const [tick, setTick] = useState(0)
        bump = () => setTick((n) => n + 1)
        return (
          <>
            <p>tick {tick}</p>
            <Suspense fallback={<p>loading</p>}>
              <User />
            </Suspense>
          </>
        )
      }
      const view = await mount(<App />)
      await act(async () => bump())
      expect(view).toHaveTextContent('tick 1loading')
      await respond(1)
      expect(view).toHaveTextContent('tick 1user 1')
      expect(requests).toEqual([1])
    })

    it('retries a suspended mount at the new value after a write', async () => {
      const { requests, fetchUser, respond } = createFetcher()
      const userId = box(1)
      const user = derive(async (get) => fetchUser(get(userId)))
      const User = () => <p>{use(useDerived(user))}</p>
      const view = await mount(
        <Suspense fallback={<p>loading</p>}>
          <User />
        </Suspense>,
      )
      await act(async () => setter(userId)(2))
      expect(requests).toEqual([1, 2])
      await respond(1)
      expect(view).toHaveTextContent('loading')
      await respond(2)
      expect(view).toHaveTextContent('user 2')
      expect(requests).toEqual([1, 2])
    })

    it('tells 0 and -0 apart when a suspended mount retries', async () => {
      const requests: number[] = []
      const resolvers = new Map<number, () => void>()
      const x = box(0)
      const reciprocal = derive(async (get) => {
        const value = 1 / get(x)
        requests.push(value)
        await new Promise<void>((resolve) => resolvers.set(value, resolve))
        return value
      })
      const Reciprocal = () => <p>{String(use(useDerived(reciprocal)))}</p>
      const view = await mount(
        <Suspense fallback={<p>loading</p>}>
          <Reciprocal />
        </Suspense>,
      )
      await act(async () => setter(x)(-0))
      await act(async () => resolvers.forEach((resolve) => resolve()))
      expect(requests).toEqual([Infinity, -Infinity])
      expect(view).toHaveTextContent('-Infinity')
    })

    it('treats NaN as one value when a suspended mount retries', async () => {
      const { requests, fetchUser, respond } = createFetcher()
      const userId = box(NaN)
      const other = box(0)
      const user = derive(async (get) => fetchUser(get(userId)))
      const User = () => (
        <p>
          {use(useDerived(user))}:{use(other)}
        </p>
      )
      const view = await mount(
        <Suspense fallback={<p>loading</p>}>
          <User />
        </Suspense>,
      )
      await act(async () => setter(other)(1))
      await respond(NaN)
      expect(view).toHaveTextContent('user NaN:1')
      expect(requests).toEqual([NaN])
    })
  },
)

// An async value over `count` boxes, each written to 1 in its own event while
// the value is suspended. Responses arrive newest first.
const writeBoxesWhileSuspended = async (count: number) => {
  const requests: string[] = []
  const resolvers = new Map<string, () => void>()
  const fetchKey = (key: string) => {
    requests.push(key)
    return new Promise<string>((resolve) =>
      resolvers.set(key, () => resolve(key)),
    )
  }
  const boxes = Array.from({ length: count }, () => box(0))
  const combo = derive(async (get) =>
    fetchKey(boxes.map((b) => get(b)).join('')),
  )
  const Combo = () => <p>{use(useDerived(combo))}</p>
  const view = await mount(
    <Suspense fallback={<p>loading</p>}>
      <Combo />
    </Suspense>,
  )
  await act(async () => resolvers.get('0'.repeat(count))?.())
  for (const b of boxes) {
    await act(async () => setter(b)(1))
  }
  // Respond to whatever is pending until nothing new is requested.
  for (let round = 0; round < 20 && resolvers.size; round++) {
    const pending = [...resolvers.values()].reverse()
    resolvers.clear()
    for (const respond of pending) {
      await act(async () => respond())
    }
  }
  return { requests, view }
}

describe.skipIf(!hasStore)('experiments: versions in flight', () => {
  it('fetches each version once with 4 boxes in flight', async () => {
    const { requests, view } = await writeBoxesWhileSuspended(4)
    expect(view).toHaveTextContent('1111')
    // Each lane renders its own version, then the lanes render together.
    expect(requests).toEqual(['0000', '1000', '0100', '0010', '0001', '1111'])
  })

  it('fetches each version once with 12 boxes in flight', async () => {
    const { requests, view } = await writeBoxesWhileSuspended(12)
    expect(view).toHaveTextContent('1'.repeat(12))
    // Each new write retries every suspended lane. Every version has its own
    // cache key, so none is fetched again: the mount, one per lane, and the
    // lanes together.
    expect(requests).toHaveLength(14)
    expect(new Set(requests).size).toBe(14)
    expect(requests.at(-1)).toBe('1'.repeat(12))
  })

  it('never needs the list for rapid writes to one box', async () => {
    const { requests, fetchUser, respond } = createFetcher()
    const userId = box(1)
    const user = derive(async (get) => fetchUser(get(userId)))
    const User = () => <p>{use(useDerived(user))}</p>
    const view = await mount(
      <Suspense fallback={<p>loading</p>}>
        <User />
      </Suspense>,
    )
    await respond(1)
    for (let id = 2; id <= 7; id++) {
      await act(async () => setter(userId)(id))
    }
    // Writes to one box are entangled, so every render is at the newest id.
    expect(requests).toEqual([1, 2, 3, 4, 5, 6, 7])
    await respond(7)
    expect(view).toHaveTextContent('user 7')
    expect(requests).toEqual([1, 2, 3, 4, 5, 6, 7])
  })
})

describe.skipIf(!hasStore)('experiments: several roots', () => {
  const setup = () => {
    const fetcher = createFetcher()
    const userId = box(1)
    const user = derive(async (get) => fetcher.fetchUser(get(userId)))
    const User = () => <p>{use(useDerived(user))}</p>
    const Root = ({ name }: { name: string }) => (
      <Suspense fallback={<p>{name} loading</p>}>
        <User />
      </Suspense>
    )
    return { ...fetcher, userId, user, User, Root }
  }

  it('shares one fetch when roots mount in one event', async () => {
    const { requests, respond, Root } = setup()
    const a = createContainer()
    const b = createContainer()
    await act(async () => {
      a.show(<Root name="A" />)
      b.show(<Root name="B" />)
    })
    await respond(1)
    expect(requests).toEqual([1])
    expect(a.container).toHaveTextContent('user 1')
    expect(b.container).toHaveTextContent('user 1')
  })

  it('fetches again when a root mounts before any result commits', async () => {
    const { requests, respond, Root } = setup()
    const viewA = await mount(<Root name="A" />)
    const viewB = await mount(<Root name="B" />)
    // A's request is still pending, but nothing has committed yet, and the
    // two mounts are separate renders.
    expect(requests).toEqual([1, 1])
    await respond(1)
    expect(viewA).toHaveTextContent('user 1')
    expect(viewB).toHaveTextContent('user 1')
    // Once a result commits, a third root reads it.
    const viewC = await mount(<Root name="C" />)
    expect(viewC).toHaveTextContent('user 1')
    expect(requests).toEqual([1, 1])
  })

  it('refetches and falls back when a lagging root renders urgently', async () => {
    const { requests, respond, userId, User, Root } = setup()
    const gate = createGate()
    // Only in root B: holds B's transition while userId is 2.
    const Lag = () => {
      if (use(userId) === 2) {
        use(gate.promise)
      }
      return null
    }
    let bumpB = () => {}
    const RootB = () => {
      const [tick, setTick] = useState(0)
      bumpB = () => setTick((n) => n + 1)
      return (
        <Suspense fallback={<p>B loading</p>}>
          <p>B{tick}</p>
          <User />
          <Lag />
        </Suspense>
      )
    }
    const a = createContainer()
    const b = createContainer()
    await act(async () => {
      a.show(<Root name="A" />)
      b.show(<RootB />)
    })
    await respond(1)
    expect(b.container).toHaveTextContent('B0user 1')

    // A commits user 2; B's transition waits on the gate.
    await act(async () => setter(userId)(2))
    await respond(2)
    expect(a.container).toHaveTextContent('user 2')
    expect(b.container).toHaveTextContent('B0user 1')
    expect(requests).toEqual([1, 2])

    // An urgent render in B reads userId 1, but the committed slot holds A's
    // result, so user 1 is fetched again and B shows its fallback.
    await act(async () => bumpB())
    expect(requests).toEqual([1, 2, 1])
    expect(b.container).toHaveTextContent('B loading')

    await gate.open()
    expect(b.container).toHaveTextContent('B1user 2')
  })
})

// Renders `a,b` with a pending flag, and records every committed frame.
const createPending = () => {
  const a = box(0)
  const b = box(0)
  const frames: string[] = []
  let start: (fn: () => unknown) => void = () => {}
  const Frame = ({ pending }: { pending: boolean }) => {
    const av = use(a)
    const bv = use(b)
    useLayoutEffect(() => {
      frames.push(`${pending ? 'pending' : 'idle'} ${av},${bv}`)
    })
    return (
      <p>
        {av},{bv}
      </p>
    )
  }
  const InTransition = () => {
    const [isPending, startTransition] = useTransition()
    start = (fn) => startTransition(fn as () => void)
    return <Frame pending={isPending} />
  }
  const InForm = () => <Frame pending={useFormStatus().pending} />
  return {
    a,
    b,
    frames,
    InTransition,
    InForm,
    start: (fn: () => unknown) => start(fn),
  }
}

const submit = (view: HTMLElement) =>
  act(async () => view.querySelector('form')?.requestSubmit())

// Records the frames of a status box and a data box, and what storage saves of
// the status, around an async action that fails after an await.
const createFailingSave = () => {
  const status = box('idle')
  const data = box(0)
  const saved: string[] = []
  withStorage(status, 'status', {
    storage: {
      getItem: () => undefined,
      setItem: (_key, value) => void saved.push(value),
    },
  })
  const frames: string[] = []
  const Watch = () => {
    const s = use(status)
    const d = use(data)
    useLayoutEffect(() => {
      frames.push(`${s} ${d}`)
    })
    return null
  }
  const gate = createGate()
  const save = action(async (_get, set) => {
    set(status, 'saving')
    await gate.promise
    set(data, 1)
    throw new Error('failed')
  })
  return { saved, frames, Watch, gate, save }
}

// A status box saved to a storage that fails while `failing` is set, and an
// async action that writes the status before and after an await.
const createFlakyStorage = () => {
  const status = box('idle')
  const data = box(0)
  const saved: string[] = []
  const storage = { failing: false }
  withStorage(status, 'status', {
    storage: {
      getItem: () => undefined,
      setItem: (_key, value) => {
        if (storage.failing) {
          throw new Error('quota exceeded')
        }
        saved.push(value)
      },
    },
  })
  const frames: string[] = []
  const Watch = () => {
    const s = use(status)
    const d = use(data)
    useLayoutEffect(() => {
      frames.push(`${s} ${d}`)
    })
    return null
  }
  const gate = createGate()
  const save = action(async (_get, set) => {
    set(status, 'saving')
    await gate.promise
    set(data, 1)
    set(status, 'done')
  })
  return { status, saved, storage, frames, Watch, gate, save }
}

class Catch extends Component<
  { children: React.ReactNode },
  { error?: Error }
> {
  state: { error?: Error } = {}
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  render() {
    const { error } = this.state
    return error ? <p>caught {error.message}</p> : this.props.children
  }
}

describe.skipIf(!hasStore)('experiments: form and async actions', () => {
  it('runs as a form action that receives FormData', async () => {
    const quantity = box(0)
    const setFromForm = action((_get, set, data: FormData) => {
      set(quantity, Number(data.get('n')))
    })
    const Form = () => (
      <form action={setFromForm}>
        <input name="n" defaultValue="5" />
        <p>{use(quantity)}</p>
      </form>
    )
    const view = await mount(<Form />)
    await submit(view)
    expect(view).toHaveTextContent('5')
  })

  it('commits an async form action, writes after await included, at once', async () => {
    const { a, b, frames, InForm } = createPending()
    const gate = createGate()
    const save = action(async (_get, set) => {
      set(a, 1)
      await gate.promise
      set(b, 1)
    })
    const view = await mount(
      <form action={save}>
        <InForm />
      </form>,
    )
    await submit(view)
    expect(frames).toEqual(['idle 0,0', 'pending 0,0'])
    await gate.open()
    expect(frames).toEqual(['idle 0,0', 'pending 0,0', 'idle 1,1'])
  })

  it('commits an async action returned to startTransition at once', async () => {
    const { a, b, frames, InTransition, start } = createPending()
    const gate = createGate()
    const save = action(async (_get, set) => {
      set(a, 1)
      await gate.promise
      set(b, 1)
    })
    await mount(<InTransition />)
    await act(async () => start(() => save()))
    await gate.open()
    expect(frames).toEqual(['idle 0,0', 'pending 0,0', 'idle 1,1'])
  })

  it('shows the state between awaits when nothing holds the promise', async () => {
    const { a, b, frames, InTransition, start } = createPending()
    const gate = createGate()
    const save = action(async (_get, set) => {
      set(a, 1)
      await gate.promise
      set(b, 1)
    })
    await mount(<InTransition />)
    await act(async () => {
      save()
    })
    await gate.open()
    expect(frames).toEqual(['idle 0,0', 'idle 1,0', 'idle 1,1'])

    // The same when startTransition's callback drops the promise.
    frames.length = 0
    const gate2 = createGate()
    const save2 = action(async (_get, set) => {
      set(a, 2)
      await gate2.promise
      set(b, 2)
    })
    await act(async () =>
      start(() => {
        save2()
      }),
    )
    await gate2.open()
    expect(frames).toEqual(['pending 1,1', 'idle 2,1', 'idle 2,2'])
  })

  it('holds every box write until a pending async action finishes', async () => {
    const { a, b, frames, InTransition, start } = createPending()
    const gate = createGate()
    const save = action(async (_get, set) => {
      set(a, 1)
      await gate.promise
      set(a, 2)
    })
    await mount(<InTransition />)
    await act(async () => start(() => save()))
    // An unrelated write from outside the action waits for it.
    await act(async () => setter(b)(5))
    expect(frames).toEqual(['idle 0,0', 'pending 0,0'])
    await gate.open()
    expect(frames).toEqual(['idle 0,0', 'pending 0,0', 'idle 2,5'])
  })

  it('works with useActionState, with the box and the state in step', async () => {
    const total = box(0)
    const gate = createGate()
    const add = action(async (get, set, previous: number, data: FormData) => {
      set(total, get(total) + 1)
      await gate.promise
      set(total, get(total) + Number(data.get('n')))
      return previous + 1
    })
    const frames: string[] = []
    const Form = () => {
      const [count, dispatch, pending] = useActionState(add, 0)
      const value = use(total)
      useLayoutEffect(() => {
        frames.push(`${pending ? 'pending' : 'idle'} ${count} ${value}`)
      })
      return (
        <form action={dispatch}>
          <input name="n" defaultValue="10" />
        </form>
      )
    }
    const view = await mount(<Form />)
    await submit(view)
    await gate.open()
    expect(frames).toEqual(['idle 0 0', 'pending 0 0', 'idle 1 11'])
  })

  it('commits every write of a failed async action, after storage saved the first', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { saved, frames, Watch, gate, save } = createFailingSave()
    const { InTransition, start } = createPending()
    const view = await mount(
      <>
        <Watch />
        <Catch>
          <InTransition />
        </Catch>
      </>,
    )
    await act(async () => start(() => save()))
    // Storage saves the write before the await; the screen still shows idle.
    expect(saved).toEqual(['saving'])
    expect(frames).toEqual(['idle 0'])

    // React commits both writes at once and the boundary catches the error.
    // Nothing rolls back, on screen or in storage.
    await gate.open()
    expect(frames).toEqual(['idle 0', 'saving 1'])
    expect(view).toHaveTextContent('caught failed')
    expect(saved).toEqual(['saving'])
    errors.mockRestore()
  })

  it('commits every write of a failed form action, then reaches the error boundary', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { saved, frames, Watch, gate, save } = createFailingSave()
    const view = await mount(
      <>
        <Watch />
        <Catch>
          <form action={save} />
        </Catch>
      </>,
    )
    await submit(view)
    expect(saved).toEqual(['saving'])
    expect(frames).toEqual(['idle 0'])
    await gate.open()
    expect(frames).toEqual(['idle 0', 'saving 1'])
    expect(view).toHaveTextContent('caught failed')
    errors.mockRestore()
  })

  it('keeps the last saved value when a save fails, and saves again only on a change', async () => {
    const { status, saved, storage, frames, Watch } = createFlakyStorage()
    await mount(<Watch />)
    await act(async () => setter(status)('a'))
    storage.failing = true
    await expect(act(async () => setter(status)('b'))).rejects.toThrow(
      'quota exceeded',
    )
    storage.failing = false
    // Saving follows changes, so writing the same value again saves nothing.
    // act doesn't render after its callback throws, so this act renders the
    // refused value too: the screen shows it.
    await act(async () => setter(status)('b'))
    expect(frames).toEqual(['idle 0', 'a 0', 'b 0'])
    expect(saved).toEqual(['a'])
    await act(async () => setter(status)('c'))
    expect(saved).toEqual(['a', 'c'])
  })

  it('shows a save that fails before an await at once, and runs the rest unheld', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { saved, storage, frames, Watch, gate, save } = createFlakyStorage()
    const { InTransition, start } = createPending()
    const view = await mount(
      <>
        <Watch />
        <Catch>
          <InTransition />
        </Catch>
      </>,
    )
    storage.failing = true
    // The action throws before it returns its promise, so React never holds
    // it: the first write commits and the error boundary catches the error.
    await act(async () => start(() => save()))
    expect(frames).toEqual(['idle 0', 'saving 0'])
    expect(view).toHaveTextContent('caught quota exceeded')
    storage.failing = false
    // The rest of the action still runs, and commits on its own.
    await gate.open()
    expect(frames).toEqual(['idle 0', 'saving 0', 'done 1'])
    expect(saved).toEqual(['done'])
    errors.mockRestore()
  })

  it('commits a save that fails after an await with the action, then reaches the error boundary', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { saved, storage, frames, Watch, gate, save } = createFlakyStorage()
    const { InTransition, start } = createPending()
    const view = await mount(
      <>
        <Watch />
        <Catch>
          <InTransition />
        </Catch>
      </>,
    )
    await act(async () => start(() => save()))
    expect(frames).toEqual(['idle 0'])
    storage.failing = true
    await gate.open()
    expect(frames).toEqual(['idle 0', 'done 1'])
    expect(view).toHaveTextContent('caught quota exceeded')
    // Storage kept the status from before the await.
    expect(saved).toEqual(['saving'])
    errors.mockRestore()
  })

  // React issue, found by the randomized tests: when an async action held by
  // a transition writes a box that has a suspended transition write, an
  // urgent render shows the suspended value, not the committed one. useState
  // shows the committed value. Marked to fail until React fixes it.
  it.fails(
    'shows the committed value in an urgent render while a held action writes',
    async () => {
      const id = box(0)
      const { fetchUser, respond } = createFetcher()
      const user = derive((get) => fetchUser(get(id)))
      const frames: string[] = []
      let tick = () => {}
      let start: (fn: () => Promise<void>) => void = () => {}
      const Show = ({ t }: { t: number }) => {
        const value = use(id)
        useLayoutEffect(() => {
          frames.push(`${t}:${value}`)
        })
        return null
      }
      const User = () => <p>{use(useDerived(user))}</p>
      const App = () => {
        const [t, setT] = useState(0)
        const [, startTransition] = useTransition()
        tick = () => setT((n) => n + 1)
        start = (fn) => startTransition(fn)
        return (
          <>
            <Show t={t} />
            <Suspense fallback="loading">
              <User />
            </Suspense>
          </>
        )
      }
      await mount(<App />)
      await respond(0)
      // The write suspends on the fetch for 4, so 0 stays committed.
      await act(async () => setter(id)(4))
      const gate = createGate()
      const hold = action(async (_get, set) => {
        set(id, 7)
        await gate.promise
      })
      await act(async () => start(() => hold()))
      frames.length = 0
      await act(async () => tick())
      try {
        expect(frames).toEqual(['1:0'])
      } finally {
        await gate.open()
      }
    },
  )

  it('loses an update when overlapping actions read before an await', async () => {
    const { a, InTransition, start } = createPending()
    const gates = [createGate(), createGate()]
    let call = 0
    const readBefore = action(async (get, set) => {
      const n = get(a)
      await gates[call++]?.promise
      set(a, n + 1)
    })
    const view = await mount(<InTransition />)
    await act(async () => {
      start(() => readBefore())
      start(() => readBefore())
    })
    await gates[0]?.open()
    await gates[1]?.open()
    expect(view).toHaveTextContent('1,0')

    call = 0
    const later = [createGate(), createGate()]
    const readAfter = action(async (get, set) => {
      await later[call++]?.promise
      set(a, get(a) + 1)
    })
    await act(async () => {
      start(() => readAfter())
      start(() => readAfter())
    })
    await later[1]?.open()
    await later[0]?.open()
    expect(view).toHaveTextContent('3,0')
  })
})

describe.skipIf(!hasStore)('experiments: React suspending through get', () => {
  // React's store can throw from use(box) for a pending async action, or to
  // wait for entangled work. This checks the path a test can reach.
  it('waits for a pending async action at the root, so a new reader computes once after it', async () => {
    const { requests, fetchUser, respond } = createFetcher()
    const userId = box(1)
    const trigger = box(0)
    let computes = 0
    const user = derive(async (get) => {
      computes++
      return fetchUser(get(userId))
    })
    const User = () => <p>{use(useDerived(user))}</p>
    // Reads trigger until showUser is set, so the write to trigger is what
    // mounts User, with no state update in the action's lane.
    let showUser = false
    let gatekeeperRenders = 0
    const Gatekeeper = () => {
      gatekeeperRenders++
      if (!showUser) {
        use(trigger)
        return <p>idle</p>
      }
      return <User />
    }
    const view = await mount(
      <Suspense fallback={<p>loading</p>}>
        <Gatekeeper />
      </Suspense>,
    )
    const gate = createGate()
    showUser = true
    const save = action(async (_get, set) => {
      set(trigger, 1)
      set(userId, 2)
      await gate.promise
    })
    await act(async () => startTransition(() => save()))
    // React suspends at the root before rendering any reader.
    expect(gatekeeperRenders).toBe(1)
    expect(computes).toBe(0)
    expect(view).toHaveTextContent('idle')

    await gate.open()
    await respond(2)
    expect(requests).toEqual([2])
    expect(computes).toBe(1)
    expect(view).toHaveTextContent('user 2')
  })

  // A value that throws a promise suspends the render the way a store read
  // does, so this covers what the function can do with that error.
  it('shows the fallback, then the value, whatever the function does with the error', async () => {
    const gate = createGate()
    const id = box(1)
    let ready = false
    const source = derive((get) => {
      const value = get(id)
      if (!ready) {
        throw gate.promise
      }
      return value
    })
    const plain = derive((get) => get(source))
    const caught = derive((get) => {
      try {
        return get(source)
      } catch {
        return -1
      }
    })
    const loaded = derive(async (get) => get(source))
    const loadedCaught = derive(async (get) => {
      try {
        return get(source)
      } catch {
        return -1
      }
    })
    const nested = derive(async (get) => await get(loaded))
    const Value = ({ of }: { of: Derived<number> }) => useDerived(of)
    const Loaded = ({ of }: { of: Derived<Promise<number>> }) =>
      use(useDerived(of))
    const view = await mount(
      [
        <Value key="plain" of={plain} />,
        <Value key="caught" of={caught} />,
        <Loaded key="loaded" of={loaded} />,
        <Loaded key="loadedCaught" of={loadedCaught} />,
        <Loaded key="nested" of={nested} />,
      ].map((reader) => (
        <Suspense key={reader.key} fallback="-">
          {reader}
        </Suspense>
      )),
    )
    expect(view).toHaveTextContent(/^-----$/)
    ready = true
    await gate.open()
    expect(view).toHaveTextContent(/^11111$/)
  })
})

describe.skipIf(!hasStore)('experiments: what a cache check reads', () => {
  // A render reads the boxes of the last committed result first. The render
  // that switches the branch still reads the old branch's box, so one more
  // write to that box renders the component again, without a compute.
  it('stops reading a box once the branch that read it is not taken', async () => {
    const selected = box('a')
    const a = box(1)
    const b = box(2)
    let computes = 0
    const value = derive((get) => {
      computes++
      return get(selected) === 'a' ? get(a) : get(b)
    })
    let viewCalls = 0
    const View = () => {
      viewCalls++
      return <p>{useDerived(value)}</p>
    }
    const view = await mount(<View />)
    await act(async () => setter(selected)('b'))
    expect(view).toHaveTextContent('2')
    const callsBefore = viewCalls
    const computesBefore = computes
    await act(async () => setter(a)(10))
    expect(viewCalls).toBe(callsBefore + 1)
    await act(async () => setter(a)(20))
    expect(viewCalls).toBe(callsBefore + 1)
    expect(computes).toBe(computesBefore)
  })

  it('stops reading a box once a nested value no longer leads to it', async () => {
    const selected = box('a')
    const a = box(1)
    const b = box(2)
    const branch = derive((get) => get(selected))
    let computes = 0
    const value = derive((get) => {
      computes++
      return get(branch) === 'a' ? get(a) : get(b)
    })
    let viewCalls = 0
    const View = () => {
      viewCalls++
      return <p>{useDerived(value)}</p>
    }
    const view = await mount(<View />)
    await act(async () => setter(selected)('b'))
    expect(view).toHaveTextContent('2')
    const callsBefore = viewCalls
    const computesBefore = computes
    await act(async () => setter(a)(10))
    expect(viewCalls).toBe(callsBefore + 1)
    await act(async () => setter(a)(20))
    expect(viewCalls).toBe(callsBefore + 1)
    expect(computes).toBe(computesBefore)
  })
})

// React allows use only in a hook's body, so useDerived computes from chozoh's
// latest values, then reads the boxes with use to check them.
describe.skipIf(!hasStore)('experiments: guessed values', () => {
  // Shows a derived value for the first time while a write to its box is
  // suspended, so the screen shows an older value than the latest.
  const mountDuringWrite = async (fn: (id: number) => string) => {
    const id = box(1)
    const gate = createGate()
    const computed: number[] = []
    const label = derive((get) => {
      const value = get(id)
      computed.push(value)
      return fn(value)
    })
    let show = () => {}
    const Holder = () => {
      const value = use(id)
      if (value === 2) {
        use(gate.promise)
      }
      return <i>{value}:</i>
    }
    const Label = () => <b>{useDerived(label)}</b>
    const App = () => {
      const [shown, setShown] = useState(false)
      show = () => setShown(true)
      return (
        <>
          <Suspense fallback="loading">
            <Holder />
          </Suspense>
          {shown && <Label />}
        </>
      )
    }
    const view = await mount(<App />)
    await act(async () => setter(id)(2))
    await act(async () => show())
    return { view, gate, computed }
  }

  it('computes once on mount and once per write, whatever the number of boxes', async () => {
    const boxes = [box(1), box(2), box(3)] as const
    let computes = 0
    const sum = derive((get) => {
      computes++
      return boxes.reduce((total, b) => total + get(b), 0)
    })
    const Sum = () => <p>{useDerived(sum)}</p>
    const view = await mount(<Sum />)
    expect(view).toHaveTextContent('6')
    expect(computes).toBe(1)
    await act(async () => setter(boxes[0])(10))
    expect(view).toHaveTextContent('15')
    expect(computes).toBe(2)
  })

  it('computes for the latest value too when a first reader shows an older one', async () => {
    const { view, gate, computed } = await mountDuringWrite((id) => `n${id}`)
    expect(view).toHaveTextContent('1:n1')
    // The guess, the value shown, then the suspended write's own render.
    expect(computed).toEqual([2, 1, 2])
    await gate.open()
    expect(view).toHaveTextContent('2:n2')
    expect(computed).toEqual([2, 1, 2])
  })

  it('handles a rejection of a dropped result', async () => {
    const listeners = process.listeners('unhandledRejection')
    const unhandled = vi.fn()
    process.removeAllListeners('unhandledRejection')
    process.on('unhandledRejection', unhandled)
    const id = box(1)
    const gate = createGate()
    const requests: number[] = []
    const user = derive(async (get) => {
      const value = get(id)
      requests.push(value)
      if (value === 2) {
        throw new Error('not shown')
      }
      return `user ${value}`
    })
    const page = derive((get) => ({ user: get(user) }))
    let show = () => {}
    const Holder = () => {
      const value = use(id)
      if (value === 2) {
        use(gate.promise)
      }
      return <i>{value}:</i>
    }
    const Page = () => <b>{use(useDerived(page).user)}</b>
    const App = () => {
      const [shown, setShown] = useState(false)
      show = () => setShown(true)
      return (
        <>
          <Suspense fallback="loading">
            <Holder />
          </Suspense>
          {shown && (
            <Suspense fallback="loading">
              <Page />
            </Suspense>
          )}
        </>
      )
    }
    const view = await mount(<App />)
    await act(async () => setter(id)(2))
    await act(async () => show())
    // Node reports unhandled rejections after microtasks.
    await new Promise((resolve) => setTimeout(resolve))
    process.removeAllListeners('unhandledRejection')
    listeners.forEach((listener) => process.on('unhandledRejection', listener))
    expect(view).toHaveTextContent('1:user 1')
    expect(requests.slice(0, 2)).toEqual([2, 1])
    expect(unhandled).not.toHaveBeenCalled()
  })

  it('drops a result computed from the values of two versions', async () => {
    const both = box(false)
    const a = box(1)
    const b = box(1)
    const gate = createGate()
    const computed: string[] = []
    const label = derive((get) => {
      const value = get(both) ? `${get(a)}-${get(b)}` : `${get(a)}`
      computed.push(value)
      return value
    })
    const Holder = () => {
      const value = use(a)
      if (value === 2) {
        use(gate.promise)
      }
      return null
    }
    const shown: string[] = []
    const Label = () => {
      const value = useDerived(label)
      useEffect(() => {
        shown.push(value)
      }, [value])
      return <b>{value}</b>
    }
    const view = await mount(
      <Suspense fallback="loading">
        <Holder />
        <Label />
      </Suspense>,
    )
    const setBoth = action((_get, set) => {
      set(a, 2)
      set(b, 2)
    })
    await act(async () => setBoth())
    computed.length = 0
    await act(async () => setter(both)(true))
    expect(view).toHaveTextContent(/^1-1$/)
    // a is read at the version shown, b is guessed at its latest value.
    expect(computed.slice(0, 2)).toEqual(['1-2', '1-1'])
    await gate.open()
    expect(view).toHaveTextContent(/^2-2$/)
    expect(shown).toEqual(['1', '1-1', '2-2'])
  })

  it('ignores an error from a latest value the render does not show', async () => {
    const { view, computed } = await mountDuringWrite((id) => {
      if (id === 2) {
        throw new Error('not shown')
      }
      return `n${id}`
    })
    expect(view).toHaveTextContent('1:n1')
    expect(computed).toEqual([2, 1, 2])
  })
})

describe.skipIf(!hasStore)('experiments: results from outside render', () => {
  it('reuses a fetch started outside render once the value has committed', async () => {
    const { requests, fetchUser, respond } = createFetcher()
    const userId = box(1)
    const user = derive(async (get) => fetchUser(get(userId)))
    const User = () => <p>{use(useDerived(user))}</p>
    // A subscription computes the value, and starts its fetch, at once.
    const unsubscribe = subscribe(user, () => {})
    expect(requests).toEqual([1])
    const view = await mount(
      <Suspense fallback={<p>loading</p>}>
        <User />
      </Suspense>,
    )
    // Before the first commit, a render does not read the latest result, as
    // on the server, so it fetches again.
    expect(requests).toEqual([1, 1])
    await respond(1)
    expect(view).toHaveTextContent('user 1')

    // After it, a fetch an action starts is the one the render uses.
    await act(async () =>
      action((get, set) => {
        set(userId, 2)
        get(user)
      })(),
    )
    await respond(2)
    expect(view).toHaveTextContent('user 2')
    expect(requests).toEqual([1, 1, 2])
    unsubscribe()
  })
})

describe.skipIf(!hasStore)('experiments: diamonds', () => {
  it('computes each value in a diamond once per version in render', async () => {
    const x = box(1)
    const runs = { left: 0, right: 0, both: 0 }
    const left = derive((get) => (runs.left++, get(x) + 1))
    const right = derive((get) => (runs.right++, get(x) * 10))
    const both = derive((get) => (runs.both++, `${get(left)},${get(right)}`))
    const Both = () => <p>{useDerived(both)}</p>
    const view = await mount(
      <>
        <Both />
        <Both />
      </>,
    )
    await act(async () => setter(x)(2))
    expect(view).toHaveTextContent('3,203,20')
    expect(runs).toEqual({ left: 2, right: 2, both: 2 })
  })
})

describe.skipIf(!hasStore)('experiments: deep nesting', () => {
  // Each value adds one to the one before it, and the first reads the box.
  const createChain = (depth: number) => {
    const source = box(0)
    const counts = { computes: 0 }
    let last: Derived<number> = derive(
      (get) => (counts.computes++, get(source)),
    )
    for (let i = 1; i < depth; i++) {
      const prev = last
      last = derive((get) => (counts.computes++, get(prev) + 1))
    }
    return { source, last, counts }
  }

  it('reads a chain of 1000 values with one compute each per version', async () => {
    const { source, last, counts } = createChain(1000)
    const Show = () => <p>{useDerived(last)}</p>
    const view = await mount(<Show />)
    await act(async () => setter(source)(1))
    expect(view).toHaveTextContent('1000')
    expect(counts.computes).toBe(2000)
    // After a commit, an action reads the committed results.
    const read = action((get) => get(last))
    expect(read()).toBe(1000)
    // A read outside render computes the next version, and the render that
    // follows reuses it.
    const writeAndRead = action((get, set) => {
      set(source, 2)
      return get(last)
    })
    await act(async () => expect(writeAndRead()).toBe(1001))
    expect(view).toHaveTextContent('1001')
    expect(counts.computes).toBe(3000)
  })

  it('reads 40 layers of diamonds with one compute per value per version', async () => {
    const source = box(1)
    const counts = { computes: 0 }
    let x: Derived<number> = derive((get) => (counts.computes++, get(source)))
    let y: Derived<number> = derive((get) => (counts.computes++, get(source)))
    for (let i = 0; i < 40; i++) {
      const [px, py] = [x, y]
      x = derive((get) => (counts.computes++, (get(px) + get(py)) % 1000))
      y = derive((get) => (counts.computes++, (get(px) * 3 + get(py)) % 1000))
    }
    const last = x
    const Show = () => <p>{useDerived(last)}</p>
    await mount(<Show />)
    await act(async () => setter(source)(2))
    // The last y is never read, so 81 values compute for each version.
    expect(counts.computes).toBe(2 * 81)
    expect(action((get) => get(last))()).toBe(392)
  })

  it('keeps a few versions of each value alive, whatever the number of writes', async () => {
    const collectGarbage = async () => {
      const v8 = await import('node:v8')
      const vm = await import('node:vm')
      v8.setFlagsFromString('--expose-gc')
      const gc = vm.runInNewContext('gc') as () => void
      for (let i = 0; i < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 0))
        gc()
      }
    }
    const depth = 50
    const results: WeakRef<object>[] = []
    const keep = <T extends object>(result: T) => {
      results.push(new WeakRef(result))
      return result
    }
    const source = box(0)
    let last: Derived<{ n: number }> = derive((get) => keep({ n: get(source) }))
    for (let i = 1; i < depth; i++) {
      const prev = last
      last = derive((get) => keep({ n: get(prev).n + 1 }))
    }
    const alive = () => results.filter((result) => result.deref()).length
    const Show = () => <p>{useDerived(last).n}</p>
    const { show } = createContainer()
    await act(async () => show(<Show />))
    for (let i = 1; i <= 200; i++) {
      await act(async () => setter(source)(i))
    }
    await collectGarbage()
    expect(results.length).toBe(201 * depth)
    expect(alive()).toBeLessThanOrEqual(4 * depth)
    // Once unmounted, the committed slot of each value is all that's left.
    await act(async () => show(null))
    await collectGarbage()
    expect(alive()).toBe(depth)
  })
})

describe.skipIf(!hasStore)('experiments: first readers', () => {
  it('fetches a first reader again on each urgent commit during its transition', async () => {
    const { requests, fetchUser, respond } = createFetcher()
    const show = box(false)
    const userId = box(1)
    const user = derive(async (get) => fetchUser(get(userId)))
    let bump = () => {}
    const User = () => <p>{use(useDerived(user))}</p>
    const Gate = () => (use(show) ? <User /> : <p>idle</p>)
    const App = () => {
      const [tick, setTick] = useState(0)
      bump = () => setTick((n) => n + 1)
      return (
        <>
          <p>tick {tick}</p>
          <Suspense fallback={<p>loading</p>}>
            <Gate />
          </Suspense>
        </>
      )
    }
    const view = await mount(<App />)
    // The first reader suspends in the store transition, which keeps showing
    // the old content.
    await act(async () => setter(show)(true))
    expect(requests).toEqual([1])
    // Each urgent commit moves the transition to a new lane, which drops its
    // cache() entries. Nothing has committed, so no slot holds the result.
    for (let i = 0; i < 3; i++) {
      await act(async () => bump())
    }
    expect(view).toHaveTextContent('tick 3idle')
    expect(requests).toEqual([1, 1, 1, 1])
    await respond(1)
    expect(view).toHaveTextContent('tick 3user 1')
  })

  // An action writes a shown box and a box nothing reads yet, like the text
  // of a closed dialog. The fetch for the shown box holds both.
  const createUnreadPair = () => {
    const { fetchUser, respond } = createFetcher()
    const id = box(0)
    const note = box('old')
    const user = derive((get) => fetchUser(get(id)))
    const save = action((_get, set) => {
      set(id, 1)
      set(note, 'new')
    })
    const frames: string[] = []
    let tick = () => {}
    let open = () => {}
    const User = ({ t }: { t: number }) => (
      <p>
        {t} {use(useDerived(user))}
      </p>
    )
    const Note = () => {
      const value = use(note)
      useLayoutEffect(() => {
        frames.push(value)
      })
      return <p>{value}</p>
    }
    const App = () => {
      const [t, setT] = useState(0)
      const [shown, setShown] = useState(false)
      tick = () => setT((n) => n + 1)
      open = () => setShown(true)
      return (
        <>
          <Suspense fallback="loading">
            <User t={t} />
          </Suspense>
          {shown && <Note />}
        </>
      )
    }
    return {
      app: <App />,
      respond,
      save,
      frames,
      tick: () => tick(),
      open: () => open(),
    }
  }

  it('mounts a first reader at the committed value while a write in its event suspends', async () => {
    const { app, respond, save, frames, open } = createUnreadPair()
    const view = await mount(app)
    await respond(0)
    await act(async () => save())
    await act(async () => open())
    expect(frames).toEqual(['old'])
    await respond(1)
    expect(view).toHaveTextContent('0 user 1new')
  })

  it.fails(
    'mounts a first reader at the committed value after an urgent render during that write',
    async () => {
      const { app, respond, save, frames, tick, open } = createUnreadPair()
      await mount(app)
      await respond(0)
      await act(async () => save())
      // The urgent render moves the suspended write to a new lane. React
      // carries over the committed value only for boxes a mounted component
      // read, so the note's is gone.
      await act(async () => tick())
      await act(async () => open())
      expect(frames).toEqual(['old'])
    },
  )

  it('computes once in a hidden Activity, and once per write while hidden', async () => {
    const { Activity } = React as unknown as {
      Activity: React.ComponentType<{
        mode: 'visible' | 'hidden'
        children: React.ReactNode
      }>
    }
    const count = box(1)
    let computes = 0
    const doubled = derive((get) => {
      computes++
      return get(count) * 2
    })
    const { requests, fetchUser, respond } = createFetcher()
    const user = derive(async (get) => fetchUser(get(count)))
    let bump = () => {}
    let setMode = (_mode: 'visible' | 'hidden') => {}
    const Label = ({ tick }: { tick: number }) => (
      <p>
        {useDerived(doubled)}:{tick}
      </p>
    )
    const User = () => <p>{use(useDerived(user))}</p>
    const App = () => {
      const [tick, setTick] = useState(0)
      const [mode, setModeState] = useState<'visible' | 'hidden'>('hidden')
      bump = () => setTick((n) => n + 1)
      setMode = setModeState
      return (
        <>
          <p>tick {tick}</p>
          <Activity mode={mode}>
            <Label tick={tick} />
            <Suspense fallback={<p>loading</p>}>
              <User />
            </Suspense>
          </Activity>
        </>
      )
    }
    const view = await mount(<App />)
    for (let i = 0; i < 3; i++) {
      await act(async () => bump())
    }
    expect(computes).toBe(1)
    expect(requests).toEqual([1])
    await respond(1)
    await act(async () => setMode('visible'))
    expect(view).toHaveTextContent('tick 32:3user 1')
    await act(async () => setMode('hidden'))
    await act(async () => setter(count)(2))
    await act(async () => bump())
    expect(computes).toBe(2)
    expect(requests).toEqual([1, 2])
    await respond(2)
    await act(async () => setMode('visible'))
    expect(view).toHaveTextContent('tick 44:4user 2')
    expect([computes, requests]).toEqual([2, [1, 2]])
  })
})

describe.skipIf(!hasStore)('experiments: storage in an effect', () => {
  const { Activity } = React as unknown as {
    Activity: React.ComponentType<{
      mode: 'visible' | 'hidden'
      children: React.ReactNode
    }>
  }
  // Mounts a component that makes a box and attaches storage in an effect,
  // then hides and shows it once.
  const mountHideShow = async (useAttach: (draft: Box<string>) => void) => {
    let draft!: Box<string>
    const Draft = () => {
      const [state] = useState(() => box(''))
      draft = state
      useAttach(state)
      return <p>{use(state)}</p>
    }
    const { container, show } = createContainer()
    for (const mode of ['visible', 'hidden', 'visible'] as const) {
      await act(async () =>
        show(
          <Activity mode={mode}>
            <Draft />
          </Activity>,
        ),
      )
    }
    return { view: container, draft }
  }
  const createStorage = () => ({
    getItem: (): string | undefined => 'stored',
    setItem: vi.fn<(key: string, value: string) => void>(),
  })

  it('attaches again each time the effect runs again, and saves the same value each time', async () => {
    const storage = createStorage()
    const { view, draft } = await mountHideShow((state) => {
      useEffect(() => {
        withStorage(state, 'draft', { storage })
      }, [state])
    })
    expect(view).toHaveTextContent('stored')
    storage.setItem.mockClear()
    await act(async () => setter(draft)('new'))
    expect(view).toHaveTextContent('new')
    expect(storage.setItem.mock.calls).toEqual([
      ['draft', 'new'],
      ['draft', 'new'],
    ])
  })

  it('attaches once with a ref as the guard', async () => {
    const storage = createStorage()
    const { view, draft } = await mountHideShow((state) => {
      const attached = useRef(false)
      useEffect(() => {
        if (!attached.current) {
          attached.current = true
          withStorage(state, 'draft', { storage })
        }
      }, [state])
    })
    expect(view).toHaveTextContent('stored')
    await act(async () => setter(draft)('new'))
    expect(view).toHaveTextContent('new')
    expect(storage.setItem.mock.calls).toEqual([['draft', 'new']])
  })
})

describe.skipIf(!hasStore || !debugTools)('experiments: React DevTools', () => {
  it('shows each box read, and a derived value’s result', async () => {
    const count = box(1)
    const price = box(100)
    const total = derive((get) => ({ total: get(price) * get(count) }))
    const Counter = () => <p>{use(count)}</p>
    const Total = () => <p>{useDerived(total).total}</p>
    const container = await mount(
      <>
        <Counter />
        <Total />
      </>,
    )
    await act(async () => setter(count)(2))
    expect(container).toHaveTextContent('2200')
    expect(inspectHooks(container, Counter)).toEqual([
      { name: 'Store', value: 2, subHooks: [] },
    ])
    expect(inspectHooks(container, Total)).toEqual([
      {
        name: 'Derived',
        value: { total: 200 },
        subHooks: [
          { name: 'Store', value: 100, subHooks: [] },
          { name: 'Store', value: 2, subHooks: [] },
          { name: 'LayoutEffect', value: expect.any(Function), subHooks: [] },
        ],
      },
    ])
  })
})
