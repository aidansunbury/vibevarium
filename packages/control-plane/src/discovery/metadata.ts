import { createHash } from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

const MAX_HTML_BYTES = 65_536;
const MAX_ICON_BYTES = 131_072; // 128 KiB
const MAX_ICON_CANDIDATES = 6;
const MAX_TITLE_CHARS = 120;
const MAX_DESCRIPTION_CHARS = 240;

const ALLOWED_IMAGE_TYPES = new Set([
  "image/svg+xml",
  "image/png",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/webp",
  "image/jpeg",
  "image/gif",
  "image/avif",
]);

export interface IconCandidate {
  readonly url: string;
  readonly score: number;
}

export interface ParsedHtmlMetadata {
  readonly displayTitle: string | null;
  readonly description: string | null;
  readonly iconCandidates: ReadonlyArray<IconCandidate>;
}

export interface ScrapedIcon {
  readonly data: string; // base64
  readonly contentType: string;
  readonly hash: string;
  readonly sourceUrl: string;
}

export interface ScrapedSiteMetadata {
  readonly displayTitle: string | null;
  readonly description: string | null;
  readonly icon: ScrapedIcon | null;
  readonly scrapedAt: string;
}

export const decodeHtmlEntities = (raw: string): string =>
  raw
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    });

const cleanText = (raw: string | undefined, maxLen: number): string | null => {
  if (raw === undefined) return null;
  const normalized = decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return null;
  return normalized.length > maxLen ? `${normalized.slice(0, maxLen - 1).trimEnd()}…` : normalized;
};

const parseTagAttributes = (tag: string): Record<string, string> => {
  const attrs: Record<string, string> = {};
  const attrPattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  // Skip the tag name itself
  const firstSpace = tag.search(/\s/);
  if (firstSpace === -1) return attrs;
  const body = tag.slice(firstSpace);
  for (const match of body.matchAll(attrPattern)) {
    const key = match[1]?.toLowerCase();
    if (!key) continue;
    const value = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[key] = decodeHtmlEntities(value);
  }
  return attrs;
};

const parseLargestSize = (sizes: string | undefined): number => {
  if (!sizes) return 0;
  if (sizes.toLowerCase() === "any") return 512;
  let best = 0;
  for (const token of sizes.split(/\s+/)) {
    const match = /^(\d+)x(\d+)$/i.exec(token);
    if (!match) continue;
    const width = Number.parseInt(match[1] ?? "0", 10);
    if (width > best) best = width;
  }
  return best;
};

