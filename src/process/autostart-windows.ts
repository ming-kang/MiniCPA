import fs from "node:fs";
import path from "node:path";
import type { AutostartDependencies, AutostartState } from "./autostart-shared.js";
import {
  withRegistrationFile,
  assertSafeLauncherValue,
  autostartVerdict,
  commandFailure,
  envOf,
  homeOf,
  nodePathOf,
  cliPathOf,
  readFileBytesIfExists,
  runAutostartCommand,
  runAutostartPowerShell,
} from "./autostart-shared.js";

const WINDOWS_RUN_SUBKEY = String.raw`Software\Microsoft\Windows\CurrentVersion\Run`;
const WINDOWS_APPROVAL_SUBKEY = String.raw`Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run`;
const WINDOWS_RUN_REG_KEY = `HKCU\\${WINDOWS_RUN_SUBKEY}`;
const WINDOWS_APPROVAL_REG_KEY = `HKCU\\${WINDOWS_APPROVAL_SUBKEY}`;
const WINDOWS_VALUE_NAME = "MiniCPA";
const WINDOWS_EXPECTED_ENV = "MINICPA_AUTOSTART_EXPECTED";
const WINDOWS_MODE_ENV = "MINICPA_AUTOSTART_MODE";
const WINDOWS_VBS_FILENAME = "minicpa-autostart.vbs";
const PRINTABLE_ASCII = /^[ -~]+$/;
const REG_RUN_QUERY_OUTPUT = new RegExp(
  `^HKEY_CURRENT_USER\\\\[^\\r\\n]+\\r?\\n {4}${WINDOWS_VALUE_NAME} {4}(REG_\\w+) {4}([^\\r\\n]*)$`,
  "i",
);
const REG_APPROVAL_BINARY_LINE = new RegExp(
  `^ {4}${WINDOWS_VALUE_NAME} {4}REG_BINARY {4}([0-9A-Fa-f]{2})`,
  "im",
);

const WINDOWS_SET_SCRIPT = [
  "$ErrorActionPreference = 'Stop';",
  "try {",
  `$mode = $env:${WINDOWS_MODE_ENV};`,
  "if ($mode -eq 'on') {",
  `$runKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('${WINDOWS_RUN_SUBKEY}');`,
  `$runKey.SetValue('${WINDOWS_VALUE_NAME}', $env:${WINDOWS_EXPECTED_ENV}, [Microsoft.Win32.RegistryValueKind]::String);`,
  "$runKey.Dispose();",
  "} elseif ($mode -eq 'off') {",
  `$runKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${WINDOWS_RUN_SUBKEY}', $true);`,
  `if ($null -ne $runKey) { $runKey.DeleteValue('${WINDOWS_VALUE_NAME}', $false); $runKey.Dispose() };`,
  "} else { throw 'Invalid autostart mode' };",
  `$approvalKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${WINDOWS_APPROVAL_SUBKEY}', $true);`,
  `if ($null -ne $approvalKey) { $approvalKey.DeleteValue('${WINDOWS_VALUE_NAME}', $false); $approvalKey.Dispose() };`,
  "exit 0;",
  "} catch { [Console]::Error.Write($_.Exception.Message); exit 3 }",
].join(" ");

const WINDOWS_INSPECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop';",
  "try {",
  `$runKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${WINDOWS_RUN_SUBKEY}');`,
  "$runValue = $null;",
  "if ($null -ne $runKey) {",
  `$runValue = $runKey.GetValue('${WINDOWS_VALUE_NAME}', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames);`,
  "$runKey.Dispose();",
  "};",
  `$approvalKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('${WINDOWS_APPROVAL_SUBKEY}');`,
  "$approval = $null;",
  "if ($null -ne $approvalKey) {",
  `$approval = $approvalKey.GetValue('${WINDOWS_VALUE_NAME}');`,
  "$approvalKey.Dispose();",
  "};",
  "$q = [char]34;",
  "$runJson = if ($null -eq $runValue) { 'null' } else { $q + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$runValue)) + $q };",
  "$approvalJson = if (($approval -is [byte[]]) -and $approval.Length -gt 0) { $q + [Convert]::ToBase64String($approval) + $q } else { 'null' };",
  "[Console]::Out.Write('{' + $q + 'run' + $q + ':' + $runJson + ',' + $q + 'approval' + $q + ':' + $approvalJson + '}'); exit 0",
  "} catch { [Console]::Error.Write($_.Exception.Message); exit 3 }",
].join(" ");

