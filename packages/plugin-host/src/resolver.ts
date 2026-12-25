import {
  KERNEL_SINGLETON_SLOTS,
  type KernelSingletonSlot,
  type PluginActivationStatus,
  type PluginDiagnostic,
  type PluginManifest,
  type PluginSourceKind,
} from "@alpha/plugin-sdk";
import { evaluateProjectPluginTrust, type ProjectTrustInput } from "./trust";

export interface PluginCandidate {
  readonly manifest: PluginManifest;
  readonly source: PluginSourceKind;
  readonly rootDir?: string;
  readonly entryPath?: string;
}

export interface ResolvePluginPlanOptions {
  readonly disabledIds?: readonly string[];
  readonly slots?: Readonly<Partial<Record<KernelSingletonSlot, string>>>;
  readonly projectTrust?: ProjectTrustInput;
}

export interface ResolvedPluginRecord {
  readonly candidate: PluginCandidate;
  readonly status: PluginActivationStatus;
  /** True when this plugin is the selected owner of its declared singleton slot. */
  readonly activeSlotOwner: boolean;
  readonly reason?: string;
}

export interface ResolvedPluginPlan {
  /** Active plugins sorted in deterministic topological dependency order. */
  readonly loadOrder: readonly ResolvedPluginRecord[];
  /** All candidates with their final resolution statuses. */
  readonly records: readonly ResolvedPluginRecord[];
  /** Winning plugin ID per singleton slot (at most 1 per slot: PLUG-2). */
  readonly slotOwners: Readonly<Partial<Record<KernelSingletonSlot, string>>>;
  /** Map from service ID to providing plugin ID for active candidates. */
  readonly serviceProviders: Readonly<Record<string, string>>;
  readonly diagnostics: readonly PluginDiagnostic[];
}

/**
 * Resolves a CLI short alias (e.g. "memory" -> "@alpha/memory") unambiguously.
 * Returns undefined when not found or ambiguous.
 */
export function resolvePluginAlias(
  query: string,
  pluginIds: readonly string[],
): { readonly id?: string; readonly ambiguous?: readonly string[] } {
  const trimmed = query.trim();
  if (!trimmed) return {};
  if (pluginIds.includes(trimmed)) return { id: trimmed };
  const alphaDirect = `@alpha/${trimmed}`;
  if (pluginIds.includes(alphaDirect)) return { id: alphaDirect };
  const matches = pluginIds.filter(id => {
    const slash = id.lastIndexOf("/");
    const tail = slash >= 0 ? id.slice(slash + 1) : id;
    return tail === trimmed || tail === `alphacode-plugin-${trimmed}`;
  });
  if (matches.length === 1) return { id: matches[0] };
  if (matches.length > 1) return { ambiguous: Object.freeze(matches) };
  return {};
}

/**
 * Pure, deterministic plugin planner enforcing:
 * - PLUG-1: Project trust gate dominance
 * - PLUG-2: Singleton slot exclusivity (<= 1 active owner per slot; no silent override on conflict)
 * - PLUG-3: Acyclic topological soundness (requires/optionalServices ordering, cycle rejection)
 */
