import { describe, expect, it, vi } from 'vitest'
import {
  action,
  derive,
  subscribe,
  unstable_bindBoxApi,
} from 'zustand/chozoh/vanilla'
import type { Derived } from 'zustand/chozoh/vanilla'

const writes: [object, unknown][] = []
// A host that records what it is sent, standing in for React's store.
const box = unstable_bindBoxApi(
  (initial) => ({ initial }),
  (host, value) => {
    writes.push([host, value])
  },
)

describe('action', () => {
  it('keeps the value when the host refuses a write', () => {
    const refusing = unstable_bindBoxApi(
      (initial) => ({ initial }),
      () => {
        throw new Error('refused')
      },
    )
    const count = refusing(1)
    expect(action((_get, set) => set(count, 2))).toThrow('refused')
    expect(action((get) => get(count))()).toBe(1)
  })

  it('returns the result and passes arguments', () => {
    const count = box(1)
    const add = action((get, set, n: number) => {
      set(count, get(count) + n)
      return get(count)
    })
    expect(add(2)).toBe(3)
    expect(action((get) => get(count))()).toBe(3)
  })

  it('notifies once per batch with the latest value', () => {
    const a = box(0)
    const b = box(0)
    const seen: string[] = []
    subscribe(a, (value) => seen.push(`a:${value}`))
    subscribe(b, (value) => seen.push(`b:${value}`))
    action((_get, set) => {
      set(a, 1)
      expect(seen).toEqual([])
      set(a, 2)
      set(b, 3)
    })()
    expect(seen).toEqual(['a:2', 'b:3'])
  })

  it('passes equal writes to the host but does not notify', () => {
    const count = box(0)
    const listener = vi.fn()
    subscribe(count, listener)
    writes.length = 0
    action((_get, set) => set(count, 0))()
    expect(writes).toEqual([[count, 0]])
    expect(listener).not.toHaveBeenCalled()
  })

  it('does not notify when a batch ends on the value it started with', () => {
    const count = box(0)
    const listener = vi.fn()
    subscribe(count, listener)
    action((_get, set) => {
      set(count, 1)
      set(count, 0)
    })()
    expect(listener).not.toHaveBeenCalled()
  })

  it('joins an outer batch when nested', () => {
    const count = box(0)
    const seen: number[] = []
    subscribe(count, (value) => seen.push(value))
    const increment = action((get, set) => set(count, get(count) + 1))
    action(() => {
      increment()
      increment()
    })()
    expect(seen).toEqual([2])
  })

  it('keeps writes, notifies and rethrows when the body throws', () => {
    const count = box(0)
    const listener = vi.fn()
    subscribe(count, listener)
    const fail = action((_get, set) => {
      set(count, 1)
      throw new Error('boom')
    })
    expect(fail).toThrow('boom')
    expect(listener).toHaveBeenCalledWith(1)
    expect(action((get) => get(count))()).toBe(1)
  })

  it('applies and notifies each write after an await at once', async () => {
    const count = box(0)
    const seen: number[] = []
    subscribe(count, (value) => seen.push(value))
    const load = action(async (_get, set) => {
      set(count, 1)
      await Promise.resolve()
      set(count, 2)
      expect(seen).toEqual([1, 2])
      set(count, 3)
    })
    const done = load()
    expect(seen).toEqual([1])
    await done
    expect(seen).toEqual([1, 2, 3])
  })

  it('rejects setting a derived value or a non-box', () => {
    const doubled = derive(() => 2)
    const setDerived = action((_get, set) => {
      set(doubled as never, 3)
    })
    expect(setDerived).toThrow('A derived value cannot be set')
    const setOther = action((_get, set) => set({} as never, 3))
    expect(setOther).toThrow('Not a box')
  })
})

