import React, { Suspense, act, use, useState } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { action, box, derive, useDerived } from 'zustand/chozoh'
import type { Box, Derived } from 'zustand/chozoh'

// Experiments on Fast Refresh: editing a component should keep what chozoh
// holds, as React keeps state. They need React's experimental store
// (react/react#38728) and react-refresh, and are skipped without them.
const hasStore = 'unstable_createStore' in React

// The parts of react-refresh/runtime these experiments use.
type RefreshRuntime = {
  injectIntoGlobalHook: (globalObject: object) => void
  register: (type: unknown, id: string) => void
  setSignature: (type: unknown, key: string) => void
  performReactRefresh: () => unknown
}

// A variable specifier, so runs without react-refresh still load this file.
const runtimeModule = 'react-refresh/runtime'
const refresh: RefreshRuntime | undefined = hasStore
  ? await import(/* @vite-ignore */ runtimeModule).then(
      (m) => m.default ?? m,
      () => undefined,
    )
  : undefined
// The runtime hooks in before react-dom loads, as a dev server does.
refresh?.injectIntoGlobalHook(globalThis)
const { createRoot } = await import('react-dom/client')

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const roots: Root[] = []
afterEach(() => {
  roots.splice(0).forEach((root) => act(() => root.unmount()))
})

const mount = async (element: React.ReactNode) => {
  const container = document.createElement('div')
  const root = createRoot(container)
  roots.push(root)
  const show = () => root.render(element)
  await act(async () => show())
  return container
}

const setter = <T,>(b: Box<T>) => action((_get, set, value: T) => set(b, value))

// Registers a version of a component, as saving its file does. The signature
// stands for the hooks the Babel plugin finds; a new one means they changed.
const define = <P extends object>(
  id: string,
  Component: React.FC<P>,
  signature = '',
) => {
  refresh!.setSignature(Component, signature)
  refresh!.register(Component, id)
  return Component
}

// Swaps in the versions registered since the last refresh.
const patch = () => act(async () => void refresh!.performReactRefresh())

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

describe.skipIf(!refresh)('experiments: Fast Refresh', () => {
  it('keeps module-level boxes and derived results when a component is edited', async () => {
    const count = box(1)
    let computes = 0
    const doubled = derive((get) => {
      computes++
      return get(count) * 2
    })
    const edit = (label: string) => {
      const Doubled = () => (
        <p>
          {label}:{use(count)}:{useDerived(doubled)}
        </p>
      )
      return define('Doubled', Doubled)
    }
    const Doubled = edit('v1')
    const container = await mount(<Doubled />)
    await act(async () => setter(count)(2))
    expect(container).toHaveTextContent('v1:2:4')
    const before = computes

    edit('v2')
    await patch()
    expect(container).toHaveTextContent('v2:2:4')
    expect(computes).toBe(before)
  })

  it('keeps an async result through an edit, with no refetch and no fallback', async () => {
    const userId = box(1)
    const { requests, fetchUser, respond } = createFetcher()
    const user = derive((get) => fetchUser(get(userId)))
    const fallbacks: string[] = []
    const Fallback = () => {
      fallbacks.push('loading')
      return <p>loading</p>
    }
    const edit = (label: string) => {
      const User = () => (
        <p>
          {label}:{use(useDerived(user))}
        </p>
      )
      return define('User', User)
    }
    const User = edit('v1')
    const container = await mount(
      <Suspense fallback={<Fallback />}>
        <User />
      </Suspense>,
    )
    await respond(1)
    expect(container).toHaveTextContent('v1:user 1')
    expect(fallbacks).toEqual(['loading'])

    edit('v2')
    await patch()
    expect(container).toHaveTextContent('v2:user 1')
    expect(requests).toEqual([1])
    expect(fallbacks).toEqual(['loading'])
  })

  it('keeps boxes created in useState through an edit, and makes new ones when the hooks change', async () => {
    type Boxes = { n: Box<number>; tenfold: Derived<number> }
    const created: Boxes[] = []
    // onCreate comes in as a prop: the React Compiler moves an initializer
    // that reads only outer variables out of a nested component, losing them.
    const edit = (label: string, signature: string) => {
      const Counter = ({ onCreate }: { onCreate: (made: Boxes) => void }) => {
        const [boxes] = useState(() => {
          const n = box(0)
          const made = { n, tenfold: derive((get) => get(n) * 10) }
          onCreate(made)
          return made
        })
        return (
          <p>
            {label}:{use(boxes.n)}:{useDerived(boxes.tenfold)}
          </p>
        )
      }
      return define('Counter', Counter, signature)
    }
    const Counter = edit('v1', 'useState{[boxes]}')
    const container = await mount(
      <Counter onCreate={(made) => created.push(made)} />,
    )
    await act(async () => setter(created[0]!.n)(3))
    expect(container).toHaveTextContent('v1:3:30')

    edit('v2', 'useState{[boxes]}')
    await patch()
    expect(container).toHaveTextContent('v2:3:30')
    expect(created).toHaveLength(1)

    // Changed hooks remount the component, which resets its state.
    edit('v3', 'useState{[boxes]}\nuseRef{}')
    await patch()
    expect(container).toHaveTextContent('v3:0:0')
    expect(created).toHaveLength(2)
    await act(async () => setter(created[0]!.n)(5))
    expect(container).toHaveTextContent('v3:0:0')
  })

  it('shows the committed value on an edit during a pending write, fetching each value once', async () => {
    const userId = box(1)
    const { requests, fetchUser, respond } = createFetcher()
    const user = derive((get) => fetchUser(get(userId)))
    const edit = (label: string) => {
      const Pending = () => (
        <p>
          {label}:{use(useDerived(user))}
        </p>
      )
      return define('Pending', Pending)
    }
    const Pending = edit('v1')
    const container = await mount(
      <Suspense fallback={<p>loading</p>}>
        <Pending />
      </Suspense>,
    )
    await respond(1)
    await act(async () => setter(userId)(2))
    expect(container).toHaveTextContent('v1:user 1')
    expect(requests).toEqual([1, 2])

    // Fast Refresh renders urgently, while the write is still pending.
    edit('v2')
    await patch()
    expect(container).toHaveTextContent('v2:user 1')
    expect(requests).toEqual([1, 2])

    await respond(2)
    expect(container).toHaveTextContent('v2:user 2')
    expect(requests).toEqual([1, 2])
  })
})