export function resolvePluginPlan(
  candidates: readonly PluginCandidate[],
  options: ResolvePluginPlanOptions = {},
): ResolvedPluginPlan {
  const diagnostics: PluginDiagnostic[] = [];
  const disabledSet = new Set(options.disabledIds ?? []);
  const trustDecision = options.projectTrust
    ? evaluateProjectPluginTrust(options.projectTrust)
    : { trusted: false, reason: "project_untrusted" as const };

  // Deduplicate by ID (first-wins by precedence: builtin < user < profile < project < ephemeral or explicit input order).
  const byId = new Map<string, PluginCandidate>();
  const recordMap = new Map<string, {
    candidate: PluginCandidate;
    status: PluginActivationStatus;
    activeSlotOwner: boolean;
    reason?: string;
  }>();

  for (const candidate of candidates) {
    const id = candidate.manifest.id;
    if (byId.has(id)) {
      diagnostics.push(Object.freeze({
        code: "PLUGIN_DUPLICATE_ID",
        severity: "warning",
        pluginId: id,
        message: `Duplicate plugin ID "${id}" ignored (first registration takes precedence).`,
      }));
      continue;
    }
    byId.set(id, candidate);

    // PLUG-1: Project trust gate ALWAYS dominates before activation.
    if (candidate.source === "project" && !trustDecision.trusted) {
      diagnostics.push(Object.freeze({
        code: trustDecision.reason === "digest_mismatch" ? "PLUGIN_DIGEST_MISMATCH" : "PLUGIN_UNTRUSTED_PROJECT",
        severity: "warning",
        pluginId: id,
        message: `Project plugin "${id}" skipped (${trustDecision.reason}).`,
      }));
      recordMap.set(id, {
        candidate,
        status: "untrusted",
        activeSlotOwner: false,
        reason: trustDecision.reason,
      });
      continue;
    }

    if (disabledSet.has(id)) {
      recordMap.set(id, {
        candidate,
        status: "disabled",
        activeSlotOwner: false,
        reason: "disabled",
      });
      continue;
    }

    recordMap.set(id, {
      candidate,
      status: "active",
      activeSlotOwner: false,
    });
  }

  // PLUG-2: Singleton slot arbitration across currently eligible candidates.
  const slotOwners: Partial<Record<KernelSingletonSlot, string>> = {};
  for (const slot of KERNEL_SINGLETON_SLOTS) {
    const contenders = Array.from(recordMap.values()).filter(
      rec => rec.status === "active" && rec.candidate.manifest.slot === slot,
    );
    if (contenders.length === 0) continue;

    const configured = options.slots?.[slot];
    if (contenders.length === 1) {
      const only = contenders[0]!;
      if (configured && configured !== only.candidate.manifest.id) {
        diagnostics.push(Object.freeze({
          code: "PLUGIN_NOT_FOUND",
          severity: "warning",
          pluginId: configured,
          message: `Configured slot "${slot}" owner "${configured}" is not available; falling back to "${only.candidate.manifest.id}".`,
        }));
      }
      only.activeSlotOwner = true;
      slotOwners[slot] = only.candidate.manifest.id;
      continue;
    }

    // Multiple contenders for the same singleton slot.
    if (configured) {
      const chosen = contenders.find(c => c.candidate.manifest.id === configured);
      if (chosen) {
        chosen.activeSlotOwner = true;
        slotOwners[slot] = chosen.candidate.manifest.id;
        for (const other of contenders) {
          if (other === chosen) continue;
          other.activeSlotOwner = false;
          diagnostics.push(Object.freeze({
            code: "PLUGIN_SLOT_SHADOWED",
            severity: "info",
            pluginId: other.candidate.manifest.id,
            message: `Slot "${slot}" is owned by "${chosen.candidate.manifest.id}"; "${other.candidate.manifest.id}" will not bind this slot.`,
          }));
        }
        continue;
      }
    }

    // No valid explicit choice: if exactly one builtin official contender exists, pick it deterministically;
    // otherwise refuse silent override and mark all contenders as conflict (PLUG-2).
    const officialContenders = contenders.filter(c => c.candidate.source === "builtin");
    if (officialContenders.length === 1) {
      const chosen = officialContenders[0]!;
      chosen.activeSlotOwner = true;
      slotOwners[slot] = chosen.candidate.manifest.id;
      for (const other of contenders) {
        if (other === chosen) continue;
        other.activeSlotOwner = false;
        diagnostics.push(Object.freeze({
          code: "PLUGIN_SLOT_CONFLICT",
          severity: "warning",
          pluginId: other.candidate.manifest.id,
          message: `Slot "${slot}" defaults to official "${chosen.candidate.manifest.id}". Run \`alphacode plugin use ${slot} ${other.candidate.manifest.id}\` to switch.`,
        }));
      }
      continue;
    }

    for (const contender of contenders) {
      contender.status = "conflict";
      contender.activeSlotOwner = false;
      contender.reason = `slot_conflict:${slot}`;
      diagnostics.push(Object.freeze({
        code: "PLUGIN_SLOT_CONFLICT",
        severity: "error",
        pluginId: contender.candidate.manifest.id,
        message: `Multiple plugins contend for singleton slot "${slot}" without explicit selection.`,
      }));
    }
  }

  // Build service provider map among active records.
  const serviceProviders: Record<string, string> = {};
  for (const rec of recordMap.values()) {
    if (rec.status !== "active") continue;
    for (const serviceId of rec.candidate.manifest.provides) {
      if (serviceProviders[serviceId] && serviceProviders[serviceId] !== rec.candidate.manifest.id) {
        rec.status = "conflict";
        rec.activeSlotOwner = false;
        rec.reason = `duplicate_service:${serviceId}`;
        if (rec.candidate.manifest.slot && slotOwners[rec.candidate.manifest.slot] === rec.candidate.manifest.id) {
          delete slotOwners[rec.candidate.manifest.slot];
        }
        diagnostics.push(Object.freeze({
          code: "PLUGIN_DUPLICATE_SERVICE",
          severity: "error",
          pluginId: rec.candidate.manifest.id,
          message: `Service "${serviceId}" is already provided by "${serviceProviders[serviceId]}".`,
        }));
        break;
      }
      serviceProviders[serviceId] = rec.candidate.manifest.id;
    }
  }

  // PLUG-3: Iteratively prune plugins with missing required dependencies until fixed point.
  let pruned = true;
  while (pruned) {
    pruned = false;
    for (const rec of recordMap.values()) {
      if (rec.status !== "active") continue;
      for (const reqService of rec.candidate.manifest.requires) {
        const providerId = serviceProviders[reqService];
        const providerRec = providerId ? recordMap.get(providerId) : undefined;
        if (!providerRec || providerRec.status !== "active" || providerId === rec.candidate.manifest.id) {
          rec.status = "skipped";
          rec.activeSlotOwner = false;
          rec.reason = `missing_dependency:${reqService}`;
          if (rec.candidate.manifest.slot && slotOwners[rec.candidate.manifest.slot] === rec.candidate.manifest.id) {
            delete slotOwners[rec.candidate.manifest.slot];
          }
          for (const provided of rec.candidate.manifest.provides) {
            if (serviceProviders[provided] === rec.candidate.manifest.id) {
              delete serviceProviders[provided];
            }
          }
          diagnostics.push(Object.freeze({
            code: providerId === rec.candidate.manifest.id ? "PLUGIN_DEPENDENCY_CYCLE" : "PLUGIN_MISSING_DEPENDENCY",
            severity: "warning",
            pluginId: rec.candidate.manifest.id,
            message: `Plugin "${rec.candidate.manifest.id}" skipped because required service "${reqService}" is unavailable.`,
          }));
          pruned = true;
          break;
        }
      }
    }
  }

  // PLUG-3: Topological sort (Kahn's algorithm) across requires + available optionalServices.
  // Preserve original deterministic candidate order when in-degree ties occur.
  const activeIds = Array.from(recordMap.values())
    .filter(r => r.status === "active")
    .map(r => r.candidate.manifest.id);

  const inDegree = new Map<string, number>();
  const dependents = new Map<string, Set<string>>();
  for (const id of activeIds) {
    inDegree.set(id, 0);
    dependents.set(id, new Set());
  }

  for (const id of activeIds) {
    const rec = recordMap.get(id)!;
    const depServices = [...rec.candidate.manifest.requires, ...rec.candidate.manifest.optionalServices];
    const seenProviders = new Set<string>();
    for (const serviceId of depServices) {
      const providerId = serviceProviders[serviceId];
      if (!providerId || !inDegree.has(providerId) || seenProviders.has(providerId)) continue;
      seenProviders.add(providerId);
      dependents.get(providerId)!.add(id);
      inDegree.set(id, (inDegree.get(id) ?? 0) + 1);
    }
  }

  const queue: string[] = activeIds.filter(id => inDegree.get(id) === 0);
  const orderedIds: string[] = [];

  while (queue.length > 0) {
    const current = queue.shift()!;
    orderedIds.push(current);
    for (const next of dependents.get(current) ?? []) {
      const remaining = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }

  // Any remaining active nodes with inDegree > 0 are part of or blocked by a cycle: reject all of them!
  if (orderedIds.length < activeIds.length) {
    const orderedSet = new Set(orderedIds);
    for (const id of activeIds) {
      if (orderedSet.has(id)) continue;
      const rec = recordMap.get(id)!;
      rec.status = "failed";
      rec.activeSlotOwner = false;
      rec.reason = "dependency_cycle";
      if (rec.candidate.manifest.slot && slotOwners[rec.candidate.manifest.slot] === id) {
        delete slotOwners[rec.candidate.manifest.slot];
      }
      for (const provided of rec.candidate.manifest.provides) {
        if (serviceProviders[provided] === id) delete serviceProviders[provided];
      }
      diagnostics.push(Object.freeze({
        code: "PLUGIN_DEPENDENCY_CYCLE",
        severity: "error",
        pluginId: id,
        message: `Plugin "${id}" rejected due to circular service dependency.`,
      }));
    }
  }

  const frozenRecords = Object.freeze(
    Array.from(recordMap.values()).map(r => Object.freeze({ ...r })),
  );
  const frozenById = new Map(frozenRecords.map(r => [r.candidate.manifest.id, r]));
  const loadOrder = Object.freeze(
    orderedIds.map(id => frozenById.get(id)!).filter(Boolean),
  );

  return Object.freeze({
    loadOrder,
    records: frozenRecords,
    slotOwners: Object.freeze({ ...slotOwners }),
    serviceProviders: Object.freeze({ ...serviceProviders }),
    diagnostics: Object.freeze(diagnostics),
  });
}
