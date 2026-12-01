import type { ProviderId, ProviderState } from "../../shared/types";
import type { Store } from "../store";
import { AntigravityProvider } from "./antigravity";
import { ClaudeProvider } from "./claude";
import { CodexProvider } from "./codex";
import { PROVIDER_ORDER, resolveActiveProvider } from "./shared";
import type { ProviderAdapter } from "./types";

/**
 * Owns the provider adapters and one publish path. Every provider change funnels through here, so
 * tray, notifier and renderers always read the same aggregate. Scheduling and precedence stay in the
 * adapters; this class only composes.
 */

export interface HubEvents {
  /** Rebuild and broadcast the aggregate state. */
  onChange: () => void;
  /** Diagnostic line, already safe to log. */
  log: (message: string) => void;
}

export class ProviderHub {
  private readonly claude: ClaudeProvider;
  private readonly adapters: ProviderAdapter[];

  constructor(
    private readonly store: Store,
    userData: string,
    private readonly events: HubEvents,
  ) {
    const providerEvents = {
      onChange: () => this.publish(),
      log: (message: string) => this.events.log(message),
    };
    this.claude = new ClaudeProvider(store, userData, providerEvents);
    const codex = new CodexProvider(store, providerEvents);
    const antigravity = new AntigravityProvider(store, providerEvents);
    this.adapters = [this.claude, codex, antigravity];
  }

  start(): void {
    for (const adapter of this.adapters) adapter.start();
  }

  stop(): void {
    for (const adapter of this.adapters) adapter.stop();
  }

  async refreshNow(): Promise<void> {
    await Promise.all(this.adapters.map((adapter) => adapter.refreshNow()));
  }

  reschedule(): void {
    for (const adapter of this.adapters) adapter.reschedule();
  }

  wake(): void {
    for (const adapter of this.adapters) adapter.wake();
  }

  /** Route a statusline snapshot write into the Claude engine. */
  ingestStatusline(): void {
    this.claude.ingestStatusline();
  }

  /** Clear Claude's cached OAuth data and backoff ladder ("Re-check Claude sign-in"). */
  resetClaudeAuth(): void {
    this.claude.resetAuth();
  }

  setActiveProvider(id: ProviderId): void {
    // Only a provider that is currently present can become the selected tab.
    const available = this.getProviders().some((provider) => provider.id === id && provider.health !== "disabled");
    if (!available) return;
    this.store.update({ activeProvider: id });
    this.events.onChange();
  }

  /**
   * The selected tab, falling back to Claude when that provider is no longer detected.
   *
   * The fallback is deliberately not persisted: detection is asynchronous at startup, so writing it
   * would erase a valid selection before the provider has had a chance to be seen.
   */
  getActiveProviderId(): ProviderId {
    const available = this.getProviders()
      .filter((provider) => provider.health !== "disabled")
      .map((provider) => provider.id);
    return resolveActiveProvider(available, this.store.get().activeProvider);
  }

  getProviders(): ProviderState[] {
    return PROVIDER_ORDER.map((id) => {
      const adapter = this.adapters.find((candidate) => candidate.id === id);
      return adapter === undefined ? undefined : adapter.getState();
    }).filter((provider): provider is ProviderState => provider !== undefined);
  }

  private publish(): void {
    this.getActiveProviderId();
    this.events.onChange();
  }
}
