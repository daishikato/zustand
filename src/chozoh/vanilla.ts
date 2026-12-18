declare const BOX: unique symbol
declare const DERIVED: unique symbol

/** A box holds one value. Components read it with React's `use`. */
export interface Box<T> {
  readonly [BOX]: (value: T) => T
}

/** A value computed from boxes. Components read it with `useDerived`. */
export interface Derived<T> {
  readonly [DERIVED]: (value: T) => T
}

export type Getter = <T>(source: Box<T> | Derived<T>) => T
export type Setter = <T>(box: Box<T>, value: T) => void

type AnyBox = Box<unknown>
type Source = readonly [box: AnyBox, value: unknown]

// A computed result and the box values it was computed from, including
// those read through nested derived values.
type Entry = {
  readonly owner: DerivedImpl
  readonly sources: readonly Source[]
  readonly nested: readonly Entry[]
  readonly result: unknown
}

// What a derived value holds. Bindings read these fields; they are not part
// of the public API.
type DerivedImpl = {
  // The result the screen shows, written by a binding on commit.
  _committed: Entry | undefined
  // The result most recently computed from the latest box values, in render
  // or outside it. At rest it is the same result as _committed.
  _latest: Entry | undefined
  _compute(
    readBox: (box: AnyBox) => unknown,
    readDerived: (derived: DerivedImpl) => Entry,
  ): Entry
}

type BoxState = {
  value: unknown
  readonly write: (host: object, value: unknown) => void
  readonly listeners: Set<(value: unknown) => void>
}

type DerivedSubscription = {
  entry: Entry
  value: unknown
  readonly listeners: Set<(value: unknown) => void>
}

const boxStates = new WeakMap<object, BoxState>()
const deriveds = new WeakSet<object>()
const derivedSubscriptions = new Map<DerivedImpl, DerivedSubscription>()
// Derived values whose function is running, to detect cycles and writes.
const computing = new Set<object>()

const getBoxState = (box: unknown): BoxState => {
  const state = boxStates.get(box as object)
  if (!state) {
    throw new Error(
      deriveds.has(box as object)
        ? 'A derived value cannot be set'
        : 'Not a box from zustand/chozoh',
    )
  }
  return state
}

const isDerived = (source: unknown): boolean => deriveds.has(source as object)

/**
 * Lets a renderer provide the object that becomes a box.
 * `create(initial)` makes it, and `write(host, value)` sends it every value
 * an action sets, including equal ones. If `write` throws, the box keeps its
 * value and the action throws.
 */
export function unstable_bindBoxApi<H extends object>(
  create: (initial: unknown) => H,
  write: (host: H, value: unknown) => void,
): <T>(initial: T) => Box<T> {
  return <T>(initial: T): Box<T> => {
    const host = create(initial)
    boxStates.set(host, {
      value: initial,
      write: write as (host: object, value: unknown) => void,
      listeners: new Set(),
    })
    return host as unknown as Box<T>
  }
}

// ---------------------------------------------------------------------------
// Batching and notification

let batchDepth = 0
let flushing = false
// Each box changed since the last flush, with its value before the change.
const changedBoxes = new Map<AnyBox, unknown>()

const reportLater = (error: unknown) => {
  queueMicrotask(() => {
    throw error
  })
}

const flush = () => {
  flushing = true
  let hasError = false
  let firstError: unknown
  const report = (error: unknown) => {
    if (!hasError) {
      hasError = true
      firstError = error
    }
  }
  try {
    // A callback may run an action. Its changes are handled in another pass.
    while (changedBoxes.size) {
      const changed = new Set<AnyBox>()
      for (const [box, before] of changedBoxes) {
        if (!Object.is(getBoxState(box).value, before)) {
          changed.add(box)
        }
      }
      changedBoxes.clear()
      if (!changed.size) {
        continue
      }
      for (const box of changed) {
        const { listeners } = getBoxState(box)
        for (const listener of [...listeners]) {
          if (listeners.has(listener)) {
            try {
              listener(getBoxState(box).value)
            } catch (error) {
              report(error)
            }
          }
        }
      }
      for (const [derived, subscription] of [...derivedSubscriptions]) {
        if (
          derivedSubscriptions.get(derived) !== subscription ||
          !subscription.entry.sources.some(([box]) => changed.has(box))
        ) {
          continue
        }
        let entry: Entry
        try {
          entry = readLatestEntry(derived)
        } catch (error) {
          report(error)
          continue
        }
        if (Object.is(entry.result, subscription.value)) {
          continue
        }
        subscription.value = entry.result
        const { listeners } = subscription
        for (const listener of [...listeners]) {
          if (listeners.has(listener)) {
            try {
              listener(subscription.value)
            } catch (error) {
              report(error)
            }
          }
        }
      }
    }
  } finally {
    flushing = false
  }
  if (hasError) {
    throw firstError
  }
}

const startBatch = () => {
  ++batchDepth
}

const endBatch = () => {
  if (--batchDepth === 0 && !flushing) {
    flush()
  }
}

// ---------------------------------------------------------------------------
// Reads and writes outside render

