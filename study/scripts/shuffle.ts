// Seeded shuffle (mulberry32), so every random order in the study is reproducible.
export function shuffle<T>(items: T[], seed: number) {
  const random = seededRandom(seed)
  return items
    .map((item) => ({ item, key: random() }))
    .toSorted((a, b) => a.key - b.key)
    .map((entry) => entry.item)
}

// mulberry32: numbers in [0, 1) from a 32-bit seed.
export function seededRandom(seed: number) {
  const state = { value: seed >>> 0 }
  return () => {
    state.value = (state.value + 0x6d2b79f5) >>> 0
    const t1 = Math.imul(state.value ^ (state.value >>> 15), state.value | 1)
    const t2 = (t1 + Math.imul(t1 ^ (t1 >>> 7), t1 | 61)) ^ t1
    return ((t2 ^ (t2 >>> 14)) >>> 0) / 4294967296
  }
}
