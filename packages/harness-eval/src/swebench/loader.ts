import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { SweBenchDatasetName, SweBenchInstance, SweBenchPoolEntry } from './pool';

function parseStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string');
    } catch {
      return [value];
    }
  }
  return [];
}

interface RawHfRow {
  instance_id?: string;
  repo?: string;
  base_commit?: string;
  problem_statement?: string;
  hints_text?: string;
  patch?: string;
  test_patch?: string;
  FAIL_TO_PASS?: unknown;
  PASS_TO_PASS?: unknown;
  difficulty?: string;
}

function hydrateEntry(entry: SweBenchPoolEntry, row: RawHfRow): SweBenchInstance {
  if (!row.base_commit || !row.problem_statement) {
    throw new Error(`Incomplete SWE-bench row for ${entry.instanceId}`);
  }
  return {
    ...entry,
    difficulty: row.difficulty ?? entry.difficulty,
    baseCommit: row.base_commit,
    problemStatement: row.problem_statement,
    hintsText: row.hints_text || undefined,
    goldPatch: row.patch ?? '',
    testPatch: row.test_patch ?? '',
    failToPass: parseStringList(row.FAIL_TO_PASS),
    passToPass: parseStringList(row.PASS_TO_PASS),
  };
}

async function fetchDatasetRowsByIds(
  dataset: SweBenchDatasetName,
  wantedIds: ReadonlySet<string>,
  fetchImpl: typeof fetch = fetch,
): Promise<Map<string, RawHfRow>> {
  const found = new Map<string, RawHfRow>();
  const pageSize = 100;
  let total = 600;

  for (let offset = 0; offset < total && found.size < wantedIds.size; offset += pageSize) {
    const url = `https://datasets-server.huggingface.co/rows?dataset=${encodeURIComponent(dataset)}&config=default&split=test&offset=${offset}&length=${pageSize}`;
    const res = await fetchImpl(url);
    if (!res.ok) {
      throw new Error(`Failed to fetch ${dataset} (HTTP ${res.status})`);
    }
    const payload = await res.json() as { num_rows_total?: number; rows?: Array<{ row?: RawHfRow }> };
    if (typeof payload.num_rows_total === 'number') total = payload.num_rows_total;
    for (const item of payload.rows ?? []) {
      const row = item.row;
      const id = row?.instance_id;
      if (row && id && wantedIds.has(id)) {
        found.set(id, row);
      }
    }
  }
  return found;
}

export async function loadLocalJsonlInstances(filePath: string): Promise<Map<string, RawHfRow>> {
  const text = await readFile(filePath, 'utf8');
  const map = new Map<string, RawHfRow>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const row = JSON.parse(line) as RawHfRow;
    if (row.instance_id) map.set(row.instance_id, row);
  }
  return map;
}

export interface LoadSweBenchOptions {
  readonly cacheRoot: string;
  readonly localDatasetFile?: string;
  readonly fetchImpl?: typeof fetch;
  readonly onProgress?: (line: string) => void;
}

/**
 * Loads full SWE-bench instances for selected pool entries with local JSON disk caching.
 */
export async function loadSweBenchInstances(
  entries: readonly SweBenchPoolEntry[],
  options: LoadSweBenchOptions,
): Promise<SweBenchInstance[]> {
  const instanceCacheDir = join(options.cacheRoot, 'instances');
  const result = new Map<string, SweBenchInstance>();
  const missing: SweBenchPoolEntry[] = [];

  for (const entry of entries) {
    const cacheFile = join(instanceCacheDir, `${entry.instanceId}.json`);
    try {
      const raw = await readFile(cacheFile, 'utf8');
      const parsed = JSON.parse(raw) as SweBenchInstance;
      if (parsed?.instanceId === entry.instanceId && parsed.baseCommit) {
        result.set(entry.instanceId, parsed);
        continue;
      }
    } catch {
      // Cache miss
    }
    missing.push(entry);
  }

  if (missing.length > 0 && options.localDatasetFile) {
    const localRows = await loadLocalJsonlInstances(options.localDatasetFile);
    for (let i = missing.length - 1; i >= 0; i--) {
      const entry = missing[i];
      if (!entry) continue;
      const row = localRows.get(entry.instanceId);
      if (row) {
        const hydrated = hydrateEntry(entry, row);
        result.set(entry.instanceId, hydrated);
        const cacheFile = join(instanceCacheDir, `${entry.instanceId}.json`);
        await mkdir(dirname(cacheFile), { recursive: true });
        await writeFile(cacheFile, JSON.stringify(hydrated, null, 2), 'utf8');
        missing.splice(i, 1);
      }
    }
  }

  if (missing.length > 0) {
    const byDataset = new Map<SweBenchDatasetName, SweBenchPoolEntry[]>();
    for (const entry of missing) {
      const list = byDataset.get(entry.dataset) ?? [];
      list.push(entry);
      byDataset.set(entry.dataset, list);
    }
    for (const [dataset, list] of byDataset) {
      options.onProgress?.(`[swebench] fetching ${list.length} instance(s) from ${dataset}...`);
      const wanted = new Set(list.map(e => e.instanceId));
      const fetched = await fetchDatasetRowsByIds(dataset, wanted, options.fetchImpl);
      for (const entry of list) {
        const row = fetched.get(entry.instanceId);
        if (!row) throw new Error(`Instance ${entry.instanceId} not found in ${dataset}`);
        const hydrated = hydrateEntry(entry, row);
        result.set(entry.instanceId, hydrated);
        const cacheFile = join(instanceCacheDir, `${entry.instanceId}.json`);
        await mkdir(dirname(cacheFile), { recursive: true });
        await writeFile(cacheFile, JSON.stringify(hydrated, null, 2), 'utf8');
      }
    }
  }

  return entries.flatMap(e => {
    const hydrated = result.get(e.instanceId);
    return hydrated ? [hydrated] : [];
  });
}
