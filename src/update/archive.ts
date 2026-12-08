import fs from "node:fs";
import path from "node:path";
import { createGunzip } from "node:zlib";
import { executableName } from "../paths.js";

const MAX_EXTRACTED_BYTES = 512 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 10_000;
const MAX_PATH_DEPTH = 32;

function isNestedCompressedHeader(head: Uint8Array): boolean {
  return (
    (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) ||
    (head.length >= 4 &&
      head[0] === 0x28 &&
      head[1] === 0xb5 &&
      head[2] === 0x2f &&
      head[3] === 0xfd)
  );
}

async function* readGunzippedBounded(
  archivePath: string,
  maxUnpackedBytes: number,
): AsyncGenerator<Buffer, void, void> {
  const source = fs.createReadStream(archivePath, { highWaterMark: 256 * 1024 });
  const gunzip = createGunzip({ chunkSize: 128 * 1024 });
  const onSourceError = (err: Error) => {
    gunzip.destroy(err);
  };
  source.on("error", onSourceError);
  source.pipe(gunzip);
  let unpackedBytes = 0;
  const header = Buffer.allocUnsafe(4);
  let headerBytes = 0;
  let checkedHeader = false;
  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      if (!checkedHeader) {
        const take = Math.min(4 - headerBytes, chunk.length);
        chunk.copy(header, headerBytes, 0, take);
        headerBytes += take;
        if (headerBytes >= 4) {
          checkedHeader = true;
          if (isNestedCompressedHeader(header)) {
            throw new Error("Unsupported nested compressed archive");
          }
        }
      }
      unpackedBytes += chunk.length;
      if (unpackedBytes > maxUnpackedBytes) {
        throw new Error("Archive exceeds decompressed size limit");
      }
      yield chunk;
    }
    if (
      !checkedHeader &&
      headerBytes >= 2 &&
      isNestedCompressedHeader(header.subarray(0, headerBytes))
    ) {
      throw new Error("Unsupported nested compressed archive");
    }
  } finally {
    source.off("error", onSourceError);
    source.unpipe(gunzip);
    const closed = source.closed
      ? undefined
      : new Promise<void>((resolve) => {
          source.once("close", resolve);
        });
    source.destroy();
    gunzip.destroy();
    if (closed) await closed;
  }
}

function isPathInsideDirectory(candidate: string, directory: string): boolean {
  const relative = path.relative(path.resolve(directory), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function findSafeExtractedExecutable(destDir: string, exeName: string): string {
  const resolvedDest = fs.realpathSync(destDir);
  const candidates = fs
    .readdirSync(destDir, { recursive: true })
    .map(String)
    .filter((relative) => path.basename(relative) === exeName);
  for (const relative of candidates) {
    const candidate = path.join(destDir, relative);
    if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) continue;
    const realCandidate = fs.realpathSync(candidate);
    if (!isPathInsideDirectory(realCandidate, resolvedDest)) {
      throw new Error(`Refusing extracted path outside staging: ${candidate}`);
    }
    return realCandidate;
  }
  throw new Error(`${exeName} not found in extract directory`);
}

export function isUnsafeArchiveEntryName(entryName: string): boolean {
  const normalized = entryName.replace(/\\/g, "/");
  return (
    path.posix.isAbsolute(normalized) ||
    path.win32.isAbsolute(normalized) ||
    normalized.split("/").some((part) => part === "..")
  );
}

export async function extractArchive(
  archivePath: string,
  destDir: string,
  options?: {
    maxExtractedBytes?: number;
    maxEntries?: number;
    maxPathDepth?: number;
    maxUnpackedBytes?: number;
  },
): Promise<string> {
  const name = executableName();
  const maxBytes = options?.maxExtractedBytes ?? MAX_EXTRACTED_BYTES;
  const maxEntries = options?.maxEntries ?? MAX_ARCHIVE_ENTRIES;
  const maxPathDepth = options?.maxPathDepth ?? MAX_PATH_DEPTH;
  fs.mkdirSync(destDir, { recursive: true });
  if (archivePath.endsWith(".zip")) {
    const { extractZipExecutable } = await import("./zip.js");
    return extractZipExecutable(archivePath, destDir, name, maxBytes, { maxEntries, maxPathDepth });
  }
  if (!archivePath.endsWith(".tar.gz") && !archivePath.endsWith(".tgz")) {
    throw new Error(`Unsupported archive: ${archivePath}`);
  }

  const { extract } = await import("tar");
  const maxUnpackedBytes = options?.maxUnpackedBytes ?? maxBytes + 16 * 1024 * 1024;
  let entries = 0;
  let selectedBytes = 0;
  await extract({
    input: readGunzippedBounded(archivePath, maxUnpackedBytes),
    cwd: destDir,
    maxDepth: maxPathDepth,
    filter: (entryPath, entry) => {
      const normalized = entryPath.replace(/\\/g, "/");
      if (++entries > maxEntries) throw new Error("Archive exceeds entry count limit");
      if (normalized.split("/").filter(Boolean).length > maxPathDepth) {
        throw new Error("Archive exceeds path depth limit");
      }
      const type = entry.type;
      if (isUnsafeArchiveEntryName(entryPath) || type === "SymbolicLink" || type === "Link") {
        return false;
      }
      if (type === "Directory") return true;
      if (path.posix.basename(normalized) !== name) return false;
      selectedBytes += entry.size;
      if (selectedBytes > maxBytes) {
        throw new Error(`${name} in ${archivePath} exceeds extraction size limit`);
      }
      return type === "File" || type === "OldFile";
    },
  });
  return findSafeExtractedExecutable(destDir, name);
}
