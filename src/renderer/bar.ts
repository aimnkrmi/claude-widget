/**
 * The ambient bar: two windows' worth of quota for the selected provider, provider tabs, and a
 * freshness hint.
 *
 * Loaded with a classic `<script src>` tag rather than as an ES module, because Chromium refuses
 * module scripts over `file://` without `--allow-file-access-from-files`. A classic script must
 * contain no `import`/`export` statement, and tsc appends `export {}` to any external module - so
 * this file has no top-level import/export and wraps its body in an IIFE. That also keeps its
 * declarations out of the global scope, where they would collide with `panel.js`.
 *
 * The countdown ticks locally once a second from the last known `resetsAt`; nothing is polled from
 * the renderer. All data arrives via `widgetApi.onState`.
 */

(() => {
  const fmt = window.cuwFormat;

  interface RowRefs {
    row: HTMLElement;
    fill: HTMLElement;
    pct: HTMLElement;
    reset: HTMLElement;
  }

  /** Look up by id only. A miss here is a bug in the markup, so fail loudly rather than render blanks. */
  function required(id: string): HTMLElement {
    const found = document.getElementById(id);
    if (found === null) throw new Error(`bar: missing element #${id}`);
    return found;
  }

  const rows: Record<"session" | "weekly", RowRefs> = {
    session: {
      row: required("row-session"),
      fill: required("fill-session"),
      pct: required("pct-session"),
      reset: required("reset-session"),
    },
    weekly: {
      row: required("row-weekly"),
      fill: required("fill-weekly"),
      pct: required("pct-weekly"),
      reset: required("reset-weekly"),
    },
  };

  const bar = required("bar");
  const critterCanvas = document.getElementById("critter") as HTMLCanvasElement | null;
  const providerTabs = required("provider-tabs");
  const ageLabel = required("age");
  const throttleBadge = required("throttle");
  const sourceBadge = required("source");

  const critter = critterCanvas === null ? null : window.cuwCreateCritter(critterCanvas);
  critter?.start();

  let latest: WidgetState | null = null;

  /** The active provider, or the first detected one if the selection is missing. */
  function activeProvider(state: WidgetState): ProviderState | null {
    const enabled = state.providers.filter((provider) => provider.health !== "disabled");
    return enabled.find((provider) => provider.id === state.activeProviderId) ?? enabled[0] ?? null;
  }

  /**
   * Pick the critter's mood from the same percentages the bars show.
   *
   * The worse of the two windows wins, and a rate-limited account always looks exhausted - a
   * cheerful animation next to a 95% bar would just make the number harder to notice. `critical`
   * is the "almost out" band: high enough that the next request may well be refused, low enough
   * that the account is not actually throttled yet.
   */
  function moodFor(provider: ProviderState, now: number): CritterMood {
    if (provider.snapshot.source === "unknown" || provider.health === "not-running") return "sleep";
    if (provider.snapshot.rateLimited) return "spent";

    const percents = [
      fmt.effectivePercent(provider.snapshot.session, now),
      fmt.effectivePercent(provider.snapshot.weekly, now),
    ].filter((p): p is number => p !== null);
    if (percents.length === 0) return "sleep";

    const worst = Math.max(...percents);
    if (worst >= fmt.CRITICAL) return "critical";
    if (worst > fmt.RED) return "alert";
    if (worst >= fmt.AMBER) return "warn";
    return "ok";
  }

  /** Bars, percentages, countdowns and mood. Re-run every tick so a reset shows up on time. */
  function paintWindows(provider: ProviderState, now: number): void {
    const snapshot = provider.snapshot;
    const blank = provider.health === "not-running";
    for (const kind of ["session", "weekly"] as const) {
      const refs = rows[kind];
      const win = blank ? null : snapshot[kind];
      const percent = fmt.effectivePercent(win, now);
      refs.row.className = `row level-${fmt.level(percent, snapshot.rateLimited)}`;

      if (percent === null) {
        refs.fill.style.width = "0%";
        refs.fill.classList.add("indeterminate");
        refs.pct.textContent = "--";
      } else {
        refs.fill.classList.remove("indeterminate");
        refs.fill.style.width = `${percent}%`;
        refs.pct.textContent = `${Math.round(percent)}%`;
      }
      refs.reset.textContent = fmt.countdown(win?.resetsAt ?? null, now);
    }
  }

  /** A tab's colour: the provider's worst window, muted when it cannot report, amber on errors. */
  function tabLevel(provider: ProviderState, now: number): TrafficLevel {
    if (provider.health === "not-running") return "unknown";
    const percents = [
      fmt.effectivePercent(provider.snapshot.session, now),
      fmt.effectivePercent(provider.snapshot.weekly, now),
    ].filter((p): p is number => p !== null);
    if (percents.length === 0) return "unknown";
    const level = fmt.level(Math.max(...percents), provider.snapshot.rateLimited);
    if (provider.health === "signed-out" || provider.health === "error") return level === "ok" ? "warn" : level;
    return level;
  }

  function renderTabs(state: WidgetState, now: number): void {
    const scrollLeft = providerTabs.scrollLeft;
    providerTabs.textContent = "";
    for (const provider of state.providers) {
      if (provider.health === "disabled") continue;
      const tab = document.createElement("button");
      tab.className = `ptab level-${tabLevel(provider, now)}${provider.id === state.activeProviderId ? " active" : ""}`;
      // The bar is narrow: Antigravity is abbreviated on the chip; the tooltip and panel keep the full name.
      tab.textContent = provider.id === "antigravity" ? "AGY" : provider.label;
      tab.dataset["provider"] = provider.id;
      tab.title =
        provider.statusDetail ?? `${provider.label} ${provider.planLabel}`;
      tab.addEventListener("mousedown", (event: MouseEvent) => event.stopPropagation());
      tab.addEventListener("dblclick", (event: MouseEvent) => event.stopPropagation());
      tab.addEventListener("click", (event: MouseEvent) => {
        event.stopPropagation();
        void window.widgetApi.setActiveProvider(provider.id);
      });
      providerTabs.appendChild(tab);
    }
    // Tabs are rebuilt on every render: keep the strip's scroll position, and keep the active chip visible.
    providerTabs.scrollLeft = scrollLeft;
    providerTabs.querySelector<HTMLElement>(".ptab.active")?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }

  function render(state: WidgetState): void {
    latest = state;
    const now = Date.now();
    const provider = activeProvider(state);
    if (provider === null) return;

    paintWindows(provider, now);
    renderTabs(state, now);
    ageLabel.textContent = provider.snapshot.source === "unknown" ? "no data" : fmt.age(provider.snapshot.updatedAt, now);
    ageLabel.title = provider.snapshot.lastError ?? "";

    throttleBadge.hidden = !provider.snapshot.throttled;
    const retryAt = provider.snapshot.retryAt ?? null;
    throttleBadge.title =
      retryAt === null
        ? "The usage endpoint is rate limiting this login"
        : `Rate limited by the usage endpoint; next try at ${new Date(retryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    // The bar is narrow: THROTTLED outranks the source pill, so the chip strip keeps its room.
    const showSource =
      !provider.snapshot.throttled &&
      provider.snapshot.source !== "unknown" &&
      (provider.snapshot.stale || provider.snapshot.source !== "oauth");
    sourceBadge.hidden = !showSource;
    if (showSource) {
      sourceBadge.textContent = provider.snapshot.stale ? "stale" : shortSource(provider.sourceLabel);
      sourceBadge.title = provider.sourceLabel;
    }
    sourceBadge.className = provider.snapshot.stale ? "pill warn" : "pill";
    // The bar is narrow: when a status pill is present the age yields its space.
    ageLabel.hidden = provider.snapshot.throttled || showSource;
    critter?.setMood(moodFor(provider, now));
  }

  /** Long local-source labels, shortened for the narrow footer badge. */
  function shortSource(label: string): string {
    const lower = label.toLowerCase();
    if (lower.includes("app-server")) return "app-server";
    if (lower.includes("session log")) return "session";
    if (lower.includes("usage api")) return lower.includes("cached") ? "cached" : "API";
    if (lower.includes("statusline")) return "statusline";
    if (lower.includes("local server")) return "local";
    return label;
  }

  /** Local tick: no IPC, just time-dependent text and the rolled-over state. */
  function tick(): void {
    if (latest === null || document.hidden) return;
    const provider = activeProvider(latest);
    if (provider === null) return;
    const now = Date.now();
    paintWindows(provider, now);
    for (const tab of Array.from(providerTabs.querySelectorAll<HTMLElement>(".ptab"))) {
      const id = tab.dataset["provider"];
      const match = latest.providers.find((candidate) => candidate.id === id);
      if (match !== undefined) tab.className = `ptab level-${tabLevel(match, now)}${match.id === latest.activeProviderId ? " active" : ""}`;
    }
    ageLabel.textContent = provider.snapshot.source === "unknown" ? "no data" : fmt.age(provider.snapshot.updatedAt, now);
  }

  /* ---------------------------------- interaction -------------------------------------------- */

  /** Pointer travel, in screen pixels, past which a press becomes a drag rather than a click. */
  const DRAG_THRESHOLD = 4;

  let pressOrigin: { x: number; y: number } | null = null;
  let didDrag = false;

  /**
   * Release the press state.
   *
   * Bound to more than just `mouseup` on purpose: if the button is released outside the window, or
   * the widget loses focus mid-drag, the `mouseup` never arrives. Without this the widget would
   * stay in a dragging state and follow the pointer around the screen indefinitely.
   */
  function endPress(): void {
    if (pressOrigin === null) return;
    pressOrigin = null;
    bar.classList.remove("dragging");
    void window.widgetApi.dragEnd();
  }

  bar.addEventListener("mousedown", (event: MouseEvent) => {
    if (event.button !== 0) return;
    // The tab strip is a control surface, not a handle: pressing a tab must never start a drag.
    if (event.target instanceof Element && event.target.closest(".provider-tabs") !== null) return;
    pressOrigin = { x: event.screenX, y: event.screenY };
    didDrag = false;
    bar.classList.add("dragging");
    void window.widgetApi.dragStart();
  });

  document.addEventListener("mousemove", (event: MouseEvent) => {
    if (pressOrigin === null) return;
    const travelled = Math.hypot(event.screenX - pressOrigin.x, event.screenY - pressOrigin.y);
    if (!didDrag && travelled < DRAG_THRESHOLD) return;
    didDrag = true;
    void window.widgetApi.dragMove(event.screenX, event.screenY);
  });

  document.addEventListener("mouseup", endPress);
  document.addEventListener("mouseleave", endPress);
  window.addEventListener("blur", endPress);

  bar.addEventListener("click", () => {
    // A click that followed real pointer movement is the tail of a drag, not a request to open the
    // panel. Suppressing on any press/mouseup pair instead would make the panel unopenable.
    if (didDrag) {
      didDrag = false;
      return;
    }
    void window.widgetApi.togglePanel();
  });

  bar.addEventListener("dblclick", () => {
    didDrag = false;
    void window.widgetApi.togglePanel();
  });

  document.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Escape") void window.widgetApi.hidePanel();
  });

  void window.widgetApi.getState().then(render);
  window.widgetApi.onState(render);
  setInterval(tick, 1000);
})();