type WindowsRegistryFacts = { run: string | null; approval: string | null };

function isWindowsRegistryFacts(value: unknown): value is WindowsRegistryFacts {
  if (typeof value !== "object" || value === null) return false;
  const { run, approval } = value as Record<string, unknown>;
  return (
    (run === null || typeof run === "string") && (approval === null || typeof approval === "string")
  );
}

function decodeBase64Utf8(value: string | null): string | null {
  return value ? Buffer.from(value, "base64").toString("utf8") : null;
}

function parseWindowsRegistryFacts(result: {
  code: number;
  stdout: string;
  stderr: string;
}): WindowsRegistryFacts {
  let facts: unknown;
  try {
    facts = JSON.parse(result.stdout);
  } catch {
    throw commandFailure("inspect", result);
  }
  if (!isWindowsRegistryFacts(facts)) throw commandFailure("inspect", result);
  return facts;
}

function windowsWscriptPath(deps?: AutostartDependencies): string {
  const systemRoot = envOf(deps).SystemRoot?.trim();
  const base = systemRoot && path.isAbsolute(systemRoot) ? systemRoot : "C:\\Windows";
  return path.join(base, "System32", "wscript.exe");
}

function windowsVbsPath(deps?: AutostartDependencies): string {
  const localAppData = envOf(deps).LOCALAPPDATA?.trim();
  const base =
    localAppData && path.isAbsolute(localAppData)
      ? localAppData
      : path.join(homeOf(deps), "AppData", "Local");
  return path.join(base, "MiniCPA", WINDOWS_VBS_FILENAME);
}

function windowsLauncherCommand(deps?: AutostartDependencies): string {
  const wscript = windowsWscriptPath(deps);
  const vbsPath = windowsVbsPath(deps);
  assertSafeLauncherValue(wscript);
  assertSafeLauncherValue(vbsPath);
  return `"${wscript}" "${vbsPath}"`;
}

export function windowsVbsContents(nodePath: string, cliPath: string): string {
  assertSafeLauncherValue(nodePath);
  assertSafeLauncherValue(cliPath);
  const command = `"${nodePath}" "${cliPath}" start --no-wait`;
  return [
    "' MiniCPA login autostart launcher (generated by cpa auto; do not edit)",
    'Set shell = CreateObject("WScript.Shell")',
    `shell.Run "${command.replaceAll('"', '""')}", 0, False`,
    "",
  ].join("\r\n");
}

