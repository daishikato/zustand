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
  const callbacks = new Map<string, Set<() => void>>()
  const storage = {
    getItem: vi.fn((key: string) => data.get(key)),
    setItem: vi.fn((key: string, value: T) => {
      data.set(key, value)
    }),
    subscribe: (key: string, callback: () => void) => {
      let set = callbacks.get(key)
      if (!set) {
        callbacks.set(key, (set = new Set()))
      }
      set.add(callback)
      return () => set.delete(callback)
    },
  }
  const changeFromOutside = (key: string, value: T) => {
    data.set(key, value)
    callbacks.get(key)?.forEach((callback) => callback())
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
  it('attaches again when called again for the same box and key', () => {
    const { storage, changeFromOutside } = createMemoryStorage<number>({
      count: 1,
    })
    const subscribeToStorage = vi.spyOn(storage, 'subscribe')
    const count = box(0)
    withStorage(count, 'count', { storage })
    withStorage(count, 'count', { storage })
    expect(storage.getItem).toHaveBeenCalledTimes(2)
    expect(subscribeToStorage).toHaveBeenCalledTimes(2)
    expect(read(count)).toBe(1)
    // The first call loaded 1 before the second attached, so neither saves.
    expect(storage.setItem).not.toHaveBeenCalled()
    write(count, 2)
    expect(storage.setItem.mock.calls).toEqual([
      ['count', 2],
      ['count', 2],
    ])
    storage.setItem.mockClear()
    changeFromOutside('count', 3)
    expect(read(count)).toBe(3)
    // One attachment loads and skips saving; the other saves it back once.
    expect(storage.setItem.mock.calls).toEqual([['count', 3]])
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

describe('withStorage edge cases', () => {
  it('throws from the action after the box changes when saving fails', () => {
    const { storage } = createMemoryStorage<number>()
    storage.setItem.mockImplementation(() => {
      throw new Error('quota exceeded')
    })
    const count = box(0)
    withStorage(count, 'count', { storage })
    expect(() => write(count, 1)).toThrow('quota exceeded')
    expect(read(count)).toBe(1)
  })

  it('keeps two boxes with the same key apart within a tab', () => {
    const { storage } = createMemoryStorage<number>()
    const first = withStorage(box(0), 'count', { storage })
    const second = withStorage(box(0), 'count', { storage })
    write(first, 1)
    expect(read(second)).toBe(0)
  })

  it('saves one box under every key it is stored with', () => {
    const { storage, data } = createMemoryStorage<number>({ a: 1, b: 2 })
    const count = box(0)
    withStorage(count, 'a', { storage })
    withStorage(count, 'b', { storage })
    // The last key loaded wins.
    expect(read(count)).toBe(2)
    write(count, 3)
    expect(Object.fromEntries(data)).toEqual({ a: 3, b: 3 })
  })

  it('applies the options of every call for the same key', () => {
    const first = createMemoryStorage<string>({ theme: 'sepia' })
    const second = createMemoryStorage<string>({ theme: 'dark' })
    const theme = box('light')
    withStorage(theme, 'theme', { storage: first.storage })
    expect(read(theme)).toBe('sepia')
    withStorage(theme, 'theme', {
      storage: second.storage,
      schema: themeSchema,
    })
    // The second call loads too, and its schema accepts 'dark'.
    expect(read(theme)).toBe('dark')
    write(theme, 'light')
    expect(first.data.get('theme')).toBe('light')
    expect(second.data.get('theme')).toBe('light')
    // Each call reads its own storage with its own schema.
    first.changeFromOutside('theme', 'sepia')
    expect(read(theme)).toBe('sepia')
    second.changeFromOutside('theme', 'sepia')
    expect(read(theme)).toBe('sepia')
    second.changeFromOutside('theme', 'dark')
    expect(read(theme)).toBe('dark')
  })

  it('keeps the value when the key is removed elsewhere', () => {
    const { storage, data, changeFromOutside } = createMemoryStorage<number>({
      count: 1,
    })
    const count = withStorage(box(0), 'count', { storage })
    data.delete('count')
    changeFromOutside('count', undefined as unknown as number)
    expect(read(count)).toBe(1)
  })

  it('treats a stored undefined as missing in JSON storage', () => {
    const text = new Map<string, string>()
    const storage = createJSONStorage(() => ({
      getItem: (key) => text.get(key) ?? null,
      // Web Storage turns any value into a string.
      setItem: (key, value) => text.set(key, String(value)),
    }))
    const value = withStorage(box<unknown>(1), 'value', { storage })
    write(value, undefined)
    expect(text.get('value')).toBe('undefined')
    const again = withStorage(box<unknown>(7), 'value', { storage })
    expect(read(again)).toBe(7)
  })

  it('does not save back a value a storage reports while saving', () => {
    // A storage that notifies its own writes at once, with a parsed copy.
    const text = new Map<string, string>()
    const callbacks = new Set<() => void>()
    const storage: Storage<{ n: number }> = {
      getItem: (key) => {
        const stored = text.get(key)
        return stored === undefined ? undefined : JSON.parse(stored)
      },
      setItem: vi.fn((key: string, value: { n: number }) => {
        text.set(key, JSON.stringify(value))
        callbacks.forEach((callback) => callback())
      }),
      subscribe: (_key, callback) => {
        callbacks.add(callback)
        return () => callbacks.delete(callback)
      },
    }
    const item = withStorage(box({ n: 0 }), 'item', { storage })
    write(item, { n: 1 })
    expect(storage.setItem).toHaveBeenCalledTimes(1)
    expect(read(item)).toEqual({ n: 1 })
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
