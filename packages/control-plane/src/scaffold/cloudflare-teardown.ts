/**
 * Stateless Cloudflare resource teardown via the Cloudflare v4 API.
 *
 * Why direct API calls instead of `alchemy destroy`:
 * Per-app Alchemy stacks use `Alchemy.localState()`, which stores `.alchemy/`
 * on the control plane's ephemeral container disk (and PR preview syncs wipe
 * the checkout directory on every push). After any control-plane restart or
 * redeploy, `alchemy destroy` fails with ENOENT or empty state and leaks
 * Cloudflare resources.
 *
 * Every Cloudflare resource created by an app or preview has a deterministic
 * name derived from the app name:
 *   1. Worker Custom Domain: `<name>.<domain>` (service `<name>`)
 *   2. Worker script: `<name>`
 *   3. D1 database: `<name>-data`
 *   4. Optional R2 bucket: `r2BucketName(<name>)`
 *
 * Deleting in that exact order detaches the domain/DNS first, then deletes the
 * Worker (`?force=true`) to release its D1/R2 bindings, then deletes D1 and
 * R2. Every step treats 404 as already deleted so retries are idempotent.
 */
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { ScaffoldError } from "./errors.ts";
import { r2BucketName } from "./template.ts";

export interface CloudflareTeardownOptions {
  readonly accountId: string;
  readonly domain: string;
  readonly dispatchNamespace?: string | undefined;
  readonly alchemyHome?: string | undefined;
  /** Override API token (defaults to CLOUDFLARE_API_TOKEN or Alchemy OAuth profile). */
  readonly token?: string | undefined;
  /** Override fetch implementation (used by tests). */
  readonly fetch?: typeof globalThis.fetch | undefined;
}

export interface CloudflareTeardownTarget {
  readonly name: string;
  /** Optional custom hostname override (defaults to `<name>.<domain>`). */
  readonly hostname?: string | undefined;
  /** Optional local checkout directory to remove from ephemeral disk. */
  readonly directory?: string | undefined;
}

export type CloudflareTeardownStep = "worker" | "d1" | "r2";

export interface CloudflareTeardownStepHooks {
  /** Return true when a step already completed in an earlier attempt and should be skipped. */
  readonly isDone?: (step: CloudflareTeardownStep) => boolean;
  /** Called right before a resource teardown step starts. */
  readonly onStart?: (step: CloudflareTeardownStep) => Promise<void>;
  /** Called right after a resource teardown step finishes. */
  readonly onDone?: (step: CloudflareTeardownStep, detail: string) => Promise<void>;
}

export interface CloudflareTeardownResult {
  readonly name: string;
  readonly customDomainsDeleted: number;
  readonly workerDeleted: boolean;
  readonly d1Deleted: boolean;
  readonly r2Deleted: boolean;
  readonly warnings: ReadonlyArray<string>;
}

interface CfEnvelope<T> {
  readonly success?: boolean;
  readonly result?: T;
  readonly errors?: ReadonlyArray<{ readonly code?: number; readonly message?: string }>;
}

interface CfWorkerDomain {
  readonly id: string;
  readonly hostname?: string;
  readonly service?: string;
}

interface CfD1Database {
  readonly uuid: string;
  readonly name: string;
}

const CF_API_BASE = "https://api.cloudflare.com/client/v4";

const resolveCloudflareToken = async (options: CloudflareTeardownOptions): Promise<string> => {
  if (options.token !== undefined && options.token.length > 0) return options.token;
  if (process.env.CLOUDFLARE_API_TOKEN !== undefined && process.env.CLOUDFLARE_API_TOKEN.length > 0) {
    return process.env.CLOUDFLARE_API_TOKEN;
  }
  const alchemyHome = options.alchemyHome ?? process.env.ALCHEMY_HOME;
  if (alchemyHome === undefined || alchemyHome.length === 0) {
    throw new ScaffoldError(503, "Set CLOUDFLARE_API_TOKEN or ALCHEMY_HOME for Cloudflare resource teardown");
  }
  let raw: string;
  try {
    raw = await readFile(join(alchemyHome, "profiles/default/cloudflare.json"), "utf8");
  } catch (cause) {
    throw new ScaffoldError(503, "Cloudflare API token is unavailable for resource teardown", { cause });
  }
  const document = JSON.parse(raw) as { values?: { access?: string } };
  if (typeof document.values?.access !== "string" || document.values.access.length === 0) {
    throw new ScaffoldError(503, "The Alchemy Cloudflare profile has no OAuth access token");
  }
  return document.values.access;
};

