import { Effect, Schema } from "effect";
import { Command, Head, UiSchema } from "effect/ui";
import type { View } from "effect/ui";
import { Html, HtmlHead } from "effect/ui/html";

const Theme = Schema.Literals(["light", "dark"]);

// Vellum (light) / Graphite (dark), persisted. Default: graphite.
const ReadTheme = Command.make("ReadTheme", {}, () =>
  Effect.sync(() => {
    const saved = window.localStorage.getItem("vibevarium-theme");
    return LandingMessage.ReadTheme({
      theme: saved === "light" ? "light" : "dark",
    });
  }),
);

const SaveTheme = Command.make(
  "SaveTheme",
  { args: { theme: Theme } },
  ({ theme }) => Effect.sync(() => window.localStorage.setItem("vibevarium-theme", theme)),
);

const LandingMessage = UiSchema.TaggedEnum({
  ReadTheme: { theme: Theme },
  ClickedThemeToggle: {},
});

const Mark = <Msg>(h: Html.H<Msg>, hero = false) => {
  const stroke = (d: string, width = "3", extra: Record<string, string> = {}) =>
    h.path.attrs({
      d,
      stroke: "currentColor",
      "stroke-width": width,
      "stroke-linecap": "round",
      ...extra,
    });
  const glass = (d: string) =>
    h.path.attrs({
      d,
      ...(hero ? { class: "glass" } : { stroke: "var(--background)" }),
      "stroke-width": "3",
      "stroke-linecap": "round",
    });
  const roots = (side: "left" | "right") =>
    stroke(
      side === "left"
        ? "M44 102c-7 0-12 3-15 9M35 103l-6-4M38 106l-3 7M42 108l-2 6"
        : "M76 102c7 0 12 3 15 9M85 103l6-4M82 106l3 7M78 108l2 6",
      "3",
      { "stroke-linejoin": "round" },
    );

  return h.svg
    .class(hero ? "jar" : "")
    .attrs({ viewBox: "0 0 120 138", fill: "none", "aria-hidden": "true" })
    .children(
      h.rect.attrs({
        x: "27",
        y: "4",
        width: "66",
        height: "14",
        rx: "5",
        fill: "currentColor",
      }),
      h.path.attrs({
        d: "M34 20v6c-7 6-15 10-15 25v50c0 14 10 22 28 22h26c18 0 28-8 28-22V51c0-15-8-19-15-25v-6",
        stroke: "currentColor",
        "stroke-width": "6",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
      glass("M44 31h18M74 31h3"),
      glass("M28 49c-3 4-3 9-3 14M25 68v3"),
      h.path.attrs({
        d: "M54 42l-9 8 9 8M66 42l9 8-9 8",
        stroke: "var(--brand-bracket)",
        "stroke-width": "5.5",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
      stroke("M60 64v14", "4.5"),
      h.path.attrs({
        d: "M60 76c-9 0-17-5-20-13 9 0 17 5 20 13z",
        fill: "currentColor",
      }),
      h.path.attrs({
        d: "M60 76c9 0 17-5 20-13-9 0-17 5-20 13z",
        fill: "currentColor",
      }),
      roots("left"),
      roots("right"),
      stroke("M53 87c0-6 3-9 7-9s7 3 7 9", "4.5"),
      h.path.attrs({ d: "M60 94h12v5c0 10-5 17-12 22z", fill: "currentColor" }),
      h.path.attrs({
        d: "M48 94h24v5c0 10-5 17-12 22-7-5-12-12-12-22v-5z",
        stroke: "currentColor",
        "stroke-width": "4.5",
        "stroke-linejoin": "round",
      }),
      h.path.attrs({
        d: "M65 99l4-3M66 105l3 3",
        ...(hero ? { class: "glass" } : { stroke: "var(--background)" }),
        "stroke-width": "2.4",
        "stroke-linecap": "round",
      }),
    );
};

const Rule = <Msg>(h: Html.H<Msg>) => h.div.class("wrap").children(h.hr.class("botanical"));

const Card = <Msg, C extends View.Children<Msg>>(
  h: Html.H<Msg>,
  taxon: string,
  title: string,
  children: C,
) =>
  h.div.class("card").children(
    h.p.class("taxon").children(taxon),
    h.h3(title),
    h.p(...children),
  );

export const LandingPage = Html.component({
  name: "LandingPage",
  model: Schema.Struct({ theme: Theme }),
  message: LandingMessage,
}).make({
  init: ($) => $.set({ theme: "dark" }).run(ReadTheme.make()),
  update: {
    ReadTheme: ($, { theme }) => $.evolve({ theme }),
    ClickedThemeToggle: ($) => {
      const theme = $.model.theme === "dark" ? "light" : "dark";
      return $.evolve({ theme }).run(Command.asNoop(SaveTheme.make({ theme })));
    },
  },
  head: ({ model }) => [
    Head.title("vibevarium — the self-hostable home for your internal apps"),
    HtmlHead.lang("en"),
    ...(model.theme === "dark" ? [HtmlHead.htmlClass("dark")] : []),
    HtmlHead.meta({
      name: "description",
      content:
        "vibevarium is open-source infrastructure you run yourself: every internal app gets its own repo, deploy, and auth, grown from one control plane. Not a hosted product — your garden, your cloud, your rules.",
    }),
    HtmlHead.meta({ property: "og:title", content: "vibevarium" }),
    HtmlHead.meta({
      property: "og:description",
      content: "your enclosed little garden of apps — grown, not built.",
    }),
    HtmlHead.meta({ property: "og:type", content: "website" }),
    HtmlHead.meta({ property: "og:image", content: "https://vibevarium.com/logo.svg" }),
  ],
  view: (h) =>
    h.div(
      h.header.class("site").children(
        h.div.class("wrap").children(
          h.a.class("lockup").attrs({ href: "/", "aria-label": "vibevarium home" }).children(
            Mark(h),
            h.span.class("word").children("vibevarium"),
          ),
          h.nav.class("site").children(
            h.a
              .class("hide-sm")
              .attr("href", "https://youtu.be/zJ6LSV3MbGc")
              .children("demo"),
            h.a
              .class("hide-sm")
              .attr("href", "https://github.com/aidansunbury/vibevarium/fork")
              .children("fork"),
            h.a
              .class("hide-sm")
              .attr("href", "https://github.com/aidansunbury/vibevarium")
              .children("github"),
            h.button
              .class("theme-toggle")
              .attrs({ id: "theme-toggle", type: "button" })
              .on("click", LandingMessage.ClickedThemeToggle())
              .children("vellum / graphite"),
          ),
        ),
      ),
      h.main(
        h.section.class("hero").children(
          h.div.class("wrap").children(
            Mark(h, true),
            h.p.class("specimen").children("vibevarium · n. — an enclosed little garden of apps"),
            h.h1("grown, ", h.span.class("bracket").children("</>"), " not built."),
            h.p.class("tagline").children("the self-hostable home for your internal apps."),
            h.p.class("lede").children(
              "vibevarium is ",
              h.strong("open-source infrastructure you run yourself"),
              " — not a hosted product. Every internal app gets its own repo, its own isolated edge deploy, and edge-enforced auth, all raised from one control plane in ",
              h.em("your"),
              " cloud. Fork it, point it at your AWS + Cloudflare + GitHub, and grow your own garden. Your jars, your gardener, your rules.",
            ),
            h.div.class("cta-row").children(
              h.a
                .class("btn primary")
                .attr("href", "https://github.com/aidansunbury/vibevarium")
                .children("fork it on github"),
              h.a
                .class("btn ghost")
                .attr("href", "https://github.com/aidansunbury/vibevarium/blob/main/docs/setup.md")
                .children("self-hosting guide"),
              h.a
                .class("btn ghost")
                .attr("href", "https://youtu.be/zJ6LSV3MbGc")
                .children("watch demo"),
            ),
          ),
        ),
        Rule(h),
        h.section.attr("id", "how").children(
          h.div.class("wrap").children(
            h.p.class("plate-label").children("1 — the growth cycle"),
            h.div.class("steps").children(
              h.div.class("step").children(
                h.div.class("no").children("i."),
                h.div(
                  h.h3("Plant a seed"),
                  h.p(
                    "One command — ",
                    h.code("vibevarium control provision my-app"),
                    " — an MCP tool call, or the 3-step scaffold wizard in your control plane. Every app grows from the same standalone seed: an Effect UI SPA + Effect-native Cloudflare Worker + D1 database (+ optional R2) and ",
                    h.code("/mcp"),
                    " endpoint.",
                  ),
                ),
              ),
              h.div.class("step").children(
                h.div.class("no").children("ii."),
                h.div(
                  h.h3("It comes up on its own"),
                  h.p(
                    "GitHub repo, Cloudflare Worker in your Workers for Platforms dispatch namespace, D1 database, GitHub Actions CI/CD with automatic PR previews, OpenTelemetry logs and traces, and automatic MCP tool discovery — all routed behind the wildcard edge access barrier. No YAML, no console spelunking.",
                  ),
                ),
              ),
              h.div.class("step").children(
                h.div.class("no").children("iii."),
                h.div(
                  h.h3("Tend the garden"),
                  h.p(
                    "Browse your app gallery, inspect logs and traces, manage ACLs and Worker secrets, and prune from ",
                    h.code("platform.yourcompany.com"),
                    ". Agents connect to one OAuth 2.1 meta-MCP gateway (",
                    h.code("api.yourcompany.com/mcp"),
                    ") with scoped consent, and humans share the dynamic ",
                    h.code("vibevarium"),
                    " CLI.",
                  ),
                ),
              ),
            ),
          ),
        ),
        Rule(h),
        h.section.attr("id", "anatomy").children(
          h.div.class("wrap").children(
            h.p.class("plate-label").children("2 — anatomy of a grown app"),
            h.div.class("anatomy").children(
              Card(h, "radix · roots", "Its own repo & previews", [
                "Every app is a real GitHub repository from minute one — with GitHub Actions wired for auto-deploys on ",
                h.code("main"),
                " and isolated PR preview environments that post their URL and tear down when the PR closes.",
              ]),
              Card(h, "caulis · stem", "Isolated at the edge", [
                "A Cloudflare Worker (via Workers for Platforms) + D1 database (+ optional R2 bucket) per app on its own subdomain. Apps scale to zero and wake on demand with zero per-app DNS ceremony.",
              ]),
              Card(h, "folium · leaves", "Edge auth & ACLs", [
                "The platform Edge Dispatch Worker enforces OIDC sessions, ",
                h.code("internal"),
                " vs ",
                h.code("restricted"),
                " visibility, custom app RBAC, PATs, and service accounts before a request ever reaches an app Worker or static asset.",
              ]),
              Card(h, "flos · bloom", "One meta-MCP gateway", [
                "An OAuth 2.1-protected MCP endpoint aggregates every app's tools alongside ",
                h.code("control_*"),
                " platform tools — with a consent screen for app scoping and permission caps.",
              ]),
              Card(h, "sucus · sap", "Connections & webhooks", [
                "One validated catalog for per-user OAuth connections (GitHub, Linear, …), proxied company-shared secrets (e.g. AWS Bedrock), and verified inbound webhooks — audited and revocable in one place.",
              ]),
              Card(h, "hortus · garden", "Built-in observability", [
                "Every app automatically receives a write-only HMAC OTLP token and exports structured logs, grouped errors, and traces through the control-plane relay — queryable via GUI, CLI, and MCP with per-app ACLs.",
              ]),
            ),
          ),
        ),
        Rule(h),
        h.section.attr("id", "cli").children(
          h.div.class("wrap").children(
            h.p.class("plate-label").children("3 — from seed to service"),
            h.div.class("terminal").children(
              h.div.class("titlebar").children(h.span("greenhouse — zsh"), h.span("vibevarium cli")),
              h.pre(
                h.span.class("p").children("$"),
                " vibevarium control provision my-fernery\n",
                h.span.class("c").children("App:     my-fernery"),
                "\n",
                h.span.class("c").children("Job ID:  job_01j9x7k2m4"),
                "\n",
                h.span.class("c").children("Status:  queued"),
                "\n",
                h.span.class("c").children("Next:    Poll progress with `vibevarium control job job_01j9x7k2m4`"),
                "\n\n",
                h.span.class("p").children("$"),
                " vibevarium apps\n",
                h.span.class("c").children("APP         STATUS   TOOLS  VISIBILITY  URL"),
                "\n",
                h.span.class("g").children("my-fernery  healthy  4      internal    https://my-fernery.yourcompany.com"),
                "\n",
                h.span.class("g").children("tickets     healthy  6      internal    https://tickets.yourcompany.com"),
                "\n",
                h.span.class("g").children("expenses    healthy  5      restricted  https://expenses.yourcompany.com"),
                "\n\n",
                h.span.class("p").children("$"),
                " vibevarium control logs my-fernery --since 30m\n",
                h.span.class("c").children("2026-04-12T18:04:11Z  info   GET /api/items 200  14ms  trace=4bf92f35…"),
              ),
            ),
          ),
        ),
        Rule(h),
        h.section.attr("id", "principles").children(
          h.div.class("wrap").children(
            h.p.class("plate-label").children("4 — horticultural principles"),
            h.ul.class("principles").children(
              h.li(
                h.strong("Grown, not built."),
                " Apps aren't assembled from parts — they're raised from a seed with the shape already inside. You prune and train; you don't pour concrete.",
              ),
              h.li(
                h.strong("Each world, self-contained."),
                " A vibevarium jar has its own soil, water, and air. Every app has its own repo, Worker, database, and edge-enforced access boundary. Nothing leaks between jars.",
              ),
              h.li(
                h.strong("One gardener, many jars."),
                " The control plane governs every app, ACL, connection, webhook, and trace — and hands agents the same ACL-scoped view over MCP.",
              ),
              h.li(
                h.strong("Agents are first-class gardeners."),
                " The meta-MCP gateway exposes app and platform tools over OAuth 2.1, and the standalone ",
                h.code("vibevarium"),
                " CLI dynamically turns those same MCP schemas into subcommands — no app code bundled.",
              ),
            ),
          ),
        ),
        Rule(h),
        h.section.attr("id", "self-host").children(
          h.div.class("wrap").children(
            h.p.class("plate-label").children("5 — your garden, your ground"),
            h.div.class("anatomy").children(
              Card(h, "not a service", "No signup, no SaaS", [
                "There is no vibevarium cloud and no account to create. The repo ",
                h.em("is"),
                " the product — you fork it, deploy it, and own every byte of state.",
              ]),
              Card(h, "your cloud", "Bring your own infra", [
                "Control plane + Casdoor run on your AWS (ECS Fargate, RDS, CloudFront via Alchemy); apps run on Cloudflare Workers for Platforms; repos live in your GitHub org. Zero-infra local dev boots with ",
                h.code("pnpm dev"),
                ".",
              ]),
              Card(h, "your identity", "Swappable auth", [
                "OIDC-only upstream boundary — ships with self-hosted Casdoor by default, or point the issuer at WorkOS, Keycloak, or your existing SSO. No vendor SDK anywhere; swapping providers is config, not code.",
              ]),
              Card(h, "your data", "Secrets stay home", [
                "Platform and integration secrets live in your AWS Secrets Manager; user OAuth tokens are AES-256-GCM encrypted in your RDS Postgres; per-app Worker secrets live in your Cloudflare account.",
              ]),
              Card(h, "your domain", "One knob re-domains", [
                h.code("VIBEVARIUM_DOMAIN=yourcompany.com"),
                " and everything — ",
                h.code("auth.*"),
                ", ",
                h.code("api.*"),
                ", ",
                h.code("platform.*"),
                ", and wildcard ",
                h.code("*.yourcompany.com"),
                " apps — re-roots to your domain.",
              ]),
              Card(h, "your rules", "Audit & observe everything", [
                "Every proxied integration call writes an audit row in your database, grants revoke immediately, and ACL-gated OpenTelemetry logs and traces let humans and agents debug without raw cloud credentials.",
              ]),
            ),
          ),
        ),
        Rule(h),
        h.section.class("hero").style({ paddingBlock: "3.5rem" }).children(
          h.div.class("wrap").children(
            h.h1.style({ fontSize: "clamp(2rem, 5vw, 3.25rem)" }).children("grow your own."),
            h.p.class("lede").style({ maxWidth: "40rem" }).children(
              "There is no vibevarium cloud to sign up for — the software is the product. Fork the repo, try the zero-infrastructure local stack with ",
              h.code("pnpm dev"),
              ", or bring your own AWS + Cloudflare + GitHub and follow the setup guide from zero to production.",
            ),
            h.div.class("cta-row").children(
              h.a
                .class("btn primary")
                .attr("href", "https://github.com/aidansunbury/vibevarium/blob/main/docs/setup.md")
                .children("read the setup guide"),
              h.a
                .class("btn ghost")
                .attr("href", "https://github.com/aidansunbury/vibevarium/fork")
                .children("fork the repo"),
              h.a
                .class("btn ghost")
                .attr("href", "https://youtu.be/zJ6LSV3MbGc")
                .children("watch demo"),
            ),
          ),
        ),
      ),
      h.footer.class("site").children(
        h.div.class("wrap").children(
          h.span("vibevarium — ", h.em("your enclosed little garden of apps.")),
          h.span.class("links").children(
            h.a.attr("href", "https://youtu.be/zJ6LSV3MbGc").children("demo"),
            h.a.attr("href", "https://github.com/aidansunbury/vibevarium/fork").children("fork"),
            h.a.attr("href", "https://github.com/aidansunbury/vibevarium").children("github"),
          ),
          h.span.class("colophon").children("set in fraunces & source sans · plate № 1 · vellum / graphite"),
        ),
      ),
    ),
});
