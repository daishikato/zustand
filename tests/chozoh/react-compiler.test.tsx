import React, { Suspense, act, use, useState } from 'react'
import { screen } from '@testing-library/react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { action, box, derive, useDerived } from 'zustand/chozoh'
import type { Box } from 'zustand/chozoh'

// These tests need React's experimental store (react/react#38728), which no
// published React has yet. Without it, they are skipped. The components are
// pure and change state through buttons, so the React Compiler can compile
// them. Run with it, they check chozoh under the compiler; run without it,
// they expect what React does without memoization.
const hasStore = 'unstable_createStore' in React

// A compiled component reads and writes its memo cache, `$[0]`.
const isCompiled = (component: unknown) => String(component).includes('$[0]')
const Probe = () => <p>probe</p>
const compiled = isCompiled(Probe)

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const cleanups: (() => void)[] = []
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => act(cleanup))
})

const mount = async (element: React.ReactNode) => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  cleanups.push(() => {
    root.unmount()
    container.remove()
  })
  // root.render is React's, not Testing Library's.
  // eslint-disable-next-line testing-library/no-unnecessary-act
  await act(async () => root.render(element))
  return container
}

// Clicks inside the tested React's act. Testing Library's fireEvent wraps the
// click in its own React's act, which may not be the React under test.
const clickTick = () =>
  act(async () =>
    // eslint-disable-next-line testing-library/no-node-access
    screen.getByRole('button', { name: 'tick' }).click(),
  )

const setter = <T,>(b: Box<T>) => action((_get, set, value: T) => set(b, value))

describe.skipIf(!hasStore)('zustand/chozoh with the React Compiler', () => {
  it('keeps a result through unrelated renders and updates it on a write', async () => {
    const count = box(1)
    const setCount = setter(count)
    let computes = 0
    const doubled = derive((get) => {
      computes++
      return get(count) * 2
    })
    const Label = ({ tick }: { tick: number }) => (
      <p>
        {useDerived(doubled)}:{tick}
      </p>
    )
    const App = () => {
      const [tick, setTick] = useState(0)
      return (
        <>
          <button onClick={() => setTick((n) => n + 1)}>tick</button>
          <Label tick={tick} />
        </>
      )
    }
    expect([isCompiled(App), isCompiled(Label)]).toEqual([compiled, compiled])
    const view = await mount(<App />)
    await clickTick()
    await clickTick()
    expect(view).toHaveTextContent('2:2')
    expect(computes).toBe(1)
    await act(async () => setCount(2))
    expect(view).toHaveTextContent('4:2')
    expect(computes).toBe(2)
  })

  it('lets the compiler skip a child while the result keeps its identity', async () => {
    const other = box(0)
    const name = box('a')
    const setOther = setter(other)
    const setName = setter(name)
    const user = derive((get) => ({ name: get(name) }))
    let childRenders = 0
    const Child = ({ user }: { user: { name: string } }) => {
      childRenders++
      return <p>{user.name}</p>
    }
    const Parent = () => {
      const n = use(other)
      const current = useDerived(user)
      return (
        <>
          <p>{n}</p>
          <Child user={current} />
        </>
      )
    }
    expect(isCompiled(Parent)).toBe(compiled)
    const view = await mount(<Parent />)
    await act(async () => setOther(1))
    expect(view).toHaveTextContent('1a')
    // The compiler reuses the child's element while the result is the same
    // object. Without it, the child renders again.
    expect(childRenders).toBe(compiled ? 1 : 2)
    await act(async () => setName('b'))
    expect(view).toHaveTextContent('1b')
    expect(childRenders).toBe(compiled ? 2 : 3)
  })

  it('keeps both versions of an async value through an urgent render', async () => {
    const requests: number[] = []
    const resolvers = new Map<number, (name: string) => void>()
    const respond = (id: number) =>
      act(async () => resolvers.get(id)?.(`user ${id}`))
    const userId = box(1)
    const setUserId = setter(userId)
    const user = derive((get) => {
      const id = get(userId)
      requests.push(id)
      return new Promise<string>((resolve) => resolvers.set(id, resolve))
    })
    const Name = ({ tick }: { tick: number }) => (
      <p>
        {use(useDerived(user))}:{tick}
      </p>
    )
    const App = () => {
      const [tick, setTick] = useState(0)
      return (
        <>
          <button onClick={() => setTick((n) => n + 1)}>tick</button>
          <Suspense fallback={<p>loading</p>}>
            <Name tick={tick} />
          </Suspense>
        </>
      )
    }
    expect([isCompiled(App), isCompiled(Name)]).toEqual([compiled, compiled])
    const view = await mount(<App />)
    await respond(1)
    await clickTick()
    expect(view).toHaveTextContent('user 1:1')
    // The write is a transition, so the screen keeps user 1 while user 2
    // loads, also through an urgent render.
    await act(async () => setUserId(2))
    await clickTick()
    expect(view).toHaveTextContent('user 1:2')
    await respond(2)
    expect(view).toHaveTextContent('user 2:2')
    expect(requests).toEqual([1, 2])
  })
})
