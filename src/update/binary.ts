import path from "node:path";
import { HttpStatusError } from "../http.js";
import { miniCpaTempOperationDir } from "../paths.js";
import { withMiniCpaLock, withMiniCpaUpdateLock } from "../process/lock.js";
import {
  inspectRuntimeInstallation,
  readCurrentRuntimeVersion,
  RuntimeBinaryTransaction,
} from "../process/runtime.js";
import {
  cleanupPreviousUpdateOperations,
  cleanupTempFiles,
  removeTempOperation,
} from "../temp-files.js";
import { sha256File } from "../util.js";
import { extractArchive } from "./archive.js";
import {
  defaultBinaryUpdateDeps,
  installBinaryPhase,
  type BinaryUpdateDeps,
} from "./binary-install.js";
import { fetchChecksums } from "./checksum.js";
import {
  CPA_REPO,
  cpaAssetNameCandidates,
  fetchCpaReleaseByTag,
  resolveCpaRelease,
  type CpaReleaseAsset,
} from "./cpa-release.js";
import { downloadToFile } from "./download.js";
import { fetchLatestRelease, normalizeTagVersion } from "./github-client.js";
import { silentUpdateReporter, type UpdateReporter } from "./reporter.js";

const MAX_BINARY_ARCHIVE_BYTES = 512 * 1024 * 1024;

function assertExpectedChecksum(
  checksums: Map<string, string>,
  archivePath: string,
  archiveName: string,
): string {
  if (checksums.size === 0)
    throw new Error("No checksums available (use --insecure to skip integrity check)");
  const keys = [archiveName, path.basename(archivePath)];
  const expected = keys.map((key) => checksums.get(key)).find(Boolean);
  if (!expected) {
    throw new Error(
      `No checksum entry for archive ${archiveName} (tried: ${keys.join(", ")}). Use --insecure to skip.`,
    );
  }
  return expected;
}

function assertDigestMatches(
  checksums: Map<string, string>,
  archivePath: string,
  archiveName: string,
  digest: string,
): void {
  const expected = assertExpectedChecksum(checksums, archivePath, archiveName);
  if (digest !== expected) throw new Error(`Checksum mismatch for ${archiveName}`);
}

export async function verifyArchiveChecksum(
  checksums: Map<string, string>,
  archivePath: string,
  archiveName: string,
): Promise<void> {
  const expected = assertExpectedChecksum(checksums, archivePath, archiveName);
  if ((await sha256File(archivePath)) !== expected)
    throw new Error(`Checksum mismatch for ${archiveName}`);
}

export type BinaryUpdateResult = {
  version: string;
  skipped: boolean;
  previousVersion?: string;
  restarted: boolean;
};

function recordedVersion(home: string): string | undefined {
  const installed = inspectRuntimeInstallation(home);
  return installed.executable?.kind === "active" ? installed.state.runtimeVersion : undefined;
}

export type BinaryPrepareDeps = {
  fetchLatestRelease: typeof fetchLatestRelease;
  fetchCpaReleaseByTag: typeof fetchCpaReleaseByTag;
  downloadToFile: typeof downloadToFile;
  fetchChecksums: typeof fetchChecksums;
  extractArchive: typeof extractArchive;
  readCurrentRuntimeVersion: typeof readCurrentRuntimeVersion;
};

async function downloadFirstAvailableAsset(
  candidates: CpaReleaseAsset[],
  downloadDir: string,
  reporter: UpdateReporter,
  download: typeof downloadToFile,
  computeSha256: boolean,
): Promise<{ picked: CpaReleaseAsset; archivePath: string; sha256?: string }> {
  let lastError: HttpStatusError | undefined;
  for (const picked of candidates) {
    const archivePath = path.join(downloadDir, picked.assetName);
    let sha256: string | undefined;
    try {
      await download(picked.url, archivePath, {
        label: picked.assetName,
        maxBytes: MAX_BINARY_ARCHIVE_BYTES,
        onProgress: (event) => reporter.progress?.(event),
        ...(computeSha256
          ? {
              onSha256: (digest) => {
                sha256 = digest;
              },
            }
          : {}),
      });
      return { picked, archivePath, sha256 };
    } catch (error) {
      if (!(error instanceof HttpStatusError) || error.status !== 404) throw error;
      lastError = error;
    }
  }
  throw lastError ?? new Error("No CLIProxyAPI release asset could be downloaded");
}

