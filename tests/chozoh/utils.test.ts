import { describe, expect, it, vi } from 'vitest'
import { createJSONStorage, withStorage } from 'zustand/chozoh/utils'
import type { Storage } from 'zustand/chozoh/utils'
import { action, unstable_bindBoxApi } from 'zustand/chozoh/vanilla'
import type { Box } from 'zustand/chozoh/vanilla'

const box = unstable_bindBoxApi(
  () => ({}),
  () => {},
)

const createMemoryStorage = <T>(initial: Record<string, T> = {}) => {
  const data = new Map(Object.entries(initial))
  const callbacks = new Map<string, () => void>()
  const storage = {
    getItem: vi.fn((key: string) => data.get(key)),
    setItem: vi.fn((key: string, value: T) => {
      data.set(key, value)
    }),
    subscribe: (key: string, callback: () => void) => {
      callbacks.set(key, callback)
      return () => callbacks.delete(key)
    },
  } satisfies Storage<T>
  const changeFromOutside = (key: string, value: T) => {
    data.set(key, value)
    callbacks.get(key)?.()
  }
  return { storage, data, changeFromOutside }
}

// A synchronous Standard Schema that accepts 'light' or 'dark'.
const themeSchema = {
  '~standard': {
    version: 1 as const,
    vendor: 'test',
    validate: (value: unknown) =>
      value === 'light' || value === 'dark'
        ? { value }
        : { issues: [{ message: 'not a theme' }] },
  },
}

const read = <T>(b: Box<T>): T => action((get) => get(b))()
const write = <T>(b: Box<T>, value: T): void =>
  action((_get, set) => set(b, value))()

describe('withStorage', () => {
  it('loads now and saves later changes', () => {
    const { storage, data } = createMemoryStorage({ count: 5 })
    const count = withStorage(box(0), 'count', { storage })
    expect(read(count)).toBe(5)
    expect(storage.setItem).not.toHaveBeenCalled()
    write(count, 6)
    expect(data.get('count')).toBe(6)
  })

  it('keeps the current value when nothing is stored', () => {
    const { storage } = createMemoryStorage<number>()
    const count = withStorage(box(3), 'count', { storage })
    expect(read(count)).toBe(3)
  })

  it('validates with a schema and ignores invalid data', () => {
    const { storage } = createMemoryStorage<unknown>({ theme: 'blue' })
    const theme = withStorage(box<'light' | 'dark'>('light'), 'theme', {
      schema: themeSchema as never,
      storage,
    })
    expect(read(theme)).toBe('light')
    const valid = createMemoryStorage<unknown>({ theme: 'dark' })
    const theme2 = withStorage(box<'light' | 'dark'>('light'), 'theme', {
      schema: themeSchema as never,
      storage: valid.storage,
    })
    expect(read(theme2)).toBe('dark')
  })

  it('throws for a schema that validates asynchronously', () => {
    const { storage } = createMemoryStorage<unknown>({ theme: 'dark' })
    const asyncSchema = {
      '~standard': {
        ...themeSchema['~standard'],
        validate: async (value: unknown) => ({ value }),
      },
    }
    expect(() =>
      withStorage(box('light'), 'theme', {
        schema: asyncSchema as never,
        storage,
      }),
    ).toThrow('withStorage needs a schema that validates synchronously')
  })

  it('reloads on a change from outside without saving it back', () => {
    const { storage, changeFromOutside } = createMemoryStorage({
      draft: { text: 'a' },
    })
    const draft = withStorage(box({ text: '' }), 'draft', { storage })
    changeFromOutside('draft', { text: 'b' })
    expect(read(draft)).toEqual({ text: 'b' })
    expect(storage.setItem).not.toHaveBeenCalled()
    write(draft, { text: 'c' })
    expect(storage.setItem).toHaveBeenCalledTimes(1)
  })
})

describe('withStorage lifetime', () => {
  it('does nothing when called again for the same box and key', () => {
    const { storage } = createMemoryStorage<number>()
    const subscribeToStorage = vi.spyOn(storage, 'subscribe')
    const count = box(0)
    withStorage(count, 'count', { storage })
    withStorage(count, 'count', { storage })
    write(count, 1)
    expect(storage.setItem).toHaveBeenCalledTimes(1)
    expect(subscribeToStorage).toHaveBeenCalledTimes(1)
  })

  it('holds the box weakly in the storage listener', () => {
    const { storage, changeFromOutside } = createMemoryStorage<number>()
    const count = box(0)
    // A WeakRef whose box has been collected.
    vi.stubGlobal(
      'WeakRef',
      class {
        deref() {
          return undefined
        }
      },
    )
    try {
      withStorage(count, 'count', { storage })
    } finally {
      vi.unstubAllGlobals()
    }
    changeFromOutside('count', 3)
    expect(read(count)).toBe(0)
  })
})

describe('createJSONStorage', () => {
  it('reads and writes JSON in localStorage', () => {
    localStorage.setItem('json', JSON.stringify({ n: 1 }))
    const storage = createJSONStorage()
    expect(storage.getItem('json')).toEqual({ n: 1 })
    storage.setItem('json', { n: 2 })
    expect(localStorage.getItem('json')).toBe('{"n":2}')
  })

  it('returns nothing for missing or unparsable data', () => {
    localStorage.setItem('broken', '{')
    const storage = createJSONStorage()
    expect(storage.getItem('missing')).toBeUndefined()
    expect(storage.getItem('broken')).toBeUndefined()
  })

  it('stores nothing without Web Storage', () => {
    const storage = createJSONStorage(() => undefined)
    storage.setItem('key', 1)
    expect(storage.getItem('key')).toBeUndefined()
  })

  it('calls back on a storage event for its key', () => {
    const storage = createJSONStorage(() => sessionStorage)
    const callback = vi.fn()
    const unsubscribe = storage.subscribe!('theme', callback)
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'theme',
        storageArea: sessionStorage,
      }),
    )
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'other',
        storageArea: sessionStorage,
      }),
    )
    unsubscribe()
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'theme',
        storageArea: sessionStorage,
      }),
    )
    expect(callback).toHaveBeenCalledTimes(1)
  })
})
