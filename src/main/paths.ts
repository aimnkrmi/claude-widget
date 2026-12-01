import { app } from "electron";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

/**
 * Every filesystem location the app touches, resolved in one place.
 *
 * Claude Code honours three different config roots. `CLAUDE_SECURESTORAGE_CONFIG_DIR` is the
 * newest, `CLAUDE_CONFIG_DIR` the documented one, and `~/.claude` the default that is used when
 * neither is set. Credentials are probed across all three; settings.json is written to whichever
 * root Claude Code would actually read.
 */
export function claudeConfigDir(): string {
  for (const key of ["CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CONFIG_DIR"] as const) {
    const value = process.env[key];
    if (typeof value === "string" && value.trim() !== "") return value.trim();
  }
  return join(homedir(), ".claude");
}

export function claudeSettingsPath(): string {
  return join(claudeConfigDir(), "settings.json");
}

/** Credential candidates in probe order; the first readable file wins. */
export function credentialCandidates(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of ["CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CONFIG_DIR"] as const) {
    const dir = process.env[key];
    if (typeof dir !== "string" || dir.trim() === "") continue;
    const path = join(dir.trim(), ".credentials.json");
    if (!seen.has(path)) {
      seen.add(path);
      out.push(path);
    }
  }
  const fallback = join(homedir(), ".claude", ".credentials.json");
  if (!seen.has(fallback)) out.push(fallback);
  return out;
}

export function userDataDir(): string {
  return app.getPath("userData");
}

/* -------------------------------------- Codex ------------------------------------------------ */

/** Codex honours `CODEX_HOME` the same way Claude Code honours `CLAUDE_CONFIG_DIR`. */
export function codexHomeDir(): string {
  const value = process.env["CODEX_HOME"];
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  return join(homedir(), ".codex");
}

export function codexAuthPath(): string {
  return join(codexHomeDir(), "auth.json");
}

export function codexSessionsDir(): string {
  return join(codexHomeDir(), "sessions");
}

/**
 * Codex executables to try, best first. `codex` is often absent from PATH; the desktop build
 * installs a CLI copy under `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe`, so both places are
 * probed. Only existing files are returned.
 */
export function codexExecutableCandidates(): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (path: string | undefined): void => {
    if (path === undefined || path.trim() === "") return;
    const resolved = path.trim();
    const key = resolved.toLowerCase();
    if (seen.has(key) || !existsSync(resolved)) return;
    seen.add(key);
    out.push(resolved);
  };

  add(process.env["CODEX_CLI_PATH"]);

  const pathValue = process.env["PATH"] ?? process.env["Path"] ?? "";
  for (const dir of pathValue.split(delimiter)) {
    if (dir.trim() === "") continue;
    add(join(dir.trim(), "codex.exe"));
    add(join(dir.trim(), "codex.cmd"));
  }

  const localAppData = process.env["LOCALAPPDATA"];
  if (typeof localAppData === "string" && localAppData.trim() !== "") {
    const binRoot = join(localAppData.trim(), "OpenAI", "Codex", "bin");
    const newest = newestChildDirectory(binRoot);
    if (newest !== null) add(join(newest, "codex.exe"));
  }

  return out;
}

/** Newest immediate subdirectory of `root` by mtime, or `null`. Never throws. */
function newestChildDirectory(root: string): string | null {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return null;
  }
  let best: { path: string; mtimeMs: number } | null = null;
  for (const name of names) {
    const path = join(root, name);
    try {
      if (!statSync(path).isDirectory()) continue;
      const mtimeMs = statSync(path).mtimeMs;
      if (best === null || mtimeMs > best.mtimeMs) best = { path, mtimeMs };
    } catch {
      // Skip unreadable entries.
    }
  }
  return best?.path ?? null;
}

/* ----------------------------------- Antigravity --------------------------------------------- */

/** Discovery directories the Antigravity language server writes `hub_*.json` files into. */
export function antigravityDiscoveryDirs(): string[] {
  const home = homedir();
  const dirs = [join(home, ".gemini", "antigravity-ide", "daemon"), join(home, ".gemini", "antigravity", "daemon")];
  const userProfile = process.env["USERPROFILE"];
  if (typeof userProfile === "string" && userProfile.trim() !== "") {
    dirs.push(join(userProfile.trim(), ".antigravity", "daemon"));
  }
  return dirs;
}

/** Install roots that prove Antigravity is present even while no server is running. */
export function antigravityInstallRoots(): string[] {
  const roots = [join(homedir(), ".gemini", "antigravity-ide"), join(homedir(), ".gemini", "antigravity")];
  const appData = process.env["APPDATA"];
  if (typeof appData === "string" && appData.trim() !== "") roots.push(join(appData.trim(), "Antigravity"));
  return roots;
}

export function snapshotPath(userData: string): string {
  return join(userData, "usage-snapshot.json");
}

export function configPath(userData: string): string {
  return join(userData, "config.json");
}

/**
 * Arguments needed to relaunch this app from `process.execPath`.
 *
 * A packaged build's exe *is* the app. Unpackaged (`electron .`) the exe is the generic Electron
 * binary, which would open Electron's default window unless it is also given the app directory.
 */
export function selfLaunchArgs(): string[] {
  return app.isPackaged ? [] : [app.getAppPath()];
}

/** Register or remove the Windows login item, pointing at this app in both run modes. */
export function applyLoginItem(enabled: boolean): void {
  app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: selfLaunchArgs() });
}

/** Path to a file shipped inside `dist/`, e.g. `dist/renderer/bar.html`. */
export function assetPath(...parts: string[]): string {
  return join(__dirname, ...parts);
}
