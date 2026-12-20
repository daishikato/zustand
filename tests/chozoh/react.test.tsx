import React, { Suspense, act, use, useState } from 'react'
import { PassThrough } from 'node:stream'
import { createRoot, hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { renderToPipeableStream } from 'react-dom/server.node'
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import {
  action,
  box,
  derive,
  unstable_bindBoxApi,
  useDerived,
} from 'zustand/chozoh'
import type { Box } from 'zustand/chozoh'
import { withStorage } from 'zustand/chozoh/utils'

// These tests need React's experimental store (react/react#38728), which no
// published React has yet. Without it, they are skipped.
const hasStore = 'unstable_createStore' in React

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const roots: (() => void)[] = []
afterEach(() => {
  roots.splice(0).forEach((unmount) => act(unmount))
})

const mount = async (element: React.ReactNode) => {
  const container = document.createElement('div')
  const root = createRoot(container)
  roots.push(() => root.unmount())
  // root.render is React's, not Testing Library's.
  // eslint-disable-next-line testing-library/no-unnecessary-act
  await act(async () => root.render(element))
  return container
}

const setter = <T,>(b: Box<T>) => action((_get, set, value: T) => set(b, value))

// A fetch stand-in whose requests are resolved by the test.
const createFetcher = () => {
  const requests: number[] = []
  const resolvers = new Map<number, (name: string) => void>()
  const fetchUser = (id: number) => {
    requests.push(id)
    return new Promise<string>((resolve) => resolvers.set(id, resolve))
  }
  const respond = (id: number) =>
    act(async () => resolvers.get(id)?.(`user ${id}`))
  return { requests, fetchUser, respond }
}

describe.skipIf(!hasStore)('zustand/chozoh with React', () => {
  it('renders a box with use and updates it from an action', async () => {
    const count = box(0)
    const increment = action((get, set) => set(count, get(count) + 1))
    const Counter = () => <p>{use(count)}</p>
    const view = await mount(<Counter />)
    expect(view).toHaveTextContent('0')
    await act(async () => increment())
    expect(view).toHaveTextContent('1')
  })

  it('makes the box’s own set throw', () => {
    const count = box(0) as unknown as { set: (value: number) => void }
    expect(() => count.set(1)).toThrow('Write boxes with an action')
  })

  it('shares one derived result across components and renders', async () => {
    const price = box(100)
    const quantity = box(2)
    const compute = vi.fn((get) => ({ total: get(price) * get(quantity) }))
    const total = derive<{ total: number }>(compute)
    const results: { total: number }[] = []
    const Total = () => {
      const result = useDerived(total)
      results.push(result)
      return <p>{result.total}</p>
    }
    let bump = () => {}
    const App = () => {
      const [tick, setTick] = useState(0)
      bump = () => setTick((n) => n + 1)
      return (
        <>
          <Total key={`a${tick}`} />
          <Total key={`b${tick}`} />
        </>
      )
    }
    const view = await mount(<App />)
    expect(view).toHaveTextContent('200200')
    await act(async () => bump())
    expect(compute).toHaveBeenCalledTimes(1)
    expect(new Set(results).size).toBe(1)

    await act(async () => setter<number>(quantity)(3))
    expect(view).toHaveTextContent('300300')
    expect(compute).toHaveBeenCalledTimes(2)
  })

  it('keeps an async result on mount and across renders', async () => {
    const { requests, fetchUser, respond } = createFetcher()
    const userId = box(1)
    const user = derive(async (get) => fetchUser(get(userId)))
    let bump = () => {}
    const User = () => {
      const [tick, setTick] = useState(0)
      bump = () => setTick((n) => n + 1)
      return (
        <p>
          {use(useDerived(user))} {tick}
        </p>
      )
    }
    const view = await mount(
      <Suspense fallback={<p>loading</p>}>
        <User />
      </Suspense>,
    )
    expect(view).toHaveTextContent('loading')
    await respond(1)
    expect(view).toHaveTextContent('user 1 0')
    await act(async () => bump())
    expect(view).toHaveTextContent('user 1 1')
    expect(requests).toEqual([1])
  })

  it('keeps the shown result during an urgent render while a transition is pending', async () => {
    const { requests, fetchUser, respond } = createFetcher()
    const userId = box(1)
    const user = derive(async (get) => fetchUser(get(userId)))
    let bump = () => {}
    const User = () => {
      const [tick, setTick] = useState(0)
      bump = () => setTick((n) => n + 1)
      return (
        <p>
          {use(useDerived(user))} {tick}
        </p>
      )
    }
    const view = await mount(
      <Suspense fallback={<p>loading</p>}>
        <User />
      </Suspense>,
    )
    await respond(1)
    expect(view).toHaveTextContent('user 1 0')

    // A box write is a transition, so the old screen stays while user 2 loads.
    await act(async () => setter<number>(userId)(2))
    expect(requests).toEqual([1, 2])
    expect(view).toHaveTextContent('user 1 0')

    // An urgent render meanwhile reads userId 1 and reuses the shown result.
    await act(async () => bump())
    expect(view).toHaveTextContent('user 1 1')
    expect(requests).toEqual([1, 2])

    await respond(2)
    expect(view).toHaveTextContent('user 2 1')
    expect(requests).toEqual([1, 2])

    // Only the result on screen is kept, so going back fetches again.
    await act(async () => setter<number>(userId)(1))
    expect(requests).toEqual([1, 2, 1])
  })

  it('keeps a nested async result when another source changes', async () => {
    const { requests, fetchUser, respond } = createFetcher()
    const userId = box(1)
    const locale = box('en')
    const user = derive(async (get) => fetchUser(get(userId)))
    const greeting = derive(async (get) => {
      const prefix = get(locale)
      return `${prefix}: ${await get(user)}`
    })
    const Greeting = () => <p>{use(useDerived(greeting))}</p>
    const view = await mount(
      <Suspense fallback={<p>loading</p>}>
        <Greeting />
      </Suspense>,
    )
    await respond(1)
    expect(view).toHaveTextContent('en: user 1')
    await act(async () => setter<string>(locale)('fr'))
    expect(view).toHaveTextContent('fr: user 1')
    expect(requests).toEqual([1])
  })

  it('shows the inner value’s result when an outer value remounts', async () => {
    const requests: number[] = []
    const fetchUser = (id: number) => {
      const n = requests.push(id)
      return Promise.resolve(`user ${id} #${n}`)
    }
    const userId = box(1)
    const user = derive(async (get) => fetchUser(get(userId)))
    const alias = derive((get) => get(user))
    let showAlias = (_show: boolean) => {}
    const User = () => <p>{use(useDerived(user))}</p>
    const Alias = () => <p>alias {use(useDerived(alias))}</p>
    const App = () => {
      const [show, setShow] = useState(true)
      showAlias = setShow
      return (
        <>
          <User />
          {show && <Alias />}
        </>
      )
    }
    const view = await mount(
      <Suspense fallback={<p>loading</p>}>
        <App />
      </Suspense>,
    )
    expect(view).toHaveTextContent('user 1 #1alias user 1 #1')
    await act(async () => showAlias(false))
    await act(async () => setter<number>(userId)(2))
    await act(async () => setter<number>(userId)(1))
    expect(view).toHaveTextContent('user 1 #3')
    await act(async () => showAlias(true))
    expect(view).toHaveTextContent('user 1 #3alias user 1 #3')
    expect(requests).toEqual([1, 2, 1])
  })

  it('never shares a module-level result between server requests', () => {
    const count = box(1)
    let runs = 0
    const label = derive((get) => `${get(count)}:${++runs}`)
    const Label = () => <p>{useDerived(label)}</p>
    expect(renderToString(<Label />)).toBe('<p>1:1</p>')
    expect(renderToString(<Label />)).toBe('<p>1:2</p>')
  })

  it('never shares a result read outside render between server requests', () => {
    const count = box(1)
    let runs = 0
    const label = derive((get) => `${get(count)}:${++runs}`)
    // Module-level code, such as a subscription, reads it outside render.
    expect(action((get) => get(label))()).toBe('1:1')
    const Label = () => <p>{useDerived(label)}</p>
    expect(renderToString(<Label />)).toBe('<p>1:2</p>')
    expect(renderToString(<Label />)).toBe('<p>1:3</p>')
  })

  it('fetches once per request when server requests stream at the same time', async () => {
    const answers: ((name: string) => void)[] = []
    const userId = box(1)
    const user = derive(async (get) => {
      get(userId)
      return new Promise<string>((resolve) => answers.push(resolve))
    })
    const User = ({ tag }: { tag: string }) => (
      <p>
        {tag}:{use(useDerived(user))}
      </p>
    )
    const App = () => (
      <Suspense fallback={<p>loading</p>}>
        <User tag="a" />
        <User tag="b" />
      </Suspense>
    )
    const request = () =>
      new Promise<string>((resolve, reject) => {
        let html = ''
        const out = new PassThrough()
        out.on('data', (chunk) => (html += chunk))
        out.on('end', () => resolve(html))
        const { pipe } = renderToPipeableStream(<App />, {
          onShellReady: () => pipe(out),
          onError: reject,
        })
      })
    const wait = () => new Promise((resolve) => setTimeout(resolve, 10))
    const first = request()
    await wait()
    const second = request()
    await wait()
    // Both components of a request share one fetch.
    expect(answers.length).toBe(2)
    answers[1]!('second')
    await wait()
    answers[0]!('first')
    const text = (html: string) => html.replace(/<!-- -->/g, '')
    expect(text(await first)).toContain('<p>a:first</p><p>b:first</p>')
    expect(text(await second)).toContain('<p>a:second</p><p>b:second</p>')
    expect(answers.length).toBe(2)
  })

  it('hydrates a derived value from initial values, then shows the latest', async () => {
    const count = box(1)
    const doubled = derive((get) => get(count) * 2)
    const Doubled = () => <p>{useDerived(doubled)}</p>
    const container = document.createElement('div')
    container.innerHTML = renderToString(<Doubled />)
    // A value loaded on the client before hydration, as withStorage does.
    setter<number>(count)(5)
    const errors: unknown[] = []
    await act(async () => {
      const root = hydrateRoot(container, <Doubled />, {
        onRecoverableError: (error) => errors.push(error),
      })
      roots.push(() => root.unmount())
    })
    expect(errors).toEqual([])
    expect(container).toHaveTextContent('10')
  })
})

describe('types', () => {
  it('lets use accept only React boxes', () => {
    const otherBox = unstable_bindBoxApi(
      () => ({}),
      () => {},
    )
    // Never rendered: tsc checks the calls.
    const TypeChecks = () => {
      // @ts-expect-error a box of another binding isn't a React store
      use(otherBox(0))
      const count = withStorage(box(0), 'count')
      expectTypeOf(count).toEqualTypeOf<Box<number>>()
      return use(count)
    }
    expect(TypeChecks).toBeTypeOf('function')
  })
})
