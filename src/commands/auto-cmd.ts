import fs from "node:fs";
import { createContext, printRow } from "../context.js";
import type { lingerHint as lingerHintFn } from "../process/autostart-linux.js";
import {
  describeAutostartState,
  inspectAutostartState,
  type AutostartState,
  setAutostartEnabled,
} from "../process/autostart.js";
import type { withMiniCpaLock as withMiniCpaLockFn } from "../process/lock.js";
import { inspectRunnableExecutable } from "../process/runtime.js";
import type { detectNpmGlobalInstall as detectNpmGlobalInstallFn } from "../update/npm-global-detection.js";

export type AutoMode = "on" | "off";

export type AutoCommandDependencies = {
  inspectState?: typeof inspectAutostartState;
  setEnabled?: typeof setAutostartEnabled;
  withLock?: typeof withMiniCpaLockFn;
  detectGlobalInstall?: typeof detectNpmGlobalInstallFn;
  lingerHint?: typeof lingerHintFn;
  preconditionNotes?: typeof startPreconditionNotes;
};

export function startPreconditionNotes(): string[] {
  const notes: string[] = [];
  let ctx: ReturnType<typeof createContext>;
  try {
    ctx = createContext();
  } catch {
    return notes;
  }
  if (!fs.existsSync(ctx.layout.configFile)) {
    notes.push("no config.yaml yet, so a login start would fail — run: cpa init");
  }
  if (!inspectRunnableExecutable(ctx.home)) {
    notes.push("no CLIProxyAPI binary yet, so a login start would fail — run: cpa update");
  }
  return notes;
}

export async function runAuto(
  options: { packageRoot: string; mode?: AutoMode },
  deps?: AutoCommandDependencies,
): Promise<void> {
  const inspect = deps?.inspectState ?? inspectAutostartState;
  const set = deps?.setEnabled ?? setAutostartEnabled;
  const preconditionNotes = deps?.preconditionNotes ?? startPreconditionNotes;

  let state: AutostartState;
  if (options.mode === undefined) {
    // Read-only: showing the state must never change the registration.
    state = await inspect();
  } else {
    const enabled = options.mode === "on";
    const withLock = deps?.withLock ?? (await import("../process/lock.js")).withMiniCpaLock;
    await withLock("auto", async () => {
      if (enabled) {
        const detectGlobalInstall =
          deps?.detectGlobalInstall ??
          (await import("../update/npm-global-detection.js")).detectNpmGlobalInstall;
        const installation = await detectGlobalInstall(
          options.packageRoot,
          {},
          { requireWritable: false },
        );
        if (!installation.supported) {
          throw new Error(
            [
              "Autostart requires a stable direct npm-global MiniCPA installation.",
              installation.message,
              "Install globally with:",
              "npm install -g @astralyn/minicpa@latest",
            ].join("\n"),
          );
        }
      }
      await set(enabled);
    });
    state = options.mode;
  }
  printRow("Autostart", describeAutostartState(state));
  if (state !== "on") return;
  for (const note of preconditionNotes()) console.error(`Note: ${note}`);
  const hint = deps?.lingerHint
    ? await deps.lingerHint()
    : process.platform === "linux"
      ? await (await import("../process/autostart-linux.js")).lingerHint()
      : undefined;
  if (hint) console.error(`Note: ${hint}`);
}
