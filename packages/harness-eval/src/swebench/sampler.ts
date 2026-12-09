import type { SweBenchCategory, SweBenchPoolEntry } from './pool';

/** Deterministic PRNG (Mulberry32) so any random draw can be replayed with --seed for fair A/B tests. */
export function createSeededRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: readonly T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const current = copy[i];
    const swap = copy[j];
    if (current !== undefined && swap !== undefined) {
      copy[i] = swap;
      copy[j] = current;
    }
  }
  return copy;
}

export interface SamplePoolOptions {
  readonly pool: readonly SweBenchPoolEntry[];
  readonly count: number;
  readonly seed?: number;
  readonly categories?: readonly SweBenchCategory[];
  readonly ids?: readonly string[];
  /** Round-robin across categories first so every type is balanced (default: true). */
  readonly stratified?: boolean;
}

export interface SamplePoolResult {
  readonly seed: number;
  readonly selected: readonly SweBenchPoolEntry[];
}

export function sampleSweBenchPool(options: SamplePoolOptions): SamplePoolResult {
  const seed = options.seed ?? Math.floor(Math.random() * 1_000_000);
  const rng = createSeededRng(seed);

  if (options.ids && options.ids.length > 0) {
    const byId = new Map(options.pool.map(item => [item.instanceId, item]));
    const selected: SweBenchPoolEntry[] = [];
    for (const id of options.ids) {
      const found = byId.get(id);
      if (!found) throw new Error(`Unknown SWE-bench instance_id in pool: ${id}`);
      selected.push(found);
    }
    return { seed, selected };
  }

  let candidates = [...options.pool];
  if (options.categories && options.categories.length > 0) {
    const allowed = new Set(options.categories);
    candidates = candidates.filter(item => allowed.has(item.category));
  }

  const targetCount = Math.max(1, Math.min(options.count, candidates.length));
  if (options.stratified === false) {
    return { seed, selected: shuffle(candidates, rng).slice(0, targetCount) };
  }

  // Group by category, shuffle category order and items within each category, then pick round-robin
  const grouped = new Map<SweBenchCategory, SweBenchPoolEntry[]>();
  for (const item of candidates) {
    const bucket = grouped.get(item.category) ?? [];
    bucket.push(item);
    grouped.set(item.category, bucket);
  }
  const orderedCategories = shuffle([...grouped.keys()], rng);
  const shuffledBuckets = new Map<SweBenchCategory, SweBenchPoolEntry[]>(
    orderedCategories.map(cat => [cat, shuffle(grouped.get(cat) ?? [], rng)]),
  );

  const selected: SweBenchPoolEntry[] = [];
  let cursor = 0;
  while (selected.length < targetCount) {
    let pickedAny = false;
    for (const cat of orderedCategories) {
      const bucket = shuffledBuckets.get(cat);
      const next = bucket?.[cursor];
      if (next) {
        selected.push(next);
        pickedAny = true;
        if (selected.length >= targetCount) break;
      }
    }
    if (!pickedAny) break;
    cursor++;
  }

  return { seed, selected };
}
