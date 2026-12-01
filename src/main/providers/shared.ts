import type { ProviderId, ProviderState, UsageSnapshot, UsageSource } from "../../shared/types";

/** Fixed display order, shared by the bar tabs and the panel sections. */
export const PROVIDER_ORDER: readonly ProviderId[] = ["claude", "codex", "antigravity"] as const;

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
};

export function emptySnapshot(source: UsageSource = "unknown"): UsageSnapshot {
  return {
    session: null,
    weekly: null,
    weeklyScoped: null,
    rateLimited: false,
    source,
    fetchedAt: null,
    updatedAt: null,
    throttled: false,
    stale: true,
    lastError: null,
  };
}

export function emptyProviderState(id: ProviderId, statusDetail: string | null = null): ProviderState {
  return {
    id,
    label: PROVIDER_LABELS[id],
    health: "disabled",
    statusDetail,
    snapshot: emptySnapshot(),
    pools: [],
    planLabel: PROVIDER_LABELS[id],
    account: null,
    sourceLabel: "none",
    tokenHost: null,
  };
}

/**
 * Which tab should be active.
 *
 * A remembered provider can disappear between launches (Codex uninstalled, Antigravity storage
 * cleared). Falling back to Claude rather than to an arbitrary provider keeps the bar predictable.
 */
export function resolveActiveProvider(available: readonly ProviderId[], selected: ProviderId): ProviderId {
  if (available.includes(selected)) return selected;
  if (available.includes("claude")) return "claude";
  return available[0] ?? "claude";
}

/** Highest traffic level across providers, used for the tray icon. `alert` wins over `warn`. */
export function worstLevel(levels: readonly ("ok" | "warn" | "alert" | "unknown")[]): "ok" | "warn" | "alert" | "unknown" {
  if (levels.includes("alert")) return "alert";
  if (levels.includes("warn")) return "warn";
  if (levels.includes("ok")) return "ok";
  return "unknown";
}
