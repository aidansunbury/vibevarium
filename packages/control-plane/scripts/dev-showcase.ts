/**
 * Local-dev showcase server: hosts a handful of realistic public (internal) and
 * private (restricted) demo apps with real HTML `<head>` tags, custom SVG
 * favicons, and real `PlatformMcpProtocol` `/mcp` endpoints so `POST /discover`
 * exercises MCP discovery and the favicon/metadata scraper end-to-end.
 */
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { PlatformMcpProtocol } from "@vibevarium/auth/mcp";
import { McpSchema, McpServer } from "effect/ai";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import { createServer } from "node:http";

export interface SeededShowcaseApp {
  readonly name: string;
  readonly displayTitle: string;
  readonly description: string;
  readonly visibility: "internal" | "restricted";
  readonly repoUrl: string;
  readonly previewOf?: string | undefined;
  readonly previewPr?: string | undefined;
  readonly members?: ReadonlyArray<{ readonly sub: string; readonly role: "admin" | "member" }> | undefined;
  readonly tools: ReadonlyArray<{ readonly name: string; readonly description: string }>;
  readonly faviconSvg: string;
  readonly iconPath: string;
}

export const SHOWCASE_APPS: ReadonlyArray<SeededShowcaseApp> = [
  {
    name: "field-notes",
    displayTitle: "Field Notes",
    description: "Engineering RFCs, architecture decision records, and operational runbooks.",
    visibility: "internal",
    repoUrl: "https://github.com/vibevarium/field-notes",
    iconPath: "/assets/field-notes.svg",
    tools: [
      { name: "search_docs", description: "Full-text search across engineering RFCs and runbooks." },
      { name: "get_doc", description: "Read a handbook document by slug." },
      { name: "list_recent_rfcs", description: "List recently updated RFCs awaiting review." },
    ],
    faviconSvg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">
      <rect width="48" height="48" rx="8" fill="#1e3120"/>
      <path d="M12 14c4-2 8-2 12 1 4-3 8-3 12-1v20c-4-2-8-2-12 1-4-3-8-3-12-1V14Z" stroke="#f5f3ea" stroke-width="2.6" stroke-linejoin="round"/>
      <path d="M24 15v20" stroke="#c88439" stroke-width="2.4" stroke-linecap="round"/>
      <circle cx="32" cy="21" r="2.2" fill="#c88439"/>
    </svg>`,
  },
  {
    name: "canopy-ui",
    displayTitle: "Canopy Design System",
    description: "Interactive token explorer, Fraunces typography specimens, and accessible components.",
    visibility: "internal",
    repoUrl: "https://github.com/vibevarium/canopy-ui",
    iconPath: "/brand/canopy.svg",
    tools: [
      { name: "lookup_token", description: "Inspect a CSS variable and its light/dark oklch contrast." },
      { name: "list_components", description: "List published UI primitives and variants." },
    ],
    faviconSvg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">
      <rect width="48" height="48" rx="8" fill="#f5f1e4"/>
      <rect x="9" y="9" width="13" height="13" fill="#2d5a3b"/>
      <rect x="26" y="9" width="13" height="13" fill="#c88439"/>
      <rect x="9" y="26" width="13" height="13" stroke="#1e3120" stroke-width="2.5"/>
      <circle cx="32.5" cy="32.5" r="6.5" fill="#1e3120"/>
    </svg>`,
  },
  {
    name: "status-pulse",
    displayTitle: "Status Pulse",
    description: "Live uptime monitor, regional edge latency probes, and maintenance windows.",
    visibility: "internal",
    repoUrl: "https://github.com/vibevarium/status-pulse",
    iconPath: "/favicon.svg",
    tools: [
      { name: "get_status", description: "Current platform component health summary." },
      { name: "list_incidents", description: "Recent and active service degradations." },
      { name: "check_latency", description: "Measure p95 latency across edge regions." },
      { name: "schedule_maintenance", description: "Announce an upcoming maintenance window." },
    ],
    faviconSvg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">
      <rect width="48" height="48" rx="8" fill="#0d2622"/>
      <path d="M8 25h7l4-11 6 20 5-13 3 4h7" stroke="#34d399" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="38" cy="12" r="3" fill="#34d399"/>
    </svg>`,
  },
  {
    name: "payroll-ledger",
    displayTitle: "Payroll Ledger",
    description: "Compensation bands, monthly payroll runs, and contractor invoice approvals.",
    visibility: "restricted",
    repoUrl: "https://github.com/vibevarium/payroll-ledger",
    iconPath: "/icons/ledger.svg",
    members: [{ sub: "dev-member", role: "member" }],
    tools: [
      { name: "list_pay_runs", description: "List upcoming and completed payroll batches." },
      { name: "approve_invoice", description: "Approve a pending contractor invoice." },
    ],
    faviconSvg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">
      <rect width="48" height="48" rx="8" fill="#3b2612"/>
      <rect x="11" y="10" width="26" height="28" rx="2" stroke="#f1c27d" stroke-width="2.5"/>
      <path d="M17 18h14M17 24h14M17 30h8" stroke="#f1c27d" stroke-width="2.4" stroke-linecap="round"/>
      <circle cx="31" cy="30" r="3.2" fill="#e09f3e"/>
    </svg>`,
  },
  {
    name: "incident-deck",
    displayTitle: "Incident Deck",
    description: "On-call war rooms, severity triage, and postmortem action item tracking.",
    visibility: "restricted",
    repoUrl: "https://github.com/vibevarium/incident-deck",
    iconPath: "/icons/beacon.svg",
    members: [{ sub: "dev-member", role: "admin" }],
    tools: [
      { name: "declare_incident", description: "Open a new SEV1/SEV2 incident channel and timeline." },
      { name: "list_oncall", description: "Resolve current primary and secondary on-call responders." },
      { name: "append_timeline", description: "Record a timestamped note on an active incident." },
      { name: "draft_postmortem", description: "Compile timeline events into a postmortem draft." },
      { name: "page_responder", description: "Escalate to a responder on duty." },
    ],
    faviconSvg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">
      <rect width="48" height="48" rx="8" fill="#3b1219"/>
      <path d="M24 10 38 35H10L24 10Z" stroke="#fb7185" stroke-width="2.8" stroke-linejoin="round"/>
      <path d="M24 20v7" stroke="#ffe4e6" stroke-width="2.8" stroke-linecap="round"/>
      <circle cx="24" cy="31" r="1.8" fill="#ffe4e6"/>
    </svg>`,
  },
  {
    name: "deal-room",
    displayTitle: "Enterprise Deal Room",
    description: "Contract redlines, security questionnaires, and quarterly renewal forecasts.",
    visibility: "restricted",
    repoUrl: "https://github.com/vibevarium/deal-room",
    iconPath: "/icons/deal-room.svg",
    tools: [
      { name: "search_contracts", description: "Search customer MSAs, DPAs, and order forms." },
      { name: "get_renewal_pipeline", description: "Summarize upcoming enterprise renewals." },
    ],
    faviconSvg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">
      <rect width="48" height="48" rx="8" fill="#18223d"/>
      <path d="M13 19h22v17H13V19Z" stroke="#93c5fd" stroke-width="2.5" stroke-linejoin="round"/>
      <path d="M19 19v-4a5 5 0 0 1 10 0v4" stroke="#93c5fd" stroke-width="2.5" stroke-linecap="round"/>
      <circle cx="24" cy="27.5" r="2.5" fill="#fbbf24"/>
    </svg>`,
  },
  {
    name: "field-notes-pr-42",
    displayTitle: "Field Notes (PR #42)",
    description: "Preview build adding keyboard navigation and dark-mode mermaid diagrams.",
    visibility: "internal",
    repoUrl: "https://github.com/vibevarium/field-notes",
    previewOf: "field-notes",
    previewPr: "42",
    iconPath: "/assets/field-notes.svg",
    tools: [
      { name: "search_docs", description: "Full-text search across engineering RFCs and runbooks." },
    ],
    faviconSvg: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" fill="none">
      <rect width="48" height="48" rx="8" fill="#1e3120"/>
      <path d="M12 14c4-2 8-2 12 1 4-3 8-3 12-1v20c-4-2-8-2-12 1-4-3-8-3-12-1V14Z" stroke="#f5f3ea" stroke-width="2.6" stroke-linejoin="round"/>
      <path d="M24 15v20" stroke="#c88439" stroke-width="2.4" stroke-linecap="round"/>
      <circle cx="36" cy="12" r="5" fill="#c88439"/>
    </svg>`,
  },
];

const escapeAttr = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const makeAppRoutes = (app: SeededShowcaseApp) => {
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>${escapeAttr(app.displayTitle)}</title>
    <meta name="description" content="${escapeAttr(app.description)}" />
    <link rel="icon" type="image/svg+xml" href="/${app.name}${app.iconPath}" />
  </head>
  <body style="font-family: system-ui, sans-serif; padding: 2rem; max-width: 40rem; margin: 0 auto;">
    <h1>${escapeAttr(app.displayTitle)}</h1>
    <p>${escapeAttr(app.description)}</p>
    <p><small>Seeded local-dev showcase app (${escapeAttr(app.name)})</small></p>
  </body>
</html>`;

  const mcpRoute = HttpRouter.use((router) =>
    Effect.gen(function*() {
      const mcpHandler = yield* Layer.effectDiscard(
        Effect.gen(function*() {
          const server = yield* McpServer.McpServer;
          for (const tool of app.tools) {
            yield* server.addTool({
              tool: new McpSchema.Tool({
                name: tool.name,
                description: tool.description,
                inputSchema: { type: "object", properties: {}, additionalProperties: false },
              }),
              annotations: Context.empty(),
              handle: () =>
                Effect.succeed(
                  new McpSchema.CallToolResult({
                    content: [{ type: "text", text: JSON.stringify({ app: app.name, tool: tool.name, ok: true }) }],
                    structuredContent: { app: app.name, tool: tool.name, ok: true },
                  }),
                ),
            });
          }
        }),
      ).pipe(
        Layer.provideMerge(
          McpServer.layerHttp({
            name: app.name,
            version: "0.0.1",
            path: `/${app.name}/mcp`,
            protocols: [PlatformMcpProtocol],
          }),
        ),
        HttpRouter.toHttpEffect,
      );
      yield* router.add("*", `/${app.name}/mcp`, mcpHandler);
    })
  );

  const staticRoutes = HttpRouter.use((router) =>
    Effect.gen(function*() {
      const page = HttpServerResponse.text(html, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
      const icon = HttpServerResponse.text(app.faviconSvg, {
        status: 200,
        headers: { "content-type": "image/svg+xml; charset=utf-8" },
      });
      yield* router.add("GET", `/${app.name}`, page);
      yield* router.add("GET", `/${app.name}${app.iconPath}`, icon);
      if (app.iconPath !== "/favicon.svg") {
        yield* router.add("GET", `/${app.name}/favicon.svg`, icon);
      }
    })
  );

  return Layer.mergeAll(staticRoutes, mcpRoute).pipe(Layer.orDie);
};

export interface DevShowcaseHandle {
  readonly baseUrl: string;
  readonly port: number;
  readonly appBaseUrl: (name: string) => string;
  readonly appMcpUrl: (name: string) => string;
  readonly close: () => Promise<void>;
}

export const startDevShowcase = async (
  apps: ReadonlyArray<SeededShowcaseApp> = SHOWCASE_APPS,
): Promise<DevShowcaseHandle> => {
  const scope = await Effect.runPromise(Scope.make());
  const routeLayers = apps.map(makeAppRoutes);
  const allAppRoutes = routeLayers.reduce(
    (acc, layer) => Layer.merge(acc, layer),
    Layer.empty as Layer.Layer<never, never, HttpRouter.HttpRouter>,
  );
  const serverLayer = Layer.unwrap(
    Effect.map(HttpRouter.toHttpEffect(allAppRoutes), (httpApp) => HttpServer.serve()(httpApp)),
  ).pipe(
    Layer.provideMerge(NodeHttpServer.layer(createServer, { port: 0, host: "127.0.0.1" })),
  );

  const context = await Effect.runPromise(Layer.buildWithScope(serverLayer, scope));
  const httpServer = Context.get(context, HttpServer.HttpServer);
  const baseUrl = HttpServer.formatAddress(httpServer.address).replace(/\/$/, "");
  const port = Number(new URL(baseUrl).port);
  return {
    baseUrl,
    port,
    appBaseUrl: (name) => `${baseUrl}/${name}`,
    appMcpUrl: (name) => `${baseUrl}/${name}/mcp`,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};
