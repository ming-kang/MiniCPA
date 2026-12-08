export const MINICPA_PACKAGE_NAME = "@astralyn/minicpa";

export function parsePackageManifest(raw: string): { name?: unknown; version?: unknown } {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
  return parsed as { name?: unknown; version?: unknown };
}
