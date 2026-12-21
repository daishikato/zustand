import React from 'react'
import {
  type Box as AnyBox,
  type Derived,
  unstable_bindBoxApi,
} from '../chozoh/vanilla.ts'

declare const REACT_BOX: unique symbol

/**
 * A box backed by React's store. React's `use` accepts only this box type, so
 * passing a box from another binding to `use` is a type error. Actions,
 * derived values and subscriptions take boxes of any binding.
 */
export interface Box<T> extends AnyBox<T> {
  readonly [REACT_BOX]: true
}

declare module 'react' {
  interface RendererUsable<T> {
    'zustand/chozoh': Box<T>
  }
}

type ReactStore = { set: (value: unknown) => void }

// The fields of a derived value that vanilla.ts keeps for bindings.
type Entry = {
  readonly owner: DerivedImpl
  readonly reads: readonly (readonly [
    source: object,
    value: unknown,
    isDerived: boolean,
  ])[]
  readonly result: unknown
}
type ReadBox = (box: AnyBox<unknown>) => unknown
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
export const box = unstable_bindBoxApi(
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
) as <T>(initial: T) => Box<T>

// Results computed by renders that have not committed, one per version:
// keyed by the derived value and its reads in order, each a source and the
// value or entry it gave. React keeps a key while pending work can reach it,
// and frees it with that work. The step at a key records the source read
// next, or the entry once every read is in the key.
type Step = {
  next?: readonly [source: object, isDerived: boolean]
  entry?: Entry
}
const getStep: (...key: unknown[]) => Step = React.cache(
  (..._key: unknown[]): Step => ({}),
)

// React's cache() keys primitive arguments with a Map, which treats 0 and -0
// as one key. chozoh compares values with Object.is, so -0 gets its own key.
// NaN is one key in both.
const NEGATIVE_ZERO = {}
const toKey = (value: unknown): unknown =>
  Object.is(value, -0) ? NEGATIVE_ZERO : value

// Follows the reads earlier computations made, in order, reading each source
// at this render's version, as the slot check does.
const findInFlight = (
  derived: DerivedImpl,
  readBox: ReadBox,
  readDerived: ReadDerived,
): Entry | undefined => {
  const key: unknown[] = [derived]
  let step = getStep(...key)
  while (!step.entry && step.next) {
    const [source, isDerived] = step.next
    key.push(
      source,
      isDerived
        ? readDerived(source as DerivedImpl)
        : toKey(readBox(source as AnyBox<unknown>)),
    )
    step = getStep(...key)
  }
  return step.entry
}

const keepInFlight = (entry: Entry): void => {
  const key: unknown[] = [entry.owner]
  for (const [source, value, isDerived] of entry.reads) {
    getStep(...key).next = [source, isDerived]
    key.push(source, toKey(value))
  }
  getStep(...key).entry = entry
}

// Finds a result that holds for this render's version, or computes one.
// Every `use` call here runs while `useDerived` runs. Within one call, each
// box is read with `use` once and each nested value is looked up once, so a
// chain of n values takes n lookups.
function useEntry(derived: DerivedImpl): Entry {
  const values = new Map<AnyBox<unknown>, unknown>()
  const found = new Map<DerivedImpl, Entry>()
  // A derived value may read a box of another binding, which `use` rejects at
  // runtime.
  const useRead = (source: AnyBox<unknown>): unknown => {
    if (!values.has(source)) {
      values.set(source, React.use(source as Box<unknown>))
    }
    return values.get(source)
  }
  const useNested = (nested: DerivedImpl): Entry => {
    let entry = found.get(nested)
    if (!entry) {
      entry = findEntry(nested)
      found.set(nested, entry)
    }
    return entry
  }
  const findEntry = (target: DerivedImpl): Entry => {
    // Effects never run on the server, so a server render never commits.
    // Until a value has committed, renders neither read nor keep its latest
    // result, which may come from outside render. Module-level values then
    // never share a result across server requests.
    const committed = target._committed
    if (committed) {
      for (const candidate of [committed, target._latest]) {
        if (candidate && target._isCurrent(candidate, useRead, useNested)) {
          return candidate
        }
      }
    }
    const inFlight = findInFlight(target, useRead, useNested)
    if (inFlight) {
      return inFlight
    }
    const entry = target._compute(useRead, useNested)
    keepInFlight(entry)
    if (committed) {
      target._keepIfLatest(entry)
    }
    return entry
  }
  return useNested(derived)
}

// Each entry once, so values that share nested values commit them once.
const commit = (entry: Entry, done = new Set<Entry>()): void => {
  if (done.has(entry)) {
    return
  }
  done.add(entry)
  entry.owner._committed = entry
  entry.reads.forEach(([, value, isDerived]) => {
    if (isDerived) {
      commit(value as Entry, done)
    }
  })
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
