import { Effect, Layer } from "effect";
import { Router } from "effect/ui";
import { BrowserHost, BrowserRouter } from "effect/ui/html";
import { Toaster } from "effect/ui/kit";
import { ControlPlaneApi, ControlPlaneAuthBoundary, login, transport } from "./api";
import { ControlPlaneDataLive } from "./data";
import { RootLayout } from "./routes/__root";
import { AppRoute } from "./routes";
import { loadSessionEffect } from "./session";
import "./index.css";

const program = Effect.gen(function* () {
  const session = yield* loadSessionEffect;
  if (session.authOn && session.actor === null) {
    login();
    return;
  }
  const root = document.getElementById("root");
  if (root === null) throw new Error("Missing #root element");
  yield* Layer.launch(
    BrowserHost.mount(
      RootLayout,
      Effect.map(Router.props(AppRoute), (props) => ({ ...props, session })),
      root,
    ).pipe(
      Layer.provide(BrowserRouter.layer({ routes: AppRoute })),
      Layer.provide(ControlPlaneDataLive),
      Layer.provide(ControlPlaneAuthBoundary.layer),
      Layer.provide(Toaster.layer),
    ),
  );
}).pipe(
  Effect.provide(ControlPlaneApi.layer.pipe(Layer.provide(transport))),
);

Effect.runFork(program);
