import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fetchDevToken } from "@vibevarium/auth";
import { startDevIssuer } from "@vibevarium/dev-issuer";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Scope from "effect/Scope";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SHOWCASE_APPS, startDevShowcase } from "../../scripts/dev-showcase.ts";
import { startControlPlane } from "../server.ts";
import { decodeDataUriIcon, parseHtmlMetadata, scrapeSiteMetadata } from "./metadata.ts";

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" fill="#1e3120"/></svg>`;
// Minimal valid 1x1 PNG
const SAMPLE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

describe("app metadata & favicon scraper", () => {
  describe("parseHtmlMetadata", () => {
    it("extracts title, description, and ranks SVG above PNG and ICO icons", () => {
      const html = `<!doctype html>
      <html>
        <head>
          <title>  Field Notes &amp; Docs  </title>
          <meta name="description" content="Internal engineering handbook &amp; guides." />
          <link rel="shortcut icon" href="/legacy.ico" />
          <link rel="icon" type="image/png" sizes="32x32" href="/icon-32.png" />
          <link rel="icon" type="image/png" sizes="192x192" href="/assets/icon-192.png" />
          <link rel="icon" type="image/svg+xml" href="/brand/mark.svg" />
        </head>
        <body>Hello</body>
      </html>`;

      const parsed = parseHtmlMetadata(html, "https://docs.vibevarium.test/");
      expect(parsed.displayTitle).toBe("Field Notes & Docs");
      expect(parsed.description).toBe("Internal engineering handbook & guides.");
      expect(parsed.iconCandidates.map((c) => c.url)).toEqual([
        "https://docs.vibevarium.test/brand/mark.svg",
        "https://docs.vibevarium.test/assets/icon-192.png",
        "https://docs.vibevarium.test/icon-32.png",
        "https://docs.vibevarium.test/legacy.ico",
        "https://docs.vibevarium.test/favicon.svg",
        "https://docs.vibevarium.test/favicon.ico",
      ]);
    });

    it("falls back to og:description when meta description is missing", () => {
      const html = `<head><title>Atlas</title><meta property="og:description" content="Org directory"></head>`;
      const parsed = parseHtmlMetadata(html, "https://atlas.test");
      expect(parsed.displayTitle).toBe("Atlas");
      expect(parsed.description).toBe("Org directory");
    });

    it("decodes inline data:image/svg+xml favicons", () => {
      const dataUri = `data:image/svg+xml;utf8,${encodeURIComponent(SAMPLE_SVG)}`;
      const icon = decodeDataUriIcon(dataUri);
      expect(icon).not.toBeNull();
      expect(icon?.contentType).toBe("image/svg+xml");
      expect(Buffer.from(icon!.data, "base64").toString("utf8")).toBe(SAMPLE_SVG);
    });
  });

  describe("scrapeSiteMetadata (HTTP integration)", () => {
    let server: Server;
    let baseUrl: string;

    beforeAll(async () => {
      server = createServer((req, res) => {
        const url = req.url ?? "/";
        if (url === "/svg-app") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<head><title>Canopy Design</title><meta name="description" content="Tokens and UI components"><link rel="icon" type="image/svg+xml" href="/assets/canopy.svg"></head>`);
          return;
        }
        if (url === "/assets/canopy.svg") {
          res.writeHead(200, { "content-type": "image/svg+xml" });
          res.end(SAMPLE_SVG);
          return;
        }
        if (url === "/protected-app" || url === "/protected-icon.svg" || url === "/favicon.svg") {
          if (req.headers.authorization !== "Bearer discovery-token") {
            res.writeHead(302, { location: "/sso-login" });
            res.end();
            return;
          }
          if (url === "/protected-icon.svg" || url === "/favicon.svg") {
            res.writeHead(200, { "content-type": "image/svg+xml" });
            res.end(SAMPLE_SVG);
            return;
          }
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<head><title>Folio</title><meta name="description" content="Shared artifacts"><link rel="icon" type="image/svg+xml" href="/protected-icon.svg"></head>`);
          return;
        }
        if (url === "/sso-login") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<head><title>vibevarium</title><meta name="description" content="vibevarium"><link rel="icon" type="image/png" href="/sso-icon.png"></head>`);
          return;
        }
        if (url === "/sso-icon.png") {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(SAMPLE_PNG);
          return;
        }
        if (url === "/spa-trap") {
          // Simulates Cloudflare Workers Assets notFoundHandling: "single-page-application"
          // where missing /favicon.svg returns 200 text/html, while /icon.png is real.
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><head><title>SPA App</title><link rel="icon" href="/missing.svg"><link rel="icon" type="image/png" href="/real.png"></head></html>`);
          return;
        }
        if (url === "/missing.svg") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end("<!doctype html><html><body>SPA fallback</body></html>");
          return;
        }
        if (url === "/real.png") {
          res.writeHead(200, { "content-type": "image/png" });
          res.end(SAMPLE_PNG);
          return;
        }
        res.writeHead(404);
        res.end("not found");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address() as AddressInfo;
      baseUrl = `http://127.0.0.1:${port}`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    });

    it("scrapes title, description, and SVG favicon bytes", async () => {
      const result = await Effect.runPromise(
        scrapeSiteMetadata({ siteUrl: `${baseUrl}/svg-app`, timeoutMs: 3_000 }).pipe(
          Effect.provide(FetchHttpClient.layer),
        ),
      );
      expect(result.displayTitle).toBe("Canopy Design");
      expect(result.description).toBe("Tokens and UI components");
      expect(result.icon?.contentType).toBe("image/svg+xml");
      expect(result.icon?.sourceUrl).toBe(`${baseUrl}/assets/canopy.svg`);
      expect(result.icon?.hash).toMatch(/^[0-9a-f]{12}$/);
      expect(Buffer.from(result.icon!.data, "base64").toString("utf8")).toBe(SAMPLE_SVG);
    });

    it("uses discovery credentials for app HTML and icons without scraping an SSO redirect", async () => {
      const authenticated = await Effect.runPromise(
        scrapeSiteMetadata({
          siteUrl: `${baseUrl}/protected-app`,
          timeoutMs: 3_000,
          headers: { authorization: "Bearer discovery-token" },
        }).pipe(Effect.provide(FetchHttpClient.layer)),
      );
      expect(authenticated.displayTitle).toBe("Folio");
      expect(authenticated.description).toBe("Shared artifacts");
      expect(authenticated.icon?.sourceUrl).toBe(`${baseUrl}/protected-icon.svg`);

      const anonymous = await Effect.runPromise(
        scrapeSiteMetadata({ siteUrl: `${baseUrl}/protected-app`, timeoutMs: 3_000 }).pipe(
          Effect.provide(FetchHttpClient.layer),
        ),
      );
      expect(anonymous.displayTitle).toBeNull();
      expect(anonymous.description).toBeNull();
      expect(anonymous.icon).toBeNull();
    });

    it("rejects 200 text/html SPA fallback responses and falls through to the next real image", async () => {
      const result = await Effect.runPromise(
        scrapeSiteMetadata({ siteUrl: `${baseUrl}/spa-trap`, timeoutMs: 3_000 }).pipe(
          Effect.provide(FetchHttpClient.layer),
        ),
      );
      expect(result.displayTitle).toBe("SPA App");
      expect(result.icon?.contentType).toBe("image/png");
      expect(result.icon?.sourceUrl).toBe(`${baseUrl}/real.png`);
    });
  });

  describe("control plane end-to-end discovery, visibility enrichment, and /apps/:name/icon", () => {
    const AUDIENCE = "https://mcp.vibevarium.test";
    const previousSuperadmins = process.env.VIBEVARIUM_SUPERADMINS;
    let issuer: Awaited<ReturnType<typeof startDevIssuer>>;
    let showcase: Awaited<ReturnType<typeof startDevShowcase>>;
    let controlPlane: { url: string };
    let scope: Scope.Closeable;
    let adminToken: string;
    let outsiderToken: string;

    beforeAll(async () => {
      process.env.VIBEVARIUM_SUPERADMINS = "admin-1";
      issuer = await startDevIssuer({ audiences: [AUDIENCE] });
      showcase = await startDevShowcase(SHOWCASE_APPS.slice(0, 4));
      scope = await Effect.runPromise(Scope.make());

      controlPlane = await Effect.runPromise(
        Effect.provideService(
          startControlPlane({
            port: 0,
            host: "127.0.0.1",
            discoveryIntervalMs: 0,
            oidc: { issuer: issuer.issuer, audience: AUDIENCE },
          }),
          Scope.Scope,
          scope,
        ),
      );

      adminToken = (
        await Effect.runPromise(fetchDevToken({ issuer: issuer.issuer, sub: "admin-1", audience: AUDIENCE, name: "Admin" }))
      ).access_token;
      outsiderToken = (
        await Effect.runPromise(fetchDevToken({ issuer: issuer.issuer, sub: "outsider-1", audience: AUDIENCE, name: "Outsider" }))
      ).access_token;

      const authHeaders = {
        "content-type": "application/json",
        authorization: `Bearer ${adminToken}`,
      };

      const publicDemo = SHOWCASE_APPS[0]!; // field-notes (internal)
      const privateDemo = SHOWCASE_APPS[3]!; // payroll-ledger (restricted)

      for (const demo of [publicDemo, privateDemo]) {
        const reg = await fetch(`${controlPlane.url}/apps`, {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({ name: demo.name, url: showcase.appMcpUrl(demo.name), repoUrl: demo.repoUrl }),
        });
        expect(reg.status).toBe(201);
      }

      const restrict = await fetch(`${controlPlane.url}/apps/${privateDemo.name}/acl/visibility`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ visibility: "restricted" }),
      });
      expect(restrict.status).toBe(200);

      const discover = await fetch(`${controlPlane.url}/discover`, {
        method: "POST",
        headers: authHeaders,
      });
      expect(discover.status).toBe(200);
    }, 30_000);

    afterAll(async () => {
      if (previousSuperadmins === undefined) {
        delete process.env.VIBEVARIUM_SUPERADMINS;
      } else {
        process.env.VIBEVARIUM_SUPERADMINS = previousSuperadmins;
      }
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await showcase.close();
      await issuer.close();
    });

    it("returns visibility, scraped metadata, toolCount, and safe iconUrl without raw iconData", async () => {
      const res = await fetch(`${controlPlane.url}/apps`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        apps: Array<Record<string, unknown>>;
      };

      const fieldNotes = body.apps.find((a) => a.name === "field-notes");
      const payroll = body.apps.find((a) => a.name === "payroll-ledger");

      expect(fieldNotes).toMatchObject({
        name: "field-notes",
        status: "up",
        visibility: "internal",
        displayTitle: "Field Notes",
        toolCount: 3,
      });
      expect(fieldNotes?.iconData).toBeUndefined();
      expect(typeof fieldNotes?.iconUrl).toBe("string");
      expect(String(fieldNotes?.iconUrl)).toMatch(/^\/apps\/field-notes\/icon\?v=[0-9a-f]{12}$/);

      expect(payroll).toMatchObject({
        name: "payroll-ledger",
        status: "up",
        visibility: "restricted",
        displayTitle: "Payroll Ledger",
        toolCount: 2,
      });
      expect(payroll?.iconData).toBeUndefined();

      // Fetch the cached icon with safe headers + ETag 304 check
      const iconRes = await fetch(`${controlPlane.url}${String(fieldNotes?.iconUrl)}`, {
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(iconRes.status).toBe(200);
      expect(iconRes.headers.get("content-type")).toBe("image/svg+xml");
      expect(iconRes.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(iconRes.headers.get("x-content-type-options")).toBe("nosniff");
      const etag = iconRes.headers.get("etag");
      expect(etag).toBeTruthy();
      expect(await iconRes.text()).toContain("<svg");

      const cachedRes = await fetch(`${controlPlane.url}${String(fieldNotes?.iconUrl)}`, {
        headers: { authorization: `Bearer ${adminToken}`, "if-none-match": etag! },
      });
      expect(cachedRes.status).toBe(304);

      // ACL enforcement: outsider cannot fetch private app's icon
      const outsiderPublic = await fetch(`${controlPlane.url}${String(fieldNotes?.iconUrl)}`, {
        headers: { authorization: `Bearer ${outsiderToken}` },
      });
      expect(outsiderPublic.status).toBe(200);

      const outsiderPrivate = await fetch(`${controlPlane.url}${String(payroll?.iconUrl)}`, {
        headers: { authorization: `Bearer ${outsiderToken}` },
      });
      expect(outsiderPrivate.status).toBe(404);
    });
  });
});
