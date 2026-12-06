import { Effect } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { HtmlServer } from "effect/ui/html";
import { document } from "virtual:effect/ui/document";
import { LandingPage } from "./LandingPage.ts";

export default HttpRouter.add(
  "GET",
  "/",
  Effect.map(HtmlServer.renderToHtml(LandingPage, {}, { static: true }), (page) =>
    HttpServerResponse.html(document(page))),
);

export const prerender = ["/"];