const formatCfErrors = (body: CfEnvelope<unknown> | null, fallbackText: string): string => {
  const messages = body?.errors
    ?.map((entry) => (entry.code !== undefined ? `[${entry.code}] ${entry.message ?? ""}` : entry.message ?? ""))
    .filter((entry) => entry.length > 0);
  return messages && messages.length > 0 ? messages.join("; ") : fallbackText;
};

const isNotFoundEnvelope = (status: number, body: CfEnvelope<unknown> | null): boolean => {
  if (status === 404) return true;
  // Cloudflare Workers/D1/R2 sometimes return 400/404 with specific "not found" codes.
  return body?.errors?.some((entry) => entry.code === 10007 || entry.code === 7404 || entry.code === 10006) ?? false;
};

/**
 * Tear down all Cloudflare resources belonging to an app or preview deploy.
 * Safe to call repeatedly and safe after control-plane restarts.
 */
export const teardownCloudflareResources = async (
  options: CloudflareTeardownOptions,
  target: CloudflareTeardownTarget,
  hooks?: CloudflareTeardownStepHooks,
): Promise<CloudflareTeardownResult> => {
  const token = await resolveCloudflareToken(options);
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const { accountId, domain } = options;
  const { name, directory } = target;
  const hostname = target.hostname ?? `${name}.${domain}`;
  const databaseName = `${name}-data`;
  const bucketName = r2BucketName(name);
  const warnings: Array<string> = [];

  const cfRequest = async <T>(
    method: "GET" | "DELETE",
    path: string,
    opts?: { readonly allow404?: boolean; readonly allowConflict?: boolean; readonly allowForbidden?: boolean },
  ): Promise<{
    readonly status: number;
    readonly notFound: boolean;
    readonly conflict: boolean;
    readonly forbidden: boolean;
    readonly body: CfEnvelope<T> | null;
    readonly text: string;
  }> => {
    const response = await fetchImpl(`${CF_API_BASE}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let body: CfEnvelope<T> | null = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text) as CfEnvelope<T>;
      } catch {
        body = null;
      }
    }
    if (opts?.allow404 && isNotFoundEnvelope(response.status, body)) {
      return { status: response.status, notFound: true, conflict: false, forbidden: false, body, text };
    }
    if (opts?.allowConflict && response.status === 409) {
      return { status: response.status, notFound: false, conflict: true, forbidden: false, body, text };
    }
    if (opts?.allowForbidden && (response.status === 401 || response.status === 403)) {
      return { status: response.status, notFound: false, conflict: false, forbidden: true, body, text };
    }
    if (!response.ok || body?.success === false) {
      const detail = formatCfErrors(body, text || `HTTP ${response.status}`);
      const status = response.status === 401 || response.status === 403 ? response.status : 502;
      throw new ScaffoldError(status, `Cloudflare ${method} ${path} failed (${response.status}): ${detail}`);
    }
    return { status: response.status, notFound: false, conflict: false, forbidden: false, body, text };
  };

  // 1 & 2. Delete Worker Custom Domains + Worker script.
  let customDomainsDeleted = 0;
  let workerDeleted = false;
  if (!hooks?.isDone?.("worker")) {
    await hooks?.onStart?.("worker");
    const domainsResponse = await cfRequest<ReadonlyArray<CfWorkerDomain>>(
      "GET",
      `/accounts/${encodeURIComponent(accountId)}/workers/domains?hostname=${encodeURIComponent(hostname)}`,
      { allow404: true },
    );
    const matchingDomains = (domainsResponse.body?.result ?? []).filter(
      (record) => record.hostname === hostname || record.service === name,
    );
    for (const record of matchingDomains) {
      const deleted = await cfRequest<unknown>(
        "DELETE",
        `/accounts/${encodeURIComponent(accountId)}/workers/domains/${encodeURIComponent(record.id)}`,
        { allow404: true },
      );
      if (!deleted.notFound) customDomainsDeleted += 1;
    }

    const workerPath = options.dispatchNamespace !== undefined
      ? `/accounts/${encodeURIComponent(accountId)}/workers/dispatch/namespaces/${encodeURIComponent(options.dispatchNamespace)}/scripts/${encodeURIComponent(name)}?force=true`
      : `/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(name)}?force=true`;
    const workerResponse = await cfRequest<unknown>(
      "DELETE",
      workerPath,
      { allow404: true },
    );
    workerDeleted = !workerResponse.notFound;
    await hooks?.onDone?.(
      "worker",
      workerDeleted
        ? `Deleted worker ${name}${customDomainsDeleted > 0 ? ` (${customDomainsDeleted} custom domain(s))` : ""}`
        : `Worker ${name} already absent`,
    );
  }

  // 3. Delete the per-app D1 database (`<name>-data`).
  let d1Deleted = false;
  if (!hooks?.isDone?.("d1")) {
    await hooks?.onStart?.("d1");
    const d1ListResponse = await cfRequest<ReadonlyArray<CfD1Database>>(
      "GET",
      `/accounts/${encodeURIComponent(accountId)}/d1/database?name=${encodeURIComponent(databaseName)}`,
      { allow404: true },
    );
    const matchingDatabases = (d1ListResponse.body?.result ?? []).filter((db) => db.name === databaseName);
    for (const db of matchingDatabases) {
      const deleted = await cfRequest<unknown>(
        "DELETE",
        `/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(db.uuid)}`,
        { allow404: true },
      );
      if (!deleted.notFound) d1Deleted = true;
    }
    await hooks?.onDone?.("d1", d1Deleted ? `Deleted D1 ${databaseName}` : `D1 ${databaseName} already absent`);
  }

  // 4. Delete the optional per-app R2 bucket (`r2BucketName(<name>)`) if present.
  // Some deployments run with a Workers+D1-only token (no R2 permission), so
  // 403 on the optional R2 probe is recorded as a warning rather than fatal.
  let r2Deleted = false;
  if (!hooks?.isDone?.("r2")) {
    await hooks?.onStart?.("r2");
    let r2Detail = `R2 ${bucketName} already absent`;
    const r2Check = await cfRequest<unknown>(
      "GET",
      `/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucketName)}`,
      { allow404: true, allowForbidden: true },
    );
    if (r2Check.forbidden) {
      const warning = `Skipped R2 bucket check for ${bucketName} (token lacks R2 permission)`;
      warnings.push(warning);
      r2Detail = warning;
    } else if (!r2Check.notFound) {
      const r2Delete = await cfRequest<unknown>(
        "DELETE",
        `/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucketName)}`,
        { allow404: true, allowConflict: true, allowForbidden: true },
      );
      if (r2Delete.conflict) {
        const warning = `R2 bucket ${bucketName} is not empty and was not deleted (${formatCfErrors(r2Delete.body, "409 Conflict")})`;
        warnings.push(warning);
        r2Detail = warning;
      } else if (r2Delete.forbidden) {
        const warning = `R2 bucket ${bucketName} could not be deleted (token lacks R2 write permission)`;
        warnings.push(warning);
        r2Detail = warning;
      } else if (!r2Delete.notFound) {
        r2Deleted = true;
        r2Detail = `Deleted R2 ${bucketName}`;
      }
    }
    await hooks?.onDone?.("r2", r2Detail);
  }

  // 5. Clean up local checkout directory if present on disk.
  if (directory !== undefined) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
  }

  return {
    name,
    customDomainsDeleted,
    workerDeleted,
    d1Deleted,
    r2Deleted,
    warnings,
  };
};