export async function updateBinary(
  home: string,
  options?: {
    version?: string;
    force?: boolean;
    insecure?: boolean;
    reporter?: UpdateReporter;
    deps?: BinaryUpdateDeps & Partial<BinaryPrepareDeps>;
  },
): Promise<BinaryUpdateResult> {
  const reporter = options?.reporter ?? silentUpdateReporter;
  const deps = {
    ...defaultBinaryUpdateDeps,
    fetchLatestRelease,
    fetchCpaReleaseByTag,
    downloadToFile,
    fetchChecksums,
    extractArchive,
    readCurrentRuntimeVersion,
    ...options?.deps,
  };
  return withMiniCpaUpdateLock("update", async () => {
    await cleanupPreviousUpdateOperations();
    const initialVersion = recordedVersion(home);
    const cleanupPromise = cleanupTempFiles({ maxEntries: 32 });
    let discovered: Awaited<ReturnType<typeof deps.fetchLatestRelease>>;
    try {
      discovered = options?.version
        ? await deps.fetchCpaReleaseByTag(options.version)
        : await deps.fetchLatestRelease(CPA_REPO);
    } finally {
      const cleanup = await cleanupPromise.catch(() => undefined);
      if (cleanup) {
        for (const failure of cleanup.failures) {
          reporter.warn(`Warning: could not remove ${failure}`);
        }
      }
    }
    const targetVersion = normalizeTagVersion(discovered.tag);
    const maySkip = !options?.version && !options?.force;

    if (maySkip && initialVersion === targetVersion) {
      const skipped = await withMiniCpaLock("update", async () => {
        const current = await deps.readCurrentRuntimeVersion(home);
        if (current !== targetVersion) return undefined;
        return {
          version: targetVersion,
          previousVersion: current,
          skipped: true,
          restarted: false,
        };
      });
      if (skipped) return skipped;
    }

    const { version, candidates, checksumUrl } = resolveCpaRelease(discovered);
    if (candidates.length === 0) {
      throw new Error(
        `No release asset for ${process.platform}/${process.arch}. Tried: ${cpaAssetNameCandidates(version, process.platform, process.arch).join(", ")}`,
      );
    }
    const operation = miniCpaTempOperationDir();
    const transaction = new RuntimeBinaryTransaction(home);
    try {
      const checksumsPromise = options?.insecure
        ? undefined
        : deps.fetchChecksums(checksumUrl).then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error }),
          );
      const { picked, archivePath, sha256 } = await downloadFirstAvailableAsset(
        candidates,
        operation,
        reporter,
        deps.downloadToFile,
        !options?.insecure,
      );
      if (checksumsPromise) {
        const fetched = await checksumsPromise;
        if (!fetched.ok) throw fetched.error;
        if (sha256) assertDigestMatches(fetched.value, archivePath, picked.assetName, sha256);
        else await verifyArchiveChecksum(fetched.value, archivePath, picked.assetName);
      } else {
        reporter.warn("Warning: --insecure skips archive integrity verification");
      }
      const extractedExe = await deps.extractArchive(archivePath, path.join(operation, "extract"));
      transaction.prepare(extractedExe);

      return await withMiniCpaLock("update", async () => {
        const [running, currentVersion] = await Promise.all([
          deps.resolveRunning(home),
          deps.readCurrentRuntimeVersion(home),
        ]);
        if (maySkip && currentVersion === version) {
          return { version, previousVersion: currentVersion, skipped: true, restarted: false };
        }
        const { restarted } = await installBinaryPhase(
          home,
          {
            version,
            wasRunning: Boolean(running),
            running,
            currentVersion,
            transaction,
          },
          deps,
          reporter,
        );
        return { version, previousVersion: currentVersion, skipped: false, restarted };
      });
    } finally {
      transaction.discard();
      await removeTempOperation(operation, (message) => reporter.warn(message));
    }
  });
}
