import React, { Suspense, act, createContext, use, useState } from 'react'
import { PassThrough } from 'node:stream'
import { createRoot, hydrateRoot } from 'react-dom/client'
import { renderToString } from 'react-dom/server'
import { renderToPipeableStream } from 'react-dom/server.node'
import {
  afterEach,
  describe,
  expect,
  expectTypeOf,
  it,
  onTestFinished,
  vi,
} from 'vitest'
import {
  action,
  box,
  derive,
  subscribe,
  unstable_bindBoxApi,
  useDerived,
} from 'zustand/chozoh'
import type { Box, Derived } from 'zustand/chozoh'
import { withDevtools, withStorage } from 'zustand/chozoh/utils'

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

// Streams a server render and resolves with the whole HTML.
const streamHtml = (element: React.ReactNode) =>
  new Promise<string>((resolve, reject) => {
    let html = ''
    const out = new PassThrough()
    out.on('data', (chunk) => (html += chunk))
    out.on('end', () => resolve(html))
    const { pipe } = renderToPipeableStream(element, {
      onShellReady: () => pipe(out),
      onError: reject,
    })
  })
const wait = () => new Promise((resolve) => setTimeout(resolve, 10))
// Drops the separators React puts between adjacent text.
const text = (html: string) => html.replace(/<!-- -->/g, '')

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

  it('leaves the box’s own set as React’s, outside chozoh', async () => {
    const count = box(0)
    const reactStore = count as unknown as { set: (value: number) => void }
    const callback = vi.fn()
    subscribe(count, callback)
    const Counter = () => <p>{use(count)}</p>
    const view = await mount(<Counter />)
    // React's own set reaches use, but not actions or subscribers.
    await act(async () => reactStore.set(5))
    expect(view).toHaveTextContent('5')
    expect(action((get) => get(count))()).toBe(0)
    expect(callback).not.toHaveBeenCalled()
    // Writing with an action brings them back in step.
    await act(async () => setter(count)(1))
    expect(view).toHaveTextContent('1')
    expect(action((get) => get(count))()).toBe(1)
    expect(callback).toHaveBeenCalledWith(1)
  })

  it('reports a derived value’s result to React DevTools', async () => {
    const count = box(2)
    const doubled = derive((get) => ({ value: get(count) * 2 }))
    const debugValue = vi.spyOn(React, 'useDebugValue')
    onTestFinished(() => debugValue.mockRestore())
    const Doubled = () => <p>{useDerived(doubled).value}</p>
    const view = await mount(<Doubled />)
    expect(view).toHaveTextContent('4')
    expect(debugValue).toHaveBeenLastCalledWith({ value: 4 })
    await act(async () => setter(count)(3))
    expect(debugValue).toHaveBeenLastCalledWith({ value: 6 })
  })

  it('shows a jump from Redux DevTools on screen', async () => {
    let dispatch = (_message: unknown) => {}
    const send = vi.fn()
    vi.stubGlobal('__REDUX_DEVTOOLS_EXTENSION__', {
      connect: () => ({
        init: () => {},
        send,
        subscribe: (listener: typeof dispatch) => {
          dispatch = listener
        },
      }),
    })
    onTestFinished(() => {
      vi.unstubAllGlobals()
    })
    const count = withDevtools(box(0), 'count')
    const Counter = () => <p>{use(count)}</p>
    const view = await mount(<Counter />)
    await act(async () => setter(count)(1))
    expect(view).toHaveTextContent('1')
    await act(async () =>
      dispatch({
        type: 'DISPATCH',
        payload: { type: 'JUMP_TO_STATE' },
        state: '0',
      }),
    )
    expect(view).toHaveTextContent('0')
    expect(send.mock.calls).toEqual([[{ type: 'set' }, 1]])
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
    const first = streamHtml(<App />)
    await wait()
    const second = streamHtml(<App />)
    await wait()
    // Both components of a request share one fetch.
    expect(answers.length).toBe(2)
    answers[1]!('second')
    await wait()
    answers[0]!('first')
    expect(text(await first)).toContain('<p>a:first</p><p>b:first</p>')
    expect(text(await second)).toContain('<p>a:second</p><p>b:second</p>')
    expect(answers.length).toBe(2)
  })

  it('keeps boxes created per request apart, then hydrates each page', async () => {
    const requests: string[] = []
    const answers: ((bio: string) => void)[] = []
    const fetchBio = (name: string) => {
      requests.push(name)
      return new Promise<string>((resolve) => answers.push(resolve))
    }
    type Boxes = { user: Box<string>; bio: Derived<Promise<string>> }
    const UserBoxes = createContext<Boxes | null>(null)
    // The boxes each page created last, for writing from the test.
    const created = new Map<string, Boxes>()
    // The pattern the docs give for per-request data: boxes created in a
    // component above every Suspense boundary, passed down through context.
    const UserProvider = (props: {
      name: string
      children: React.ReactNode
    }) => {
      const [boxes] = useState(() => {
        const user = box(props.name)
        const bio = derive((get) => fetchBio(get(user)))
        return { user, bio }
      })
      created.set(props.name, boxes)
      return <UserBoxes value={boxes}>{props.children}</UserBoxes>
    }
    const useBoxes = () => use(UserBoxes)!
    const Name = () => <h1>{use(useBoxes().user)}</h1>
    const Bio = () => <p>{use(useDerived(useBoxes().bio))}</p>
    const App = ({ name }: { name: string }) => (
      <UserProvider name={name}>
        <Name />
        <Suspense fallback={<p>loading</p>}>
          <Bio />
        </Suspense>
      </UserProvider>
    )

    // Two requests render at the same time; the second is answered first.
    const adaPage = streamHtml(<App name="ada" />)
    await wait()
    const bobPage = streamHtml(<App name="bob" />)
    await wait()
    expect(requests).toEqual(['ada', 'bob'])
    answers[1]!('bob bio')
    await wait()
    answers[0]!('ada bio')
    const pages = { ada: text(await adaPage), bob: text(await bobPage) }
    expect(pages.ada).toContain('<h1>ada</h1>')
    expect(pages.ada).toContain('<p>ada bio</p>')
    expect(pages.ada).not.toContain('bob')
    expect(pages.bob).toContain('<h1>bob</h1>')
    expect(pages.bob).toContain('<p>bob bio</p>')
    expect(pages.bob).not.toContain('ada')

    // Each page hydrates with boxes of its own. The client fetches again,
    // because results aren't sent to the client.
    const errors: unknown[] = []
    const hydrate = async (name: 'ada' | 'bob') => {
      const container = document.createElement('div')
      container.innerHTML = pages[name]
      await act(async () => {
        const root = hydrateRoot(container, <App name={name} />, {
          onRecoverableError: (error) => errors.push(error),
        })
        roots.push(() => root.unmount())
      })
      return container
    }
    const views = [await hydrate('ada'), await hydrate('bob')]
    expect(requests).toEqual(['ada', 'bob', 'ada', 'bob'])
    await act(async () => answers[2]!('ada bio'))
    await act(async () => answers[3]!('bob bio'))
    expect(errors).toEqual([])
    expect(views[0]).toHaveTextContent('adaada bio')
    expect(views[1]).toHaveTextContent('bobbob bio')

    // A write to one page's box updates only that page.
    await act(async () => setter(created.get('ada')!.user)('grace'))
    expect(requests).toEqual(['ada', 'bob', 'ada', 'bob', 'grace'])
    await act(async () => answers[4]!('grace bio'))
    expect(views[0]).toHaveTextContent('gracegrace bio')
    expect(views[1]).toHaveTextContent('bobbob bio')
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
