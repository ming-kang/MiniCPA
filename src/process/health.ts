import type http from "node:http";
import type https from "node:https";
import { apiBaseUrl } from "../api-url.js";
import { isLoopbackHostname } from "../http.js";
import { sleep } from "../util.js";

const PANEL_PATH = "/management.html";
const PROBE_REQUEST_TIMEOUT_MS = 2000;
const PROBE_INITIAL_INTERVAL_MS = 50;
const PROBE_PASS_INTERVAL_MS = 300;
const MAX_REDIRECTS = 5;

let httpModule: Promise<typeof http> | undefined;
let httpsModule: Promise<typeof https> | undefined;

function loadHttp(): Promise<typeof http> {
  httpModule ??= import("node:http");
  return httpModule;
}

function loadHttps(): Promise<typeof https> {
  httpsModule ??= import("node:https");
  return httpsModule;
}

function isReadyStatus(status: number): boolean {
  return (status >= 200 && status < 300) || status === 304 || status === 401 || status === 403;
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function probeOnce(
  target: URL,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: number; location?: string } | undefined> {
  if (signal?.aborted) return undefined;
  const isHttps = target.protocol === "https:";
  if (!isHttps && target.protocol !== "http:") return undefined;

  // agent: false bypasses globalAgent (and NODE_USE_ENV_PROXY) without retaining idle sockets.
  // Only loopback HTTPS skips certificate verification; remote targets must present a valid cert.
  const requestSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);

  const client = isHttps ? await loadHttps() : await loadHttp();
  return new Promise<{ status: number; location?: string } | undefined>((resolve) => {
    let settled = false;
    const finish = (value: { status: number; location?: string } | undefined): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const req = isHttps
      ? (client as typeof https).request(
          target,
          {
            method: "GET",
            agent: false,
            rejectUnauthorized: !isLoopbackHostname(target.hostname),
            signal: requestSignal,
          },
          (res) => {
            const status = res.statusCode ?? 0;
            const location = res.headers.location;
            res.destroy();
            finish({ status, location });
          },
        )
      : (client as typeof http).request(
          target,
          {
            method: "GET",
            agent: false,
            signal: requestSignal,
          },
          (res) => {
            const status = res.statusCode ?? 0;
            const location = res.headers.location;
            res.destroy();
            finish({ status, location });
          },
        );

    req.on("error", () => finish(undefined));
    req.end();
  });
}

async function probeUrl(rawUrl: string, deadline: number, signal?: AbortSignal): Promise<boolean> {
  let current: URL;
  try {
    current = new URL(rawUrl);
  } catch {
    return false;
  }

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const budget = deadline - Date.now();
    if (budget <= 0 || signal?.aborted) return false;
    const result = await probeOnce(
      current,
      Math.max(1, Math.min(PROBE_REQUEST_TIMEOUT_MS, budget)),
      signal,
    );
    if (!result) return false;
    if (isReadyStatus(result.status)) return true;
    if (!isRedirectStatus(result.status) || !result.location) return false;
    try {
      current = new URL(result.location, current);
    } catch {
      return false;
    }
  }
  return false;
}

export type HttpProbeOptions = {
  signal?: AbortSignal;
  shouldContinue?: () => boolean;
};

async function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await sleep(ms);
    return;
  }
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function waitForAnyHttpOk(
  urls: string[],
  timeoutMs = 8000,
  options?: HttpProbeOptions,
): Promise<boolean> {
  return (await waitForFirstHttpOk(urls, timeoutMs, options)) !== undefined;
}

export async function waitForFirstHttpOk(
  urls: string[],
  timeoutMs = 8000,
  options?: HttpProbeOptions,
): Promise<string | undefined> {
  const unique = [...new Set(urls.filter(Boolean))];
  if (unique.length === 0) return undefined;
  const signal = options?.signal;
  const shouldContinue = options?.shouldContinue;
  const deadline = Date.now() + timeoutMs;
  let intervalMs = PROBE_INITIAL_INTERVAL_MS;

  while (Date.now() < deadline && !signal?.aborted && (!shouldContinue || shouldContinue())) {
    for (const url of unique) {
      if (Date.now() >= deadline || signal?.aborted || (shouldContinue && !shouldContinue())) break;
      if (await probeUrl(url, deadline, signal)) return url;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0 || signal?.aborted || (shouldContinue && !shouldContinue())) break;
    await sleepAbortable(Math.min(intervalMs, remaining), signal);
    intervalMs = Math.min(PROBE_PASS_INTERVAL_MS, intervalMs * 2);
  }
  return undefined;
}

export function managementUrl(): string {
  return `${apiBaseUrl()}${PANEL_PATH}`;
}

export function readinessUrls(): string[] {
  const base = apiBaseUrl();
  return [`${base}/`, `${base}${PANEL_PATH}`];
}