describe('subscribe', () => {
  it('runs a callback that calls an action in a later pass', () => {
    const a = box(0)
    const b = box(0)
    const seen: string[] = []
    const copy = action((_get, set, value: number) => set(b, value))
    subscribe(a, (value) => {
      seen.push(`a:${value}`)
      copy(value * 10)
      seen.push('a done')
    })
    subscribe(b, (value) => seen.push(`b:${value}`))
    action((_get, set) => set(a, 1))()
    expect(seen).toEqual(['a:1', 'a done', 'b:10'])
  })

  it('calls each callback once per action, with that action’s result', () => {
    const count = box(0)
    const increment = action((get, set) => set(count, get(count) + 1))
    const readCount = action((get) => get(count))
    const doubled = derive((get) => get(count) * 2)
    const first: number[] = []
    const second: string[] = []
    const derivedSeen: number[] = []
    subscribe(count, (value) => {
      first.push(value)
      if (value === 1) {
        increment()
      }
    })
    subscribe(count, (value) => second.push(`${value}/${readCount()}`))
    subscribe(doubled, (value) => derivedSeen.push(value))
    increment()
    // The increment() in the first callback is its own action.
    expect(first).toEqual([1, 2])
    expect(second).toEqual(['1/2', '2/2'])
    expect(derivedSeen).toEqual([2, 4])
  })

  it('skips callbacks removed during a pass and defers ones added', () => {
    const count = box(0)
    const seen: string[] = []
    let unsubscribeSecond = () => {}
    subscribe(count, (value) => {
      seen.push(`first:${value}`)
      unsubscribeSecond()
      subscribe(count, (later) => seen.push(`added:${later}`))
    })
    unsubscribeSecond = subscribe(count, (value) =>
      seen.push(`second:${value}`),
    )
    const set = action((_get, setBox, value: number) => setBox(count, value))
    set(1)
    expect(seen).toEqual(['first:1'])
    seen.length = 0
    set(2)
    expect(seen).toEqual(['first:2', 'added:2'])
  })

  it('runs every callback and rethrows the first error', () => {
    const count = box(0)
    const later = vi.fn()
    subscribe(count, () => {
      throw new Error('first')
    })
    subscribe(count, () => {
      throw new Error('second')
    })
    subscribe(count, later)
    const set = action((_get, setBox) => setBox(count, 1))
    expect(set).toThrow('first')
    expect(later).toHaveBeenCalledWith(1)
  })

  it('rethrows a callback’s error over the body’s when both throw', () => {
    const count = box(0)
    const later = vi.fn()
    subscribe(count, (value) => {
      if (value === 1) {
        throw new Error('callback')
      }
    })
    subscribe(count, later)
    const fail = action((_get, set, value: number) => {
      set(count, value)
      throw new Error('body')
    })
    expect(() => fail(1)).toThrow('callback')
    expect(later).toHaveBeenCalledWith(1)
    expect(action((get) => get(count))()).toBe(1)
    // The batch ended, so the next action notifies as usual.
    expect(() => fail(2)).toThrow('body')
    expect(later).toHaveBeenLastCalledWith(2)
  })

  it('rethrows an error from a later pass from the outermost action', () => {
    const a = box(0)
    const b = box(0)
    const updateA = action((_get, set) => set(a, 1))
    const updateB = action((_get, set) => set(b, 1))
    let updateBReturned = false
    subscribe(a, () => {
      updateB()
      updateBReturned = true
    })
    subscribe(b, () => {
      throw new Error('failed')
    })
    expect(updateA).toThrow('failed')
    expect(updateBReturned).toBe(true)
  })

  it('notifies actions run in one pass together in the next pass', () => {
    const a = box(0)
    const b = box(0)
    const c = box(0)
    const setBox = action((_get, set, target: typeof b, value: number) =>
      set(target, value),
    )
    const seen: string[] = []
    subscribe(a, () => {
      setBox(b, 1)
      setBox(b, 2)
      setBox(c, 1)
    })
    subscribe(b, (value) => seen.push(`b:${value}`))
    subscribe(c, (value) => seen.push(`c:${value}`))
    setBox(a, 1)
    expect(seen).toEqual(['b:2', 'c:1'])
  })

  it('runs on changes only, and stops after unsubscribing', () => {
    const count = box(0)
    const listener = vi.fn()
    const unsubscribe = subscribe(count, listener)
    expect(listener).not.toHaveBeenCalled()
    const set = action((_get, setBox, value: number) => setBox(count, value))
    set(1)
    unsubscribe()
    set(2)
    expect(listener).toHaveBeenCalledTimes(1)
  })
})

