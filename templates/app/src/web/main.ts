import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { HomePage } from "./pages/home.ts";
import { loadSessionEffect } from "./session.ts";
import "./app.css";

const program = Effect.gen(function*() {
  const session = yield* loadSessionEffect;
  const root = document.getElementById("root");
  if (root === null) throw new Error("Missing #root element");
  yield* Layer.launch(BrowserHost.mount(HomePage, { session }, root));
});

Effect.runPromise(program).catch((error: unknown) => {
  console.error("Could not start the application", error);
});
