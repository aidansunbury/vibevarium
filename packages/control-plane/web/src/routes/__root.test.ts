import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { HtmlServer } from "effect/ui/html";
import { ControlPlaneApi, ControlPlaneAuthBoundary, transport } from "../api";
import { ControlPlaneDataLive } from "../data";
import { AppRoute } from "../routes";
import { RootLayout } from "./__root";

const testLayer = Layer.mergeAll(
  ControlPlaneDataLive,
  ControlPlaneAuthBoundary.layer,
  Router.memory({ routes: AppRoute, url: "/missing" }),
).pipe(
  Layer.provideMerge(ControlPlaneApi.layer.pipe(Layer.provide(transport))),
);

describe("RootLayout toast viewport", () => {
  it.effect("anchors the popover toast viewport to the bottom-right and resets UA popover box styles", () =>
    Effect.gen(function* () {
      const { html } = yield* HtmlServer.renderToHtml(RootLayout, {
        route: AppRoute.NotFound({ params: { "*": "missing" }, search: {} }),
        session: { authOn: false, actor: null, isSuperadmin: false },
      });

      const viewportMatch = html.match(/<div\b[^>]*role="region"[^>]*aria-label="Notifications"[^>]*>/);
      expect(viewportMatch).not.toBeNull();
      const viewportTag = viewportMatch![0];

      expect(viewportTag).toContain('popover="manual"');
      expect(viewportTag).toContain('style="inset:auto 1rem 1rem auto"');
      expect(viewportTag).toContain("top-auto");
      expect(viewportTag).toContain("left-auto");
      expect(viewportTag).toContain("right-4");
      expect(viewportTag).toContain("bottom-4");
      expect(viewportTag).toContain("bg-transparent");
      expect(viewportTag).toContain("border-0");
      expect(viewportTag).toContain("overflow-visible");
    }).pipe(Effect.provide(testLayer)));
});
