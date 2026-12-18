import React from 'react'
import {
  type Box,
  type Derived,
  unstable_bindBoxApi,
} from '../chozoh/vanilla.ts'

declare module 'react' {
  interface RendererUsable<T> {
    'zustand/chozoh': Box<T>
  }
}

type ReactStore = { set: (value: unknown) => void }

// The fields of a derived value that vanilla.ts keeps for bindings.
type Entry = {
  readonly owner: DerivedImpl
  readonly sources: readonly (readonly [Box<unknown>, unknown])[]
  readonly nested: readonly Entry[]
  readonly result: unknown
}
type ReadBox = (box: Box<unknown>) => unknown
type ReadDerived = (derived: DerivedImpl) => Entry
type DerivedImpl = {
  _committed: Entry | undefined
  _latest: Entry | undefined
  _compute(readBox: ReadBox, readDerived: ReadDerived): Entry
  _isCurrent(entry: Entry, readBox: ReadBox, readDerived: ReadDerived): boolean
  _keepIfLatest(entry: Entry): void
}

const reactSet = new WeakMap<object, ReactStore['set']>()

/**
 * Creates a box backed by React's experimental store. Components read it with
 * `use(box)`, and actions write it.
 */
export const box: <T>(initial: T) => Box<T> = unstable_bindBoxApi(
  (initial): ReactStore => {
    const createStore = (
      React as unknown as {
        unstable_createStore?: (initial: unknown) => ReactStore
      }
    ).unstable_createStore
    if (!createStore) {
      throw new Error(
        'zustand/chozoh needs unstable_createStore from an experimental React build. Server Components cannot create boxes.',
      )
    }
    const store = createStore(initial)
    reactSet.set(store, store.set)
    store.set = () => {
      throw new Error('Write boxes with an action')
    }
    return store
  },
  (store, value) => {
    ;(reactSet.get(store) as ReactStore['set']).call(store, value)
  },
)

// Results computed by renders that have not committed. React keeps the list
// while pending work can reach it, and may share one list among pending
// lanes and suspended boundaries, so it keeps only the newest few.
const resultsInFlight: (derived: object) => Entry[] = React.cache(
  (_derived: object): Entry[] => [],
)
const IN_FLIGHT_LIMIT = 2

// Finds a result that holds for this render's version, or computes one.
// Every `use` call here runs while `useDerived` runs.
function useEntry(derived: DerivedImpl): Entry {
  // Each box is read with `use` once per call.
  const reads = new Map<Box<unknown>, unknown>()
  const useRead = (source: Box<unknown>): unknown => {
    if (!reads.has(source)) {
      reads.set(source, React.use(source))
    }
    return reads.get(source)
  }
  const inFlight = resultsInFlight(derived)
  // Effects never run on the server, so a server render never commits. Until
  // a value has committed, renders neither read nor keep its latest result,
  // which may come from outside render. Module-level values then never share
  // a result across server requests.
  const committed = derived._committed
  const candidates = committed
    ? [committed, derived._latest, ...inFlight]
    : inFlight
  for (const candidate of candidates) {
    if (candidate && derived._isCurrent(candidate, useRead, useEntry)) {
      return candidate
    }
  }
  const entry = derived._compute(useRead, useEntry)
  if (inFlight.push(entry) > IN_FLIGHT_LIMIT) {
    inFlight.shift()
  }
  if (committed) {
    derived._keepIfLatest(entry)
  }
  return entry
}

const commit = (entry: Entry): void => {
  entry.owner._committed = entry
  entry.nested.forEach(commit)
}

/**
 * Reads a derived value in render. Sources are read with `use`, so the result
 * matches the version this render shows. Results are shared across components,
 * and the last committed one is kept until its sources change.
 */
export function useDerived<T>(derived: Derived<T>): T {
  const entry = useEntry(derived as unknown as DerivedImpl)
  React.useLayoutEffect(() => {
    commit(entry)
  }, [entry])
  return entry.result as T
}
