export interface ModelAction<S> {
  readonly name: string;
  readonly guard?: (state: Readonly<S>) => boolean;
  readonly step: (state: Readonly<S>) => S;
}

export interface ModelInvariant<S> {
  readonly name: string;
  readonly check: (state: Readonly<S>) => boolean;
}

export interface ModelSpec<S> {
  readonly name: string;
  readonly init: () => S;
  readonly actions: readonly ModelAction<S>[];
  readonly invariants: readonly ModelInvariant<S>[];
  readonly serialize?: (state: Readonly<S>) => string;
  /** Optional predicate identifying legal terminal states when checking for deadlocks. */
  readonly isTerminal?: (state: Readonly<S>) => boolean;
  readonly checkDeadlocks?: boolean;
  readonly maxStates?: number;
}

export interface Counterexample<S> {
  readonly kind: "invariant" | "deadlock";
  readonly invariantName?: string;
  readonly trace: readonly string[];
  readonly state: S;
}

export interface ModelCheckResult<S> {
  readonly name: string;
  readonly ok: boolean;
  readonly statesVisited: number;
  readonly transitionsChecked: number;
  readonly maxDepth: number;
  readonly counterexample?: Counterexample<S>;
}

function canonicalSerialize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalSerialize).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalSerialize(v)}`);
  return `{${entries.join(",")}}`;
}

/**
 * Exhaustive BFS finite-state model checker (TLC / Stateright style).
 *
 * Explores every reachable state from `spec.init()` under all enabled actions,
 * verifying every invariant on every reachable state and reporting the shortest
 * counterexample trace on the first violation.
 */
export function checkModel<S>(spec: ModelSpec<S>): ModelCheckResult<S> {
  const serialize = spec.serialize ?? canonicalSerialize;
  const maxStates = spec.maxStates ?? 50_000;

  interface Node {
    readonly state: S;
    readonly trace: readonly string[];
  }

  const initialState = spec.init();
  const visited = new Set<string>([serialize(initialState)]);
  const queue: Node[] = [{ state: initialState, trace: [] }];
  let cursor = 0;
  let transitionsChecked = 0;
  let maxDepth = 0;

  while (cursor < queue.length) {
    const current = queue[cursor++];
    if (!current) break;
    if (current.trace.length > maxDepth) {
      maxDepth = current.trace.length;
    }

    for (const inv of spec.invariants) {
      if (!inv.check(current.state)) {
        return {
          name: spec.name,
          ok: false,
          statesVisited: visited.size,
          transitionsChecked,
          maxDepth,
          counterexample: {
            kind: "invariant",
            invariantName: inv.name,
            trace: current.trace,
            state: current.state,
          },
        };
      }
    }

    let enabledCount = 0;
    for (const action of spec.actions) {
      if (action.guard && !action.guard(current.state)) continue;
      enabledCount++;
      transitionsChecked++;
      const nextState = action.step(current.state);
      const key = serialize(nextState);
      if (!visited.has(key)) {
        if (visited.size >= maxStates) {
          throw new Error(
            `Model "${spec.name}" exceeded maxStates (${maxStates}). Narrow the finite domain or raise maxStates explicitly.`,
          );
        }
        visited.add(key);
        queue.push({
          state: nextState,
          trace: [...current.trace, action.name],
        });
      }
    }

    if (
      spec.checkDeadlocks &&
      enabledCount === 0 &&
      !(spec.isTerminal?.(current.state) ?? false)
    ) {
      return {
        name: spec.name,
        ok: false,
        statesVisited: visited.size,
        transitionsChecked,
        maxDepth,
        counterexample: {
          kind: "deadlock",
          trace: current.trace,
          state: current.state,
        },
      };
    }
  }

  return {
    name: spec.name,
    ok: true,
    statesVisited: visited.size,
    transitionsChecked,
    maxDepth,
  };
}

export function formatCounterexample<S>(result: ModelCheckResult<S>): string {
  if (result.ok || !result.counterexample) {
    return `${result.name}: OK (${result.statesVisited} states, ${result.transitionsChecked} transitions, depth ${result.maxDepth})`;
  }
  const ce = result.counterexample;
  const header =
    ce.kind === "deadlock"
      ? `${result.name}: DEADLOCK reached`
      : `${result.name}: INVARIANT VIOLATED (${ce.invariantName})`;
  const steps = ce.trace.length === 0 ? "(init)" : ce.trace.join(" -> ");
  return `${header}\n  Trace: ${steps}\n  State: ${canonicalSerialize(ce.state)}`;
}
