import fs from "node:fs";

export function errnoCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

const EXACT_SEMVER_REGEX =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function isExactSemver(version: string): boolean {
  return EXACT_SEMVER_REGEX.test(version);
}

export function tailFile(file: string, maxLines = 40, maxBytes = 8 * 1024 * 1024): string {
  if (maxLines < 1 || maxBytes < 1) return "";
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return "";
    throw error;
  }

  const chunks: Buffer[] = [];
  let bytesRead = 0;
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return "";

    let position = size;
    let breaksNeeded = maxLines;
    let firstChunk = true;
    while (position > 0 && bytesRead < maxBytes && breaksNeeded > 0) {
      const length = Math.min(64 * 1024, position, maxBytes - bytesRead);
      position -= length;
      const chunk = Buffer.allocUnsafe(length);
      const n = fs.readSync(fd, chunk, 0, length, position);
      if (n === 0) break;
      const read = n === length ? chunk : chunk.subarray(0, n);
      bytesRead += n;

      // A newline-terminated file does not spend a line slot on its final newline.
      let searchPos = firstChunk && read[n - 1] === 0x0a ? n - 2 : n - 1;
      firstChunk = false;

      let startOffset = -1;
      while (breaksNeeded > 0 && searchPos >= 0) {
        const found = read.lastIndexOf(0x0a, searchPos);
        if (found === -1) break;
        breaksNeeded -= 1;
        if (breaksNeeded === 0) {
          startOffset = found + 1;
          break;
        }
        searchPos = found - 1;
      }

      if (startOffset !== -1) {
        chunks.push(read.subarray(startOffset));
        break;
      }
      chunks.push(read);
    }
  } finally {
    fs.closeSync(fd);
  }

  if (chunks.length === 0) return "";
  let combined: Buffer;
  if (chunks.length === 1) {
    combined = chunks[0]!;
  } else {
    chunks.reverse();
    combined = Buffer.concat(chunks);
  }
  let end = combined.length;
  if (end > 0 && combined[end - 1] === 0x0a) {
    end -= 1;
    if (end > 0 && combined[end - 1] === 0x0d) end -= 1;
  }
  const text = combined.subarray(0, end).toString("utf8");
  return text.includes("\r\n") ? text.replaceAll("\r\n", "\n").trimEnd() : text.trimEnd();
}

export async function sha256File(file: string): Promise<string> {
  const { createHash } = await import("node:crypto");
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 256 * 1024 })) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}
