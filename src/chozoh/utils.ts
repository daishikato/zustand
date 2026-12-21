import { type Box, action, subscribe } from '../chozoh/vanilla.ts'

// The parts of Standard Schema v1 (@standard-schema/spec 1.1.0) used here.
type StandardSchemaV1Result<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<{ readonly message: string }> }

interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1
    readonly vendor: string
    readonly validate: (
      value: unknown,
    ) =>
      StandardSchemaV1Result<Output> | Promise<StandardSchemaV1Result<Output>>
    readonly types?:
      { readonly input: Input; readonly output: Output } | undefined
  }
}

export interface Storage<T> {
  getItem(key: string): T | undefined
  setItem(key: string, value: T): void
  subscribe?(key: string, callback: () => void): () => void
}

type WebStorageLike = {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

// Read through `window`: some server runtimes have a global localStorage that
// every request would share.
const getLocalStorage = (): WebStorageLike | undefined =>
  typeof window === 'undefined' ? undefined : window.localStorage

/**
 * Stores values as JSON in Web Storage, `localStorage` by default. Without a
 * `window`, as on the server, it stores nothing. It listens to the window
 * `storage` event for changes from other tabs.
 */
export function createJSONStorage(
  getStorage: () => WebStorageLike | undefined = getLocalStorage,
): Storage<unknown> {
  const webStorage = (): WebStorageLike | undefined => {
    try {
      return getStorage()
    } catch {
      return undefined
    }
  }
  return {
    getItem(key) {
      const text = webStorage()?.getItem(key)
      if (text === null || text === undefined) {
        return undefined
      }
      try {
        return JSON.parse(text) as unknown
      } catch {
        return undefined
      }
    },
    setItem(key, value) {
      webStorage()?.setItem(key, JSON.stringify(value))
    },
    subscribe(key, callback) {
      if (
        typeof window === 'undefined' ||
        typeof window.addEventListener !== 'function'
      ) {
        return () => {}
      }
      const listener = (event: StorageEvent) => {
        if (event.key === key && event.storageArea === webStorage()) {
          callback()
        }
      }
      window.addEventListener('storage', listener)
      return () => {
        window.removeEventListener('storage', listener)
      }
    },
  }
}

let defaultStorage: Storage<unknown> | undefined

// Stops listening to storage once a box is garbage-collected.
const unsubscribeWhenCollected = new FinalizationRegistry<() => void>(
  (unsubscribe) => unsubscribe(),
)

// The value type of a box, so withStorage can return the box type it was
// given, such as the React entry's box.
type BoxValue<B> = B extends Box<infer T> ? T : never

/**
 * Loads `box` from storage now, and saves every later change. With a schema,
 * stored data is validated, and invalid data leaves the box as it is.
 * Returns the box.
 */
export function withStorage<B extends Box<any>>(
  box: B,
  key: string,
  options?: { storage?: Storage<BoxValue<B>> },
): B
export function withStorage<B extends Box<any>>(
  box: B,
  key: string,
  options: {
    schema: StandardSchemaV1<unknown, BoxValue<B>>
    storage?: Storage<unknown>
  },
): B
export function withStorage<T>(
  box: Box<T>,
  key: string,
  options: {
    schema?: StandardSchemaV1<unknown, T>
    storage?: Storage<unknown>
  } = {},
): Box<T> {
  const storage = options.storage ?? (defaultStorage ||= createJSONStorage())
  const { schema } = options

  const read = (): { value: T } | undefined => {
    const stored = storage.getItem(key)
    if (stored === undefined) {
      return undefined
    }
    if (!schema) {
      return { value: stored as T }
    }
    const result = schema['~standard'].validate(stored)
    if (typeof (result as { then?: unknown }).then === 'function') {
      throw new Error('withStorage needs a schema that validates synchronously')
    }
    const { issues, value } = result as StandardSchemaV1Result<T> & {
      value?: T
    }
    return issues ? undefined : { value: value as T }
  }

  // A value just loaded from storage is not saved back.
  let skip: { value: T } | undefined
  // Takes the box as an argument, so the storage listener below doesn't keep
  // the box alive.
  const load = action((get, set, target: Box<T>) => {
    const loaded = read()
    if (loaded && !Object.is(get(target), loaded.value)) {
      skip = loaded
      set(target, loaded.value)
    }
  })

  subscribe(box, (value) => {
    const loaded = skip
    skip = undefined
    if (!loaded || !Object.is(loaded.value, value)) {
      storage.setItem(key, value)
    }
  })
  const ref = new WeakRef(box)
  const unsubscribe = storage.subscribe?.(key, () => {
    const target = ref.deref()
    if (target) {
      load(target)
    }
  })
  if (unsubscribe) {
    unsubscribeWhenCollected.register(box, unsubscribe)
  }
  load(box)
  return box
}

type DevtoolsMessage = {
  type: string
  payload?: { type?: string }
  state?: string
}

type DevtoolsConnection = {
  init(state: unknown): void
  send(action: { type: string }, state: unknown): void
  subscribe(listener: (message: DevtoolsMessage) => void): unknown
}

/**
 * Shows each change to `box` in the Redux DevTools extension under `name`,
 * once per action, and writes the box when DevTools jumps to another state.
 * Without the extension, it does nothing. Returns the box.
 */
export function withDevtools<B extends Box<any>>(box: B, name: string): B
export function withDevtools<T>(box: Box<T>, name: string): Box<T> {
  const extension = (
    globalThis as {
      __REDUX_DEVTOOLS_EXTENSION__?: {
        connect(options: { name: string }): DevtoolsConnection
      }
    }
  ).__REDUX_DEVTOOLS_EXTENSION__
  if (!extension) {
    return box
  }
  const connection = extension.connect({ name })
  const read = action((get) => get(box))

  // A value DevTools jumped to is not sent back.
  let skip: { value: T } | undefined
  const jump = action((_get, set, value: T) => {
    skip = { value }
    set(box, value)
  })

  subscribe(box, (value) => {
    const jumped = skip
    skip = undefined
    if (!jumped || !Object.is(jumped.value, value)) {
      connection.send({ type: 'set' }, value)
    }
  })
  connection.subscribe((message) => {
    if (message.type !== 'DISPATCH') {
      return
    }
    const type = message.payload?.type
    if (
      (type === 'JUMP_TO_STATE' || type === 'JUMP_TO_ACTION') &&
      message.state !== undefined
    ) {
      jump(JSON.parse(message.state))
    } else if (type === 'COMMIT') {
      connection.init(read())
    }
  })
  connection.init(read())
  return box
}
