/**
 * The detail panel: one section per provider (plan, health, both windows, Antigravity pools), the
 * Claude statusline consent flow, and the controls that change widget behaviour. Everything here is
 * a thin view over `widgetApi`.
 *
 * Loaded with a classic `<script src>` tag rather than as an ES module, because Chromium refuses
 * module scripts over `file://` without `--allow-file-access-from-files`. A classic script must
 * contain no `import`/`export` statement, and tsc appends `export {}` to any external module - so
 * this file has no top-level import/export and wraps its body in an IIFE. That also keeps its
 * declarations out of the global scope, where they would collide with `bar.js`.
 *
 * The panel window is hidden, not destroyed, when closed. Sections are built once and then updated,
 * so the once-a-second tick only touches time-dependent text and never calls into the main process.
 */

(() => {
  const fmt = window.cuwFormat;

  const el = <T extends HTMLElement>(id: string): T => {
    const found = document.getElementById(id);
    if (found === null) throw new Error(`panel: missing element ${id}`);
    return found as T;
  };

  function query<T extends HTMLElement>(root: ParentNode, selector: string): T {
    const found = root.querySelector(selector);
    if (found === null) throw new Error(`panel: missing element ${selector}`);
    return found as T;
  }

  interface WindowCardRefs {
    card: HTMLElement;
    pct: HTMLElement;
    fill: HTMLElement;
    reset: HTMLElement;
    countdown: HTMLElement;
  }

  interface SectionRefs {
    section: HTMLElement;
    name: HTMLElement;
    plan: HTMLElement;
    status: HTMLElement;
    hint: HTMLElement;
    facts: HTMLElement;
    account: HTMLElement;
    source: HTMLElement;
    updated: HTMLElement;
    windows: { session: WindowCardRefs; weekly: WindowCardRefs; scoped: WindowCardRefs };
    pools: HTMLElement;
  }

  const nodes = {
    providers: el("providers"),
    activeProvider: el("active-provider"),
    update: el("update"),
    updateText: el("update-text"),
    updateOpen: el<HTMLButtonElement>("update-open"),
    clickThrough: el<HTMLInputElement>("click-through"),
    autoLaunch: el<HTMLInputElement>("auto-launch"),
    showWidget: el<HTMLInputElement>("show-widget"),
    notifications: el<HTMLInputElement>("notifications"),
    checkUpdates: el<HTMLInputElement>("check-updates"),
    openSettings: el<HTMLButtonElement>("open-settings"),
    openLogs: el<HTMLButtonElement>("open-logs"),
    quit: el<HTMLButtonElement>("quit"),
    footer: el("footer"),
    toast: el("toast"),
    close: el<HTMLButtonElement>("close"),
  };

  const providerTemplate = el<HTMLTemplateElement>("provider-template");
  const claudeExtrasTemplate = el<HTMLTemplateElement>("claude-extras-template");

  let latest: WidgetState | null = null;
  let toastTimer: number | null = null;

  let statusline: {
    summary: HTMLElement;
    command: HTMLElement;
    toggle: HTMLButtonElement;
    host: HTMLElement;
  } | null = null;

  let claudeControls: {
    refresh: HTMLButtonElement;
    recheck: HTMLButtonElement;
    interval: HTMLSelectElement;
  } | null = null;

  const sections = new Map<ProviderId, SectionRefs>();

  function cardFrom(root: ParentNode, kind: "session" | "weekly" | "scoped"): WindowCardRefs {
    const card = query<HTMLElement>(root, `.window[data-window="${kind}"]`);
    return {
      card,
      pct: query(card, ".pct"),
      fill: query(card, ".bar-fill"),
      reset: query(card, ".reset"),
      countdown: query(card, ".countdown"),
    };
  }

  function buildSection(id: ProviderId): void {
    if (sections.has(id)) return;
    const fragment = providerTemplate.content.cloneNode(true) as DocumentFragment;
    const section = query<HTMLElement>(fragment, "section.provider");
    section.dataset["provider"] = id;
    const refs: SectionRefs = {
      section,
      name: query(section, ".pname"),
      plan: query(section, ".plan"),
      status: query(section, ".status-detail"),
      hint: query(section, ".hint"),
      facts: query(section, ".provider-facts"),
      account: query(section, ".account"),
      source: query(section, ".source"),
      updated: query(section, ".updated"),
      windows: {
        session: cardFrom(section, "session"),
        weekly: cardFrom(section, "weekly"),
        scoped: cardFrom(section, "scoped"),
      },
      pools: query(section, ".pools"),
    };
    nodes.providers.appendChild(section);
    sections.set(id, refs);

    if (id === "claude") {
      const extras = claudeExtrasTemplate.content.cloneNode(true) as DocumentFragment;
      section.appendChild(extras);
      statusline = {
        summary: el("statusline-summary"),
        command: el("statusline-command"),
        toggle: el<HTMLButtonElement>("statusline-toggle"),
        host: el("host"),
      };
      statusline.toggle.addEventListener("click", () => void onStatuslineToggle());

      claudeControls = {
        refresh: el<HTMLButtonElement>("refresh"),
        recheck: el<HTMLButtonElement>("recheck"),
        interval: el<HTMLSelectElement>("interval"),
      };
      claudeControls.refresh.addEventListener("click", () => void onRefresh());
      claudeControls.recheck.addEventListener("click", () => void onRecheck());
      claudeControls.interval.addEventListener("change", () => {
        void window.widgetApi.setRefreshInterval(Number(claudeControls?.interval.value));
      });
    }
  }

  function toast(message: string): void {
    nodes.toast.textContent = message;
    nodes.toast.hidden = false;
    if (toastTimer !== null) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => {
      nodes.toast.hidden = true;
    }, 6000);
  }

  function paintCard(refs: WindowCardRefs, win: UsageWindow | null, rateLimited: boolean, now: number): void {
    const percent = fmt.effectivePercent(win, now);
    refs.card.className = `card window level-${fmt.level(percent, rateLimited)}`;
    refs.fill.style.width = percent === null ? "0%" : `${percent}%`;
    refs.pct.textContent = percent === null ? "--" : `${Math.round(percent)}%`;
    refs.reset.textContent = fmt.stamp(win?.resetsAt ?? null);
    refs.countdown.textContent = fmt.countdown(win?.resetsAt ?? null, now, "long");
  }

  function percentText(win: UsageWindow | null): string {
    if (win === null || win.percentUsed === null) return "--";
    return `${Math.round(win.percentUsed)}%`;
  }

  function renderPools(refs: SectionRefs, provider: ProviderState): void {
    refs.pools.textContent = "";
    refs.pools.hidden = provider.pools.length === 0;
    for (const pool of provider.pools) {
      const block = document.createElement("div");
      block.className = "pool";
      const label = document.createElement("span");
      label.className = "pool-label";
      label.textContent = pool.label;
      const values = document.createElement("span");
      values.className = "mono pool-values";
      values.textContent = `5h ${percentText(pool.session)} / 7d ${percentText(pool.weekly)}`;
      const resets = [pool.session?.resetsAt, pool.weekly?.resetsAt].filter((at): at is number => at != null);
      values.title = resets.length === 0 ? "" : resets.map((at) => fmt.stamp(at)).join(" / ");
      block.append(label, values);
      refs.pools.appendChild(block);
    }
  }

  function paintSection(provider: ProviderState, now: number): void {
    buildSection(provider.id);
    const refs = sections.get(provider.id);
    if (refs === undefined) return;

    refs.section.dataset["health"] = provider.health;
    refs.name.textContent = provider.label;
    refs.plan.textContent = provider.planLabel;

    const disabled = provider.health === "disabled";
    const hint = disabled ? (provider.statusDetail ?? `${provider.label} is not detected.`) : "";
    refs.hint.hidden = hint === "";
    if (hint !== "") refs.hint.textContent = hint;

    const detail = disabled ? null : provider.statusDetail;
    refs.status.hidden = detail === null || detail === "";
    if (detail !== null && detail !== "") {
      refs.status.textContent = detail;
      refs.status.className = provider.health === "error" ? "faint small status-detail error" : "faint small status-detail warn";
    }

    refs.facts.hidden = disabled;
    refs.windows.session.card.parentElement?.toggleAttribute("hidden", disabled);
    refs.pools.hidden = disabled || provider.pools.length === 0;

    if (disabled) return;

    refs.account.textContent = provider.account ?? "unknown";
    const retryAt = provider.snapshot.retryAt ?? null;
    const throttleFlag = provider.snapshot.throttled
      ? retryAt === null
        ? "throttled"
        : `throttled, retrying at ${new Date(retryAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
      : null;
    const flags = [provider.snapshot.stale ? "stale" : null, throttleFlag].filter(Boolean);
    refs.source.textContent = flags.length === 0 ? provider.sourceLabel : `${provider.sourceLabel} - ${flags.join(", ")}`;
    refs.updated.textContent = fmt.age(provider.snapshot.updatedAt, now, "long");

    const snapshot = provider.snapshot;
    paintCard(refs.windows.session, snapshot.session, snapshot.rateLimited, now);
    paintCard(refs.windows.weekly, snapshot.weekly, snapshot.rateLimited, now);
    refs.windows.scoped.card.hidden = snapshot.weeklyScoped === null;
    if (snapshot.weeklyScoped !== null) paintCard(refs.windows.scoped, snapshot.weeklyScoped, snapshot.rateLimited, now);
    renderPools(refs, provider);

    if (provider.id === "claude" && statusline !== null) statusline.host.textContent = provider.tokenHost ?? "unknown";
  }

  /** Everything that changes with the clock alone. Cheap, and no IPC. */
  function paintTime(state: WidgetState, now: number): void {
    for (const provider of state.providers) {
      const refs = sections.get(provider.id);
      if (refs === undefined || provider.health === "disabled") continue;
      const snapshot = provider.snapshot;
      paintCard(refs.windows.session, snapshot.session, snapshot.rateLimited, now);
      paintCard(refs.windows.weekly, snapshot.weekly, snapshot.rateLimited, now);
      if (snapshot.weeklyScoped !== null) paintCard(refs.windows.scoped, snapshot.weeklyScoped, snapshot.rateLimited, now);
      refs.updated.textContent = fmt.age(snapshot.updatedAt, now, "long");
    }
  }

  function render(state: WidgetState): void {
    latest = state;
    const now = Date.now();

    for (const provider of state.providers) paintSection(provider, now);
    const active = state.providers.find((provider) => provider.id === state.activeProviderId);
    nodes.activeProvider.textContent = active?.label ?? "--";

    nodes.update.hidden = state.update === null;
    if (state.update !== null) {
      nodes.updateText.textContent = `Version ${state.update.version} is available (you have ${state.appVersion}).`;
    }
    nodes.clickThrough.checked = state.settings.clickThrough;
    nodes.autoLaunch.checked = state.settings.autoLaunch;
    nodes.showWidget.checked = state.settings.widgetVisible;
    nodes.notifications.checked = state.settings.notifications;
    nodes.checkUpdates.checked = state.settings.checkForUpdates;
    if (claudeControls !== null) paintInterval(state.settings.refreshIntervalMinutes);
    nodes.footer.textContent = `v${state.appVersion} - unofficial. Reads Claude, Codex and Antigravity quota locally; only rewrites your Claude Code login when its token rotates.`;
    if (!document.hidden) void renderStatusline(state);
  }

  /** Select the current interval, adding it as an option if it was set by hand in settings.json. */
  function paintInterval(minutes: number): void {
    if (claudeControls === null) return;
    const select = claudeControls.interval;
    const value = String(minutes);
    if (!Array.from(select.options).some((option) => option.value === value)) {
      const option = new Option(`${minutes} min`, value);
      const after = Array.from(select.options).find((existing) => Number(existing.value) > minutes);
      select.add(option, after ?? null);
    }
    select.value = value;
  }

  async function renderStatusline(state: WidgetState): Promise<void> {
    if (statusline === null) return;
    let status: StatuslineStatus;
    try {
      status = await window.widgetApi.getStatusline();
    } catch {
      return;
    }
    if (latest !== state) return;
    const ours = status.command !== null && status.command.includes("statusline");
    if (status.registered) {
      statusline.summary.textContent =
        status.lastSnapshotAt === null
          ? "Registered. No snapshot captured yet - start a new Claude Code session."
          : `Registered. Last snapshot ${fmt.age(status.lastSnapshotAt, Date.now(), "long")}.`;
    } else if (status.command !== null && !ours) {
      statusline.summary.textContent = "Not registered. Claude Code currently uses a different statusline.";
    } else {
      statusline.summary.textContent =
        "Not registered. Registering lets the widget use Claude Code's own quota numbers as a fallback.";
    }
    statusline.command.textContent =
      status.command === null
        ? `No statusLine key in ${status.settingsPath}`
        : `settings.json: ${status.settingsPath}\ncurrent: ${status.command}`;
    // Overwriting someone else's statusline is destructive, so the button is never a one-click
    // change: the click handler routes it through an explicit confirmation instead.
    statusline.toggle.textContent = status.registered
      ? "Unregister"
      : status.command !== null && !ours
        ? "Replace statusline"
        : "Register";
    statusline.toggle.dataset["conflict"] = !status.registered && status.command !== null && !ours ? "true" : "";
  }

  /* ---------------------------------- interaction ---------------------------------------------- */

  async function onStatuslineToggle(): Promise<void> {
    if (statusline === null) return;
    statusline.toggle.disabled = true;
    try {
      if (latest?.settings.statuslineRegistered === true) {
        const result = await window.widgetApi.unregisterStatusline();
        render(result.state);
        toast(result.message);
        return;
      }
      const status = await window.widgetApi.getStatusline();
      if (status.command !== null && !status.command.includes("statusline")) {
        const agreed = window.confirm(
          `Claude Code already uses this statusline:\n\n  ${status.command}\n\nReplacing it will break the existing one. ` +
            `The widget stores the previous value, so Unregister restores it exactly.\n\nContinue?`,
        );
        if (!agreed) return;
      }
      const result = await window.widgetApi.registerStatusline();
      render(result.state);
      toast(result.message);
    } finally {
      statusline.toggle.disabled = false;
    }
  }

  nodes.close.addEventListener("click", () => window.widgetApi.hidePanel());

  async function onRefresh(): Promise<void> {
    if (claudeControls === null) return;
    claudeControls.refresh.disabled = true;
    try {
      const state = await window.widgetApi.refresh();
      render(state);
      toast("Refresh requested for every provider.");
    } finally {
      if (claudeControls !== null) claudeControls.refresh.disabled = false;
    }
  }

  async function onRecheck(): Promise<void> {
    if (claudeControls === null) return;
    claudeControls.recheck.disabled = true;
    try {
      const result = await window.widgetApi.resetAuth();
      render(result.state);
      toast(
        result.cliAvailable && result.cliOutput !== ""
          ? `claude auth status: ${result.cliOutput.split(/\r?\n/)[0] ?? ""}`
          : "Re-checked the stored Claude login.",
      );
    } finally {
      if (claudeControls !== null) claudeControls.recheck.disabled = false;
    }
  }

  nodes.clickThrough.addEventListener("change", (event) => {
    void window.widgetApi.setClickThrough((event.target as HTMLInputElement).checked);
  });
  nodes.autoLaunch.addEventListener("change", (event) => {
    void window.widgetApi.setAutoLaunch((event.target as HTMLInputElement).checked);
  });
  nodes.showWidget.addEventListener("change", (event) => {
    void window.widgetApi.setWidgetVisible((event.target as HTMLInputElement).checked);
  });
  nodes.notifications.addEventListener("change", (event) => {
    void window.widgetApi.setNotifications((event.target as HTMLInputElement).checked);
  });
  nodes.checkUpdates.addEventListener("change", (event) => {
    void window.widgetApi.setCheckForUpdates((event.target as HTMLInputElement).checked);
  });
  nodes.updateOpen.addEventListener("click", () => window.widgetApi.openUpdatePage());
  nodes.openSettings.addEventListener("click", () => window.widgetApi.openSettingsFolder());
  nodes.openLogs.addEventListener("click", () => window.widgetApi.openLogFolder());
  nodes.quit.addEventListener("click", () => window.widgetApi.quit());
  document.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.key === "Escape") window.widgetApi.hidePanel();
  });
  // The statusline may have been changed by hand while the panel was hidden.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && latest !== null) render(latest);
  });
  void window.widgetApi.getState().then(render);
  window.widgetApi.onState(render);
  setInterval(() => {
    if (latest !== null && !document.hidden) paintTime(latest, Date.now());
  }, 1000);
})();