function readWindowsLauncher(deps?: AutostartDependencies): string | undefined {
  const raw = readFileBytesIfExists(windowsVbsPath(deps));
  if (raw === undefined) return undefined;
  const text = raw.toString("utf16le");
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

async function queryRegistry(
  deps: AutostartDependencies | undefined,
  args: string[],
): Promise<{ code: number; stdout: string } | undefined> {
  try {
    return await runAutostartCommand(deps, "reg.exe", ["query", ...args]);
  } catch {
    return undefined;
  }
}

function parseRegRunValue(stdout: string): { type: string; value: string } | undefined {
  const trimmed = stdout.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");
  const match = REG_RUN_QUERY_OUTPUT.exec(trimmed);
  if (!match?.[1]) return undefined;
  return { type: match[1].toUpperCase(), value: match[2] ?? "" };
}

// Fast path via reg.exe (~25ms vs ~250ms for PowerShell); falls back to PowerShell
// for non-ASCII expected paths, missing parent keys, or access-denied disambiguation.
async function inspectWindowsAutostartViaReg(
  deps: AutostartDependencies | undefined,
  expectedCommand: string,
  launcherIntact: boolean,
): Promise<AutostartState | undefined> {
  if (!launcherIntact) {
    const [runVal, runKey] = await Promise.all([
      queryRegistry(deps, [WINDOWS_RUN_REG_KEY, "/v", WINDOWS_VALUE_NAME]),
      queryRegistry(deps, [WINDOWS_RUN_REG_KEY, "/ve"]),
    ]);
    if (runVal?.code === 0 && parseRegRunValue(runVal.stdout)) return "stale";
    if (runVal && runVal.code !== 0 && runKey?.code === 0) return "off";
    return undefined;
  }

  if (!PRINTABLE_ASCII.test(expectedCommand)) return undefined;

  const [runVal, approvalKey] = await Promise.all([
    queryRegistry(deps, [WINDOWS_RUN_REG_KEY, "/v", WINDOWS_VALUE_NAME]),
    queryRegistry(deps, [WINDOWS_APPROVAL_REG_KEY]),
  ]);
  if (!runVal) return undefined;
  if (runVal.code !== 0) {
    const runKey = await queryRegistry(deps, [WINDOWS_RUN_REG_KEY, "/ve"]);
    return runKey?.code === 0 ? "off" : undefined;
  }
  const parsed = parseRegRunValue(runVal.stdout);
  if (!parsed) return undefined;
  if (
    (parsed.type !== "REG_SZ" && parsed.type !== "REG_EXPAND_SZ") ||
    parsed.value.toLowerCase() !== expectedCommand.toLowerCase()
  ) {
    return "stale";
  }
  if (approvalKey?.code !== 0) return undefined;
  const approvalMatch = REG_APPROVAL_BINARY_LINE.exec(approvalKey.stdout);
  const approvalByte = approvalMatch?.[1] ? Number.parseInt(approvalMatch[1], 16) : 0;
  return (approvalByte & 1) === 1 ? "disabled" : "on";
}

export async function inspectWindowsAutostart(
  deps?: AutostartDependencies,
): Promise<AutostartState> {
  const expectedCommand = windowsLauncherCommand(deps);
  const launcherIntact =
    readWindowsLauncher(deps) === windowsVbsContents(nodePathOf(deps), cliPathOf(deps));

  const fastVerdict = await inspectWindowsAutostartViaReg(deps, expectedCommand, launcherIntact);
  if (fastVerdict !== undefined) return fastVerdict;

  const result = await runAutostartPowerShell(deps, WINDOWS_INSPECT_SCRIPT);
  if (result.code !== 0) throw commandFailure("inspect", result);
  const facts = parseWindowsRegistryFacts(result);
  const runValue = decodeBase64Utf8(facts.run);
  const approvalByte = facts.approval ? (Buffer.from(facts.approval, "base64")[0] ?? 0) : 0;
  return autostartVerdict({
    registered: runValue !== null,
    intact:
      runValue !== null &&
      runValue.toLowerCase() === expectedCommand.toLowerCase() &&
      launcherIntact,
    osDisabled: async () => (approvalByte & 1) === 1,
  });
}

export async function setWindowsAutostart(
  enabled: boolean,
  deps?: AutostartDependencies,
): Promise<void> {
  const vbsPath = windowsVbsPath(deps);
  const register = async (): Promise<void> => {
    const result = await runAutostartPowerShell(deps, WINDOWS_SET_SCRIPT, {
      [WINDOWS_MODE_ENV]: enabled ? "on" : "off",
      ...(enabled ? { [WINDOWS_EXPECTED_ENV]: windowsLauncherCommand(deps) } : {}),
    });
    if (result.code !== 0) throw commandFailure(enabled ? "enable" : "disable", result);
  };
  if (enabled) {
    const contents = Buffer.from(
      `\uFEFF${windowsVbsContents(nodePathOf(deps), cliPathOf(deps))}`,
      "utf16le",
    );
    await withRegistrationFile(vbsPath, contents, register);
  } else {
    await register();
    try {
      fs.rmSync(vbsPath, { force: true });
    } catch {
      /* best-effort */
    }
  }
}
