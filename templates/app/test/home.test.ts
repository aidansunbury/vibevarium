import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { HomePage } from "../src/web/pages/home.ts";

describe("Effect UI app home", () => {
  it.effect("shows local dev mode without a logout control", () =>
    Effect.gen(function*() {
      const scene = yield* HtmlScene.make(HomePage, {
        session: { authEnabled: false, actor: null },
      });
      scene.expect(Locator.text("App is running")).toExist()
        .expect(Locator.text("local dev")).toExist()
        .expect(HtmlLocator.role("button", { name: "Log out" })).toBeAbsent();
    }));

  it.effect("shows the edge-verified actor and logout control", () =>
    Effect.gen(function*() {
      const scene = yield* HtmlScene.make(HomePage, {
        session: { authEnabled: true, actor: { sub: "user-1", name: "Ada" } },
      });
      scene.expect(Locator.text("Signed in as Ada (user-1).")).toExist()
        .expect(HtmlLocator.role("button", { name: "Log out" })).toExist();
    }));
});