const readLatestBox = (box: AnyBox): unknown => getBoxState(box).value

const matchesLatest = (entry: Entry): boolean =>
  entry.sources.every(([box, value]) => Object.is(readLatestBox(box), value))

const ignoreRejection = (result: unknown) => {
  if (typeof (result as PromiseLike<unknown> | null)?.then === 'function') {
    ;(result as PromiseLike<unknown>).then(undefined, () => {})
  }
}

// Reuses the result on screen or the latest one when its sources match the
// latest values; otherwise computes a new one.
const readLatestEntry = (derived: DerivedImpl): Entry => {
  const entry =
    [derived._committed, derived._latest].find(
      (candidate) => candidate && matchesLatest(candidate),
    ) || derived._compute(readLatestBox, readLatestEntry)
  derived._latest = entry
  const subscription = derivedSubscriptions.get(derived)
  if (subscription) {
    subscription.entry = entry
  }
  return entry
}

const get: Getter = <T>(source: Box<T> | Derived<T>): T => {
  if (isDerived(source)) {
    return readLatestEntry(source as unknown as DerivedImpl).result as T
  }
  return readLatestBox(source as AnyBox) as T
}

const set: Setter = <T>(box: Box<T>, value: T): void => {
  const state = getBoxState(box)
  startBatch()
  try {
    // Every write goes to the renderer, even an equal one, so React keeps it
    // tied to pending writes of the same box.
    state.write(box as unknown as object, value)
    if (!Object.is(state.value, value)) {
      if (!changedBoxes.has(box as AnyBox)) {
        changedBoxes.set(box as AnyBox, state.value)
      }
      state.value = value
    }
  } finally {
    endBatch()
  }
}

// ---------------------------------------------------------------------------
// Public API

/**
 * Creates a derived value. `get` reads boxes and other derived values, and
 * records them as sources. In an async function, call `get` before the first
 * `await`.
 */
export function derive<T>(fn: (get: Getter) => T): Derived<T> {
  const derived = {
    _committed: undefined,
    _latest: undefined,
    _compute(readBox, readDerived) {
      if (computing.has(derived)) {
        throw new Error('A derived value depends on itself')
      }
      const sources: Source[] = []
      const nested: Entry[] = []
      let active = true
      // The first error get threw. React suspends a render by throwing from
      // a read, so the computation ends with it even if fn caught it, or if
      // fn is async and turned it into a rejected promise.
      let failure: { error: unknown } | undefined
      const getInDerive = <V>(source: Box<V> | Derived<V>): V => {
        if (!active) {
          throw new Error('Call get before the first await in derive')
        }
        try {
          if (isDerived(source)) {
            const entry = readDerived(source as unknown as DerivedImpl)
            sources.push(...entry.sources)
            nested.push(entry)
            return entry.result as V
          }
          getBoxState(source)
          const value = readBox(source as AnyBox)
          sources.push([source as AnyBox, value])
          return value as V
        } catch (error) {
          failure ||= { error }
          throw error
        }
      }
      computing.add(derived)
      let entry: Entry
      try {
        const result = fn(getInDerive)
        if (failure) {
          ignoreRejection(result)
          throw failure.error
        }
        entry = { owner: derived, sources, nested, result }
      } catch (error) {
        throw failure ? failure.error : error
      } finally {
        active = false
        computing.delete(derived)
      }
      if (matchesLatest(entry)) {
        derived._latest = entry
      }
      return entry
    },
  } as DerivedImpl
  deriveds.add(derived)
  return derived as unknown as Derived<T>
}

/**
 * Wraps `fn` so that all its writes apply as one batch. `fn` receives `get`,
 * `set` and the call's arguments, and the action returns `fn`'s result.
 */
export function action<A extends unknown[], R>(
  fn: (get: Getter, set: Setter, ...args: A) => R,
): (...args: A) => R {
  return (...args: A): R => {
    if (computing.size) {
      throw new Error('An action cannot run inside derive')
    }
    startBatch()
    let result: R
    try {
      result = fn(get, set, ...args)
    } catch (error) {
      try {
        endBatch()
      } catch (callbackError) {
        reportLater(callbackError)
      }
      throw error
    }
    endBatch()
    return result
  }
}

/**
 * Calls `callback(latestValue)` after each change to a box or a derived value,
 * once per batch. Returns an unsubscribe function.
 */
export function subscribe<T>(
  source: Box<T> | Derived<T>,
  callback: (latestValue: T) => void,
): () => void {
  const listener = callback as (value: unknown) => void
  if (!isDerived(source)) {
    const { listeners } = getBoxState(source)
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }
  const derived = source as unknown as DerivedImpl
  let subscription = derivedSubscriptions.get(derived)
  if (!subscription) {
    const entry = readLatestEntry(derived)
    subscription = { entry, value: entry.result, listeners: new Set() }
    derivedSubscriptions.set(derived, subscription)
  }
  const current = subscription
  current.listeners.add(listener)
  return () => {
    current.listeners.delete(listener)
    if (
      !current.listeners.size &&
      derivedSubscriptions.get(derived) === current
    ) {
      derivedSubscriptions.delete(derived)
    }
  }
}
