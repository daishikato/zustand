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

// A computed result and what it was computed from.
type Entry = {
  readonly owner: DerivedImpl
  // Every read in order: a box with its value, or a derived value with the
  // entry it gave.
  readonly reads: readonly Read[]
  // Every box read, including through nested derived values, with its value.
  readonly sources: readonly Source[]
  readonly result: unknown
}
type Read = readonly [source: object, value: unknown, isDerived: boolean]

// What a derived value holds. Bindings read these fields; they are not part
// of the public API.
type DerivedImpl = {
  // The last committed result, written by a binding on commit.
  _committed: Entry | undefined
  // The result most recently computed from the latest box values. At rest it
  // is the same result as _committed.
  _latest: Entry | undefined
  _compute(readBox: ReadBox, readDerived: ReadDerived): Entry
  // Whether entry still holds for these reads: following its reads in order,
  // every box has the same value, and every derived value gives the same
  // entry.
  _isCurrent(entry: Entry, readBox: ReadBox, readDerived: ReadDerived): boolean
  // Keeps entry in _latest if it was computed from the latest box values.
  _keepIfLatest(entry: Entry): void
}
type ReadBox = (box: AnyBox) => unknown
type ReadDerived = (derived: DerivedImpl) => Entry
type Listener = (value: unknown) => void

type BoxState = {
  value: unknown
  readonly write: (host: object, value: unknown) => void
  readonly listeners: Set<Listener>
}

type DerivedSubscription = {
  // The boxes the current result read. After a failed recompute, also the
  // boxes the failed run read, so a change to any of them retries it.
  boxes: Set<AnyBox>
  value: unknown
  readonly listeners: Set<Listener>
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

// While a subscription recomputes, the boxes that failed computations read
// before they threw.
let failedReads: AnyBox[] | undefined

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
    // Each pass calls every callback at most once, with the values at the
    // start of the pass. An action that a callback runs is notified in the
    // next pass, as its own action.
    while (changedBoxes.size) {
      // Listeners as they are now, the value to send, and the live set, so a
      // callback removed during the pass is skipped.
      const calls: [Listener[], unknown, Set<Listener>][] = []
      const changed = new Set<AnyBox>()
      for (const [box, before] of changedBoxes) {
        const { value, listeners } = getBoxState(box)
        if (!Object.is(value, before)) {
          changed.add(box)
          calls.push([[...listeners], value, listeners])
        }
      }
      changedBoxes.clear()
      for (const [derived, subscription] of [...derivedSubscriptions]) {
        if (![...subscription.boxes].some((box) => changed.has(box))) {
          continue
        }
        failedReads = []
        try {
          const entry = readLatestEntry(derived)
          subscription.boxes = new Set(entry.sources.map(([box]) => box))
          if (!Object.is(entry.result, subscription.value)) {
            subscription.value = entry.result
            const { listeners } = subscription
            calls.push([[...listeners], entry.result, listeners])
          }
        } catch (error) {
          // Keep the previous result, and retry when anything read changes.
          failedReads.forEach((box) => subscription.boxes.add(box))
          report(error)
        } finally {
          failedReads = undefined
        }
      }
      for (const [snapshot, value, listeners] of calls) {
        for (const listener of snapshot) {
          if (listeners.has(listener)) {
            try {
              listener(value)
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

// Stops at the first read that differs. A pure function reads the same next
// source after the same values, so this reads nothing a new computation
// would not. A derived value can give a newer entry for the same box values,
// computed while this one was not read; then this result is stale.
const isCurrent = (
  entry: Entry,
  readBox: ReadBox,
  readDerived: ReadDerived,
): boolean =>
  entry.reads.every(([source, value, isDerived]) =>
    isDerived
      ? readDerived(source as DerivedImpl) === value
      : Object.is(readBox(source as AnyBox), value),
  )

const keepIfLatest = (entry: Entry): void => {
  if (matchesLatest(entry)) {
    entry.owner._latest = entry
  }
}

// Reuses the last committed or the latest result while it holds for the
// latest values; otherwise computes a new one. Each nested value is looked up
// once per call, so a chain of n values takes n lookups.
const readLatestEntry = (derived: DerivedImpl): Entry => {
  const found = new Map<DerivedImpl, Entry>()
  const readNested = (nested: DerivedImpl): Entry => {
    let entry = found.get(nested)
    if (!entry) {
      entry =
        [nested._committed, nested._latest].find(
          (candidate) =>
            candidate && isCurrent(candidate, readLatestBox, readNested),
        ) || nested._compute(readLatestBox, readNested)
      nested._latest = entry
      found.set(nested, entry)
    }
    return entry
  }
  return readNested(derived)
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
      const reads: Read[] = []
      // Each box once, so nested values that share boxes don't repeat them.
      const sources: Source[] = []
      const seen = new Set<AnyBox>()
      const addSource = (source: Source) => {
        if (!seen.has(source[0])) {
          seen.add(source[0])
          sources.push(source)
        }
      }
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
            reads.push([source as object, entry, true])
            entry.sources.forEach(addSource)
            return entry.result as V
          }
          getBoxState(source)
          const value = readBox(source as AnyBox)
          reads.push([source as object, value, false])
          addSource([source as AnyBox, value])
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
        entry = { owner: derived, reads, sources, result }
      } catch (error) {
        failedReads?.push(...sources.map(([box]) => box))
        throw failure ? failure.error : error
      } finally {
        active = false
        computing.delete(derived)
      }
      return entry
    },
    _isCurrent: isCurrent,
    _keepIfLatest: keepIfLatest,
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
    subscription = {
      boxes: new Set(entry.sources.map(([box]) => box)),
      value: entry.result,
      listeners: new Set(),
    }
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
