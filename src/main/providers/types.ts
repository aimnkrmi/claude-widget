import type { ProviderId, ProviderState } from "../../shared/types";

/** One quota source. The hub owns scheduling policy; an adapter owns acquisition and state. */
export interface ProviderAdapter {
  readonly id: ProviderId;
  /** True when the local files/executable needed to read this provider are present. */
  detect(): boolean;
  start(): void;
  stop(): void;
  refreshNow(): Promise<void>;
  /** Re-arm the timer so a changed refresh interval applies immediately. */
  reschedule(): void;
  /** The machine woke from sleep. */
  wake(): void;
  getState(): ProviderState;
}

export interface ProviderEvents {
  /** Something published changed; the hub rebuilds and broadcasts. */
  onChange: () => void;
  /** Diagnostic message; already redacted by the logger. Never include payloads or tokens. */
  log: (message: string) => void;
}
