import { Effect, Layer } from "effect";
import { HtmlHydrate } from "effect/ui/html";
import { LandingPage } from "./LandingPage.ts";

const Main = Layer.suspend(() => {
  const state: Parameters<typeof HtmlHydrate.hydrate>[3] = JSON.parse(
    document.getElementById("state")!.textContent!,
  );
  return HtmlHydrate.hydrate(LandingPage, {}, document.getElementById("app")!, state);
});

Effect.runFork(Layer.launch(Main));
