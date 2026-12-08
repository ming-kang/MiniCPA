import type {
  withMiniCpaLock as withMiniCpaLockFn,
  withMiniCpaUpdateLock as withMiniCpaUpdateLockFn,
} from "../process/lock.js";
import {
  compareMinicpaVersions,
  fetchLatestMinicpaVersion,
  type MinicpaVersionStatus,
} from "../update/minicpa-release.js";
import type { detectNpmGlobalInstall as detectNpmGlobalInstallFn } from "../update/npm-global-detection.js";
import type { executeMinicpaUpgrade as executeMinicpaUpgradeFn } from "../update/self-upgrade.js";

export type UpgradeDeps = {
  fetchLatestMinicpaVersion: typeof fetchLatestMinicpaVersion;
  compareMinicpaVersions: typeof compareMinicpaVersions;
  detectNpmGlobalInstall: typeof detectNpmGlobalInstallFn;
  executeMinicpaUpgrade: typeof executeMinicpaUpgradeFn;
  withMiniCpaLock: typeof withMiniCpaLockFn;
  withMiniCpaUpdateLock: typeof withMiniCpaUpdateLockFn;
};

function printVersionStatus(
  currentVersion: string,
  latestVersion: string,
  status: MinicpaVersionStatus,
): void {
  if (status === "current") {
    console.log(`MiniCPA is already up to date (${currentVersion})`);
  } else if (status === "outdated") {
    console.log(`MiniCPA upgrade available: ${currentVersion} → ${latestVersion}`);
  } else {
    console.log(
      `MiniCPA is newer than the latest published version (${currentVersion} > ${latestVersion}). No changes made.`,
    );
  }
}

export async function runUpgrade(
  opts: {
    currentVersion: string;
    packageRoot: string;
    force?: boolean;
  },
  deps?: Partial<UpgradeDeps>,
): Promise<void> {
  const fetchLatest = deps?.fetchLatestMinicpaVersion ?? fetchLatestMinicpaVersion;
  const compareVersions = deps?.compareMinicpaVersions ?? compareMinicpaVersions;
  const latestVersion = await fetchLatest();
  const status = compareVersions(opts.currentVersion, latestVersion);

  if (status === "ahead") {
    printVersionStatus(opts.currentVersion, latestVersion, status);
    return;
  }
  if (status === "current" && !opts.force) {
    printVersionStatus(opts.currentVersion, latestVersion, status);
    return;
  }
  if (status === "outdated") {
    printVersionStatus(opts.currentVersion, latestVersion, status);
  }

  const [lockMod, detectMod, upgradeMod] = await Promise.all([
    deps?.withMiniCpaUpdateLock && deps?.withMiniCpaLock ? undefined : import("../process/lock.js"),
    deps?.detectNpmGlobalInstall ? undefined : import("../update/npm-global-detection.js"),
    deps?.executeMinicpaUpgrade ? undefined : import("../update/self-upgrade.js"),
  ]);
  const withUpdateLock = deps?.withMiniCpaUpdateLock ?? lockMod!.withMiniCpaUpdateLock;
  const withLifecycleLock = deps?.withMiniCpaLock ?? lockMod!.withMiniCpaLock;
  const detectGlobalInstall = deps?.detectNpmGlobalInstall ?? detectMod!.detectNpmGlobalInstall;
  const executeUpgrade = deps?.executeMinicpaUpgrade ?? upgradeMod!.executeMinicpaUpgrade;

  // Acquire update lock before lifecycle lock to prevent concurrent binary preparations.
  await withUpdateLock("upgrade", () =>
    withLifecycleLock("upgrade", async () => {
      const detection = await detectGlobalInstall(opts.packageRoot);
      if (!detection.supported) {
        throw new Error(
          [
            "MiniCPA cannot upgrade this installation automatically.",
            detection.message,
            "Upgrade manually with:",
            "npm install -g @astralyn/minicpa@latest",
          ].join("\n"),
        );
      }

      console.log(
        opts.force
          ? `Reinstalling MiniCPA ${latestVersion} with npm…`
          : "Upgrading MiniCPA with npm…",
      );
      await executeUpgrade(detection, latestVersion);
    }),
  );

  console.log(
    opts.force
      ? `MiniCPA reinstalled: ${latestVersion}`
      : `MiniCPA upgraded: ${opts.currentVersion} → ${latestVersion}`,
  );
}
