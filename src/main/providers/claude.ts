import type { AuthState, PlanInfo, ProviderState } from "../../shared/types";
import { Poller } from "../poller";
import type { Store } from "../store";
import { PROVIDER_LABELS } from "./shared";
import type { ProviderAdapter, ProviderEvents } from "./types";

/**
 * Claude stays on the existing engine: `Poller` already owns scheduling, backoff, statusline
 * precedence and the only Claude `compose()`. This adapter only maps its events into a
 * `ProviderState` so the hub can treat every provider the same way.
 */

const EMPTY_PLAN: PlanInfo = {
  tier: null,
  subscription: null,
  hasClaudeMax: null,
  email: null,
  organizationName: null,
};

/**
 * Resolve the plan badge label.
 *
 * `subscription` is the human-meaningful value (`pro`, `max`) and comes from the credentials file
 * when the profile endpoint omits it, because `/api/oauth/profile` frequently reports only
 * `rate_limit_tier`. `default_claude_ai` is an internal tier id, not something to show a user, so
 * it is only used as a last resort and prettified.
 */
export function claudePlanLabel(auth: AuthState, plan: PlanInfo): string {
  if (auth.status === "signed-out") return "signed out";
  if (auth.status === "insufficient-scope") return "no scope";

  const subscription = plan.subscription?.trim();
  if (subscription !== undefined && subscription !== "" && !subscription.startsWith("default_claude_ai")) {
    return subscription.replace(/^claude_?/i, "");
  }

  const tier = plan.tier?.trim();
  if (tier !== undefined && tier !== "") {
    if (tier.startsWith("default_claude_ai")) return plan.hasClaudeMax === true ? "Max" : "Claude";
    return tier.replace(/^claude_?/i, "").replace(/_/g, " ");
  }

  return PROVIDER_LABELS.claude;
}

export class ClaudeProvider implements ProviderAdapter {
  readonly id = "claude" as const;
  private readonly poller: Poller;

  constructor(
    private readonly store: Store,
    userData: string,
    events: ProviderEvents,
  ) {
    this.poller = new Poller(store, userData, {
      onState: () => events.onChange(),
      onAuth: () => events.onChange(),
      onPlan: () => events.onChange(),
    });
  }

  detect(): boolean {
    return true;
  }

  start(): void {
    this.poller.start();
  }

  stop(): void {
    this.poller.stop();
  }

  refreshNow(): Promise<void> {
    return this.poller.refreshNow().then(() => undefined);
  }

  reschedule(): void {
    this.poller.reschedule();
  }

  wake(): void {
    this.poller.wake();
  }

  /** Claude-only actions, used by the panel's "Re-check Claude sign-in" button. */
  resetAuth(): void {
    this.poller.reset();
    this.poller.ingestStatusline();
  }

  ingestStatusline(): void {
    this.poller.ingestStatusline();
  }

  getState(): ProviderState {
    const snapshot = this.poller.getSnapshot();
    const auth = this.poller.getAuth();
    const plan = this.store.get().lastProfile ?? EMPTY_PLAN;
    return {
      id: this.id,
      label: PROVIDER_LABELS.claude,
      health: auth.status === "ok" ? "ok" : auth.status === "error" ? "error" : "signed-out",
      statusDetail: auth.detail ?? snapshot.lastError,
      snapshot,
      pools: [],
      planLabel: claudePlanLabel(auth, plan),
      account: plan.email ?? plan.organizationName,
      sourceLabel:
        snapshot.source === "oauth"
          ? "Claude usage API"
          : snapshot.source === "oauth-cached"
            ? "Claude usage API (cached)"
            : snapshot.source === "statusline"
              ? "Claude Code statusline"
              : "none",
      tokenHost: auth.tokenHost,
    };
  }
}
