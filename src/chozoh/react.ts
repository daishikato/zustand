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
  readonly sources: readonly (readonly [box: AnyBox<unknown>, value: unknown])[]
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
  _readLatestBox: ReadBox
}

// React's own `set` of each box. Called directly, it would change what `use`
// shows but not what actions and subscribers see, so the public one throws.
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

// Follows the reads earlier computations made, in order, as the slot check
// does.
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

// Finds a result that holds for the values readBox gives, or computes one.
// Each nested value is looked up once, so a chain of n values takes n lookups.
// Results computed here are added to computed.
const findEntry = (
  derived: DerivedImpl,
  readBox: ReadBox,
  computed: Entry[],
): Entry => {
  const found = new Map<DerivedImpl, Entry>()
  const find = (target: DerivedImpl): Entry => {
    // Effects never run on the server, so a server render never commits.
    // Until a value has committed, renders neither read nor keep its latest
    // result, which may come from outside render. Module-level values then
    // never share a result across server requests.
    const committed = target._committed
    if (committed) {
      for (const candidate of [committed, target._latest]) {
        if (candidate && target._isCurrent(candidate, readBox, readDerived)) {
          return candidate
        }
      }
    }
    const inFlight = findInFlight(target, readBox, readDerived)
    if (inFlight) {
      return inFlight
    }
    const entry = target._compute(readBox, readDerived)
    computed.push(entry)
    keepInFlight(entry)
    if (committed) {
      target._keepIfLatest(entry)
    }
    return entry
  }
  const readDerived: ReadDerived = (target) => {
    let entry = found.get(target)
    if (!entry) {
      entry = find(target)
      found.set(target, entry)
    }
    return entry
  }
  return readDerived(derived)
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
  const impl = derived as unknown as DerivedImpl
  // React allows `use` in the body of a hook, not in a callback, so the
  // derived function can't call it. The boxes of the last committed result
  // are read first. Any other box is guessed at its latest value, then read,
  // and a wrong guess starts over with the value read.
  const shown = new Map<AnyBox<unknown>, unknown>()
  // A derived value may read a box of another binding, which `use` rejects at
  // runtime.
  for (const [source] of impl._committed?.sources ?? []) {
    shown.set(source, React.use(source as Box<unknown>))
  }
  let found: Entry | undefined
  while (!found) {
    const guesses = new Map<AnyBox<unknown>, unknown>()
    const computed: Entry[] = []
    let failure: { error: unknown } | undefined
    try {
      const readBox: ReadBox = (source) => {
        if (shown.has(source)) {
          return shown.get(source)
        }
        const latest = impl._readLatestBox(source)
        guesses.set(source, latest)
        return latest
      }
      found = findEntry(impl, readBox, computed)
    } catch (error) {
      failure = { error }
    }
    let isWrong = false
    for (const [source, guess] of guesses) {
      const value = React.use(source as Box<unknown>)
      shown.set(source, value)
      if (!Object.is(value, guess)) {
        isWrong = true
      }
    }
    if (isWrong) {
      found = undefined
      // Nothing else handles a rejection of a dropped result.
      computed.forEach((entry) => {
        Promise.resolve(entry.result).catch(() => {})
      })
    } else if (failure) {
      throw failure.error
    }
  }
  const entry = found
  React.useLayoutEffect(() => {
    commit(entry)
  }, [entry])
  React.useDebugValue(entry.result)
  return entry.result as T
}