const scoreIconCandidate = (rel: string, type: string | undefined, sizes: string | undefined, resolvedUrl: string): number => {
  const lowerType = (type ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  const lowerPath = resolvedUrl.startsWith("data:")
    ? resolvedUrl.slice(0, 48).toLowerCase()
    : resolvedUrl.split(/[?#]/, 1)[0]?.toLowerCase() ?? "";
  const isAppleTouch = rel.split(/\s+/).includes("apple-touch-icon");

  if (lowerType === "image/svg+xml" || lowerPath.endsWith(".svg") || lowerPath.startsWith("data:image/svg+xml")) {
    return 100;
  }
  const size = parseLargestSize(sizes);
  const sizeBonus = size >= 64 && size <= 256 ? 12 : size > 256 ? 8 : size >= 32 ? 6 : 0;
  if (lowerType === "image/png" || lowerPath.endsWith(".png") || lowerPath.startsWith("data:image/png")) {
    return (isAppleTouch ? 74 : 80) + sizeBonus;
  }
  if (isAppleTouch) return 72 + sizeBonus;
  if (lowerType === "image/webp" || lowerType === "image/avif" || lowerPath.endsWith(".webp")) {
    return 70 + sizeBonus;
  }
  if (lowerType === "image/x-icon" || lowerType === "image/vnd.microsoft.icon" || lowerPath.endsWith(".ico")) {
    return 50;
  }
  return 40;
};

const resolveUrl = (href: string, baseUrl: string): string | null => {
  const trimmed = href.trim();
  if (trimmed.length === 0) return null;
  if (/^data:image\//i.test(trimmed)) return trimmed;
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    return resolved.href;
  } catch {
    return null;
  }
};

export const fallbackIconCandidates = (siteUrl: string): ReadonlyArray<IconCandidate> => {
  try {
    const origin = new URL(siteUrl).origin;
    return [
      { url: `${origin}/favicon.svg`, score: 30 },
      { url: `${origin}/favicon.ico`, score: 20 },
    ];
  } catch {
    return [];
  }
};

export const parseHtmlMetadata = (html: string, baseUrl: string): ParsedHtmlMetadata => {
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(html);
  const head = headMatch?.[1] ?? html.slice(0, 16_384);

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(head);
  const displayTitle = cleanText(titleMatch?.[1], MAX_TITLE_CHARS);

  let description: string | null = null;
  let ogDescription: string | null = null;
  for (const match of head.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseTagAttributes(match[0]);
    const name = attrs["name"]?.toLowerCase();
    const property = attrs["property"]?.toLowerCase();
    if (name === "description" && description === null) {
      description = cleanText(attrs["content"], MAX_DESCRIPTION_CHARS);
    } else if (property === "og:description" && ogDescription === null) {
      ogDescription = cleanText(attrs["content"], MAX_DESCRIPTION_CHARS);
    }
  }

  const byUrl = new Map<string, number>();
  for (const match of head.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = parseTagAttributes(match[0]);
    const rel = (attrs["rel"] ?? "").toLowerCase().trim();
    if (rel.length === 0) continue;
    const tokens = rel.split(/\s+/);
    const isIcon = tokens.includes("icon") || tokens.includes("apple-touch-icon");
    if (!isIcon) continue;
    const href = attrs["href"];
    if (!href) continue;
    const resolved = resolveUrl(href, baseUrl);
    if (resolved === null) continue;
    const score = scoreIconCandidate(rel, attrs["type"], attrs["sizes"], resolved);
    const prev = byUrl.get(resolved);
    if (prev === undefined || score > prev) {
      byUrl.set(resolved, score);
    }
  }

  for (const fallback of fallbackIconCandidates(baseUrl)) {
    if (!byUrl.has(fallback.url)) {
      byUrl.set(fallback.url, fallback.score);
    }
  }

  const iconCandidates = Array.from(byUrl.entries())
    .map(([url, score]) => ({ url, score }))
    .sort((a, b) => b.score - a.score);

  return {
    displayTitle,
    description: description ?? ogDescription,
    iconCandidates,
  };
};

const normalizeImageMime = (header: string | undefined, url: string): string | null => {
  const raw = (header ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (ALLOWED_IMAGE_TYPES.has(raw)) return raw;
  // Some static hosts serve .ico as application/octet-stream; infer only when not text/html.
  if (raw === "" || raw === "application/octet-stream") {
    const path = url.split(/[?#]/, 1)[0]?.toLowerCase() ?? "";
    if (path.endsWith(".svg")) return "image/svg+xml";
    if (path.endsWith(".png")) return "image/png";
    if (path.endsWith(".ico")) return "image/x-icon";
    if (path.endsWith(".webp")) return "image/webp";
  }
  return null;
};

const looksLikeHtml = (bytes: Uint8Array): boolean => {
  const sample = Buffer.from(bytes.subarray(0, 256)).toString("utf8").trimStart().toLowerCase();
  return sample.startsWith("<!doctype html") || sample.startsWith("<html");
};

const validateImageBytes = (bytes: Uint8Array, contentType: string): boolean => {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_ICON_BYTES) return false;
  if (looksLikeHtml(bytes)) return false;
  if (contentType === "image/svg+xml") {
    const text = Buffer.from(bytes.subarray(0, 1024)).toString("utf8").toLowerCase();
    return text.includes("<svg");
  }
  return true;
};

const hashIcon = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex").slice(0, 12);

export const decodeDataUriIcon = (uri: string): ScrapedIcon | null => {
  const match = /^data:(image\/[a-z0-9.+-]+)(;[^,]*)?,(.*)$/i.exec(uri);
  if (!match) return null;
  const mime = match[1]?.toLowerCase() ?? "";
  if (!ALLOWED_IMAGE_TYPES.has(mime)) return null;
  const params = (match[2] ?? "").toLowerCase();
  const payload = match[3] ?? "";
  try {
    const bytes = params.includes(";base64")
      ? new Uint8Array(Buffer.from(payload, "base64"))
      : new Uint8Array(Buffer.from(decodeURIComponent(payload), "utf8"));
    if (!validateImageBytes(bytes, mime)) return null;
    return {
      data: Buffer.from(bytes).toString("base64"),
      contentType: mime,
      hash: hashIcon(bytes),
      sourceUrl: "data-uri",
    };
  } catch {
    return null;
  }
};

export const scrapeSiteMetadata = Effect.fnUntraced(function*(options: {
  readonly siteUrl: string;
  readonly timeoutMs: number;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}) {
  const httpClient = yield* HttpClient.HttpClient;
  const scrapedAt = DateTime.formatIso(yield* DateTime.now);

  const empty: ScrapedSiteMetadata = {
    displayTitle: null,
    description: null,
    icon: null,
    scrapedAt,
  };

  let parsedSiteUrl: URL;
  try {
    parsedSiteUrl = new URL(options.siteUrl);
  } catch {
    return empty;
  }
  if (parsedSiteUrl.protocol !== "http:" && parsedSiteUrl.protocol !== "https:") {
    return empty;
  }

  const fetchHtml = Effect.gen(function*() {
    let request = HttpClientRequest.get(parsedSiteUrl.href).pipe(
      HttpClientRequest.setHeader("accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1"),
    );
    if (options.headers !== undefined) {
      request = HttpClientRequest.setHeaders(request, options.headers);
    }
    // Never scrape the SSO login page a protected app redirects anonymous clients to.
    const response = yield* httpClient.execute(request).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    );
    if (response.status < 200 || response.status >= 300) return null;
    const contentType = (response.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
      return null;
    }
    const text = yield* response.text;
    return text.length > MAX_HTML_BYTES ? text.slice(0, MAX_HTML_BYTES) : text;
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: options.timeoutMs,
      orElse: () => Effect.succeed(null),
    }),
    Effect.catch(() => Effect.succeed(null)),
  );

  const html = yield* fetchHtml;
  const parsed = html !== null
    ? parseHtmlMetadata(html, parsedSiteUrl.href)
    : {
      displayTitle: null,
      description: null,
      iconCandidates: fallbackIconCandidates(parsedSiteUrl.href),
    };

  const fetchIcon = (candidate: IconCandidate): Effect.Effect<ScrapedIcon | null> => {
    if (candidate.url.startsWith("data:")) {
      return Effect.succeed(decodeDataUriIcon(candidate.url));
    }
    return Effect.gen(function*() {
      let request = HttpClientRequest.get(candidate.url).pipe(
        HttpClientRequest.setHeader("accept", "image/svg+xml,image/png,image/webp,image/x-icon,image/*;q=0.8"),
      );
      if (options.headers !== undefined) {
        request = HttpClientRequest.setHeaders(request, options.headers);
      }
      const response = yield* httpClient.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      );
      if (response.status < 200 || response.status >= 300) return null;
      const mime = normalizeImageMime(response.headers["content-type"], candidate.url);
      if (mime === null) return null;
      const buffer = yield* response.arrayBuffer;
      const bytes = new Uint8Array(buffer);
      if (!validateImageBytes(bytes, mime)) return null;
      return {
        data: Buffer.from(bytes).toString("base64"),
        contentType: mime,
        hash: hashIcon(bytes),
        sourceUrl: candidate.url,
      } satisfies ScrapedIcon;
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: options.timeoutMs,
        orElse: () => Effect.succeed(null),
      }),
      Effect.catch(() => Effect.succeed(null)),
    );
  };

  let icon: ScrapedIcon | null = null;
  for (const candidate of parsed.iconCandidates.slice(0, MAX_ICON_CANDIDATES)) {
    const found = yield* fetchIcon(candidate);
    if (found !== null) {
      icon = found;
      break;
    }
  }

  return {
    displayTitle: parsed.displayTitle,
    description: parsed.description,
    icon,
    scrapedAt,
  } satisfies ScrapedSiteMetadata;
});
