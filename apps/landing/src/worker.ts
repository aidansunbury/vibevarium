import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Effect from "effect/Effect";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/**
 * The vibevarium.com landing page — an Effect UI app, prerendered at build
 * time and served from a Cloudflare Worker's asset layer at the apex + www
 * hostnames. The worker only carries the built assets + domain.
 *
 * Env:
 *   APP_HOSTNAME       — public hostname (default vibevarium.com)
 *   CLOUDFLARE_ZONE_ID — Cloudflare zone ID for the hostname (required when deploying with a custom domain)
 */
const zoneId = process.env.CLOUDFLARE_ZONE_ID?.trim();

export default class LandingWorker extends Cloudflare.Worker<LandingWorker>()(
  "LandingWorker",
  {
    name: process.env.WORKER_NAME ?? "vibevarium-landing",
    main: import.meta.url,
    domain: zoneId
      ? {
          name: process.env.APP_HOSTNAME ?? "vibevarium.com",
          zoneId,
        }
      : null,
    assets: {
      directory: "./dist",
    },
  },
  Effect.gen(function* () {
    return {
      fetch: Effect.succeed(HttpServerResponse.text("Not found", { status: 404 })),
    };
  }),
) {}