describe('derive', () => {
  it('computes from the latest values in an action', () => {
    const price = box(100)
    const quantity = box(2)
    const total = derive((get) => get(price) * get(quantity))
    const readTotal = action((get) => get(total))
    expect(readTotal()).toBe(200)
    action((_get, set) => set(quantity, 3))()
    expect(readTotal()).toBe(300)
  })

  it('tracks sources dynamically', () => {
    const enabled = box(true)
    const a = box('a')
    const b = box('b')
    const selected = derive((get) => (get(enabled) ? get(a) : get(b)))
    const seen: string[] = []
    subscribe(selected, (value) => seen.push(value))
    const set = action((_get, setBox, value: string) => setBox(b, value))
    set('b2')
    expect(seen).toEqual([])
    action((_get, setBox) => setBox(enabled, false))()
    set('b3')
    expect(seen).toEqual(['b2', 'b3'])
  })

  it('notifies a subscriber only when the result changes', () => {
    const count = box(1)
    const isEven = derive((get) => get(count) % 2 === 0)
    const seen: boolean[] = []
    subscribe(isEven, (value) => seen.push(value))
    const set = action((_get, setBox, value: number) => setBox(count, value))
    set(3)
    set(4)
    set(6)
    set(7)
    expect(seen).toEqual([true, false])
  })

  it('tracks sources read through nested derived values', () => {
    const count = box(1)
    const doubled = derive((get) => get(count) * 2)
    const quadrupled = derive((get) => get(doubled) * 2)
    const seen: number[] = []
    subscribe(quadrupled, (value) => seen.push(value))
    action((_get, set) => set(count, 2))()
    expect(seen).toEqual([8])
  })

  it('computes a subscribed nested value once per change', () => {
    const count = box(1)
    const inner = vi.fn((get) => get(count) * 2)
    const doubled = derive<number>(inner)
    const quadrupled = derive((get) => get(doubled) * 2)
    subscribe(doubled, () => {})
    subscribe(quadrupled, () => {})
    inner.mockClear()
    action((_get, set) => set(count, 2))()
    expect(inner).toHaveBeenCalledTimes(1)
  })

  it('keeps the latest result between reads', () => {
    const count = box(1)
    const fn = vi.fn((get) => get(count) * 2)
    const doubled = derive<number>(fn)
    const readDoubled = action((get) => get(doubled))
    readDoubled()
    readDoubled()
    expect(fn).toHaveBeenCalledTimes(1)
    action((_get, set) => set(count, 2))()
    expect(readDoubled()).toBe(4)
    expect(readDoubled()).toBe(4)
    expect(fn).toHaveBeenCalledTimes(2)
  })

  it('ends with the error get threw, even if the function catches it', () => {
    const count = box(-1)
    const checked = derive((get) => {
      if (get(count) < 0) {
        throw new Error('negative')
      }
      return get(count)
    })
    const caught = derive((get) => {
      try {
        return get(checked)
      } catch {
        return 0
      }
    })
    expect(action((get) => get(caught))).toThrow('negative')
  })

  it('throws instead of returning a rejected promise when get throws', () => {
    const count = box(-1)
    const checked = derive((get) => {
      if (get(count) < 0) {
        throw new Error('negative')
      }
      return get(count)
    })
    const loaded = derive(async (get) => get(checked))
    expect(action((get) => get(loaded))).toThrow('negative')
  })

  it('keeps the previous result and rethrows when a subscribed value throws', () => {
    const count = box(1)
    const checked = derive((get) => {
      const value = get(count)
      if (value < 0) {
        throw new Error('negative')
      }
      return value
    })
    const seen: number[] = []
    subscribe(checked, (value) => seen.push(value))
    const set = action((_get, setBox, value: number) => setBox(count, value))
    expect(() => set(-1)).toThrow('negative')
    set(2)
    expect(seen).toEqual([2])
  })

  it('recomputes when a nested value has a newer result for the same values', () => {
    const id = box(1)
    let fetches = 0
    const user = derive((get) => ({ id: get(id), fetch: ++fetches }))
    const alias = derive((get) => get(user))
    const read = action(
      (get, _set, source: Derived<{ id: number; fetch: number }>) =>
        get(source),
    )
    const setId = action((_get, set, value: number) => set(id, value))
    read(alias)
    setId(2)
    read(user)
    setId(1)
    expect(read(alias)).toBe(read(user))
    expect(fetches).toBe(3)
  })

  it('retries a subscribed value when a box a failed run read changes', () => {
    const selected = box(false)
    const a = box(1)
    const b = box(0)
    const result = derive((get) => {
      if (!get(selected)) {
        return get(a)
      }
      const value = get(b)
      if (value === 0) {
        throw new Error('Invalid value')
      }
      return value
    })
    const seen: number[] = []
    subscribe(result, (value) => seen.push(value))
    const select = action((_get, set) => set(selected, true))
    const setB = action((_get, set, value: number) => set(b, value))
    expect(select).toThrow('Invalid value')
    setB(5)
    expect(seen).toEqual([5])
  })

  it('keeps notifications and the result apart in a batch that ends where it began', () => {
    const count = box(0)
    const data = derive((get) => ({ count: get(count) }))
    const read = action((get) => get(data))
    const seen: unknown[] = []
    subscribe(data, (value) => seen.push(value))
    const before = read()
    action((get, set) => {
      set(count, 1)
      get(data)
      set(count, 0)
    })()
    // No notification, because no source changed in the end.
    expect(seen).toEqual([])
    // The read in between replaced the latest result, so the identity is
    // new, though the value is equal.
    const after = read()
    expect(after).toEqual(before)
    expect(after).not.toBe(before)
  })

  it('cannot stop an async function from calling an action after await', async () => {
    const count = box(0)
    const increment = action((get, set) => set(count, get(count) + 1))
    const sneaky = derive(async (get) => {
      get(count)
      await Promise.resolve()
      increment()
    })
    await action((get) => get(sneaky))()
    expect(action((get) => get(count))()).toBe(1)
  })

  it('computes each value in a diamond once per change, without glitches', () => {
    const x = box(1)
    const runs = { left: 0, right: 0, both: 0 }
    const left = derive((get) => (runs.left++, get(x) + 1))
    const right = derive((get) => (runs.right++, get(x) * 10))
    const both = derive((get) => (runs.both++, `${get(left)},${get(right)}`))
    const seen: string[] = []
    subscribe(both, (value) => seen.push(value))
    action((_get, set) => set(x, 2))()
    expect(seen).toEqual(['3,20'])
    expect(runs).toEqual({ left: 2, right: 2, both: 2 })
  })

  it('throws on a cycle', () => {
    const self: { value?: Derived<number> } = {}
    self.value = derive((get): number => get(self.value!) + 1)
    expect(action((get) => get(self.value!))).toThrow(
      'A derived value depends on itself',
    )
  })

  it('throws when an action runs inside derive', () => {
    const count = box(0)
    const increment = action((get, set) => set(count, get(count) + 1))
    const bad = derive(() => {
      increment()
      return 0
    })
    expect(action((get) => get(bad))).toThrow(
      'An action cannot run inside derive',
    )
  })

  it('rejects get after the first await', async () => {
    const id = box(1)
    const late = derive(async (get) => {
      await Promise.resolve()
      return get(id)
    })
    await expect(action((get) => get(late))()).rejects.toThrow(
      'Call get before the first await in derive',
    )
  })
})
