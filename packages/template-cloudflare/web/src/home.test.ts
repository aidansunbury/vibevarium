import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { HomePage } from "./routes/index";

describe("Effect UI app home", () => {
  it.effect("shows auth-off mode without a login control", () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(HomePage, {
        session: { authEnabled: false, actor: null },
      });
      scene.expect(Locator.text("App is running")).toExist()
        .expect(Locator.text("auth off")).toExist()
        .expect(HtmlLocator.role("button", { name: "Log out" })).toBeAbsent();
    }));

  it.effect("shows the cookie-backed actor and logout control", () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(HomePage, {
        session: { authEnabled: true, actor: { sub: "user-1", name: "Ada" } },
      });
      scene.expect(Locator.text("Signed in as Ada (user-1).")).toExist()
        .expect(HtmlLocator.role("button", { name: "Log out" })).toExist();
    }));

  it.effect("shows an access-denied message when forbidden", () =>
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(HomePage, {
        session: { authEnabled: true, actor: { sub: "user-2", name: "Bob" }, forbidden: true },
      });
      scene.expect(Locator.text("Access denied")).toExist()
        .expect(Locator.text("Signed in as Bob (user-2).")).toExist()
        .expect(HtmlLocator.role("button", { name: "Log out" })).toExist();
    }));
});
