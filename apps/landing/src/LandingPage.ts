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
              " — not a hosted product. Every internal app gets its own repo, its own deploy, its own auth, all raised from one control plane in ",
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
                    h.code("vibevarium grow my-app"),
                    " — or one click in the control plane. Every app starts from the same seed: an Effect UI frontend + typed Effect backend, so the contract never varies, only the starting shape.",
                  ),
                ),
              ),
              h.div.class("step").children(
                h.div.class("no").children("ii."),
                h.div(
                  h.h3("It comes up on its own"),
                  h.p(
                    "GitHub repo, Cloudflare Worker + D1 database, custom domain, and a registered OIDC auth client — scaffolded in minutes, discovered by the platform automatically. No YAML, no console spelunking.",
                  ),
                ),
              ),
              h.div.class("step").children(
                h.div.class("no").children("iii."),
                h.div(
                  h.h3("Tend the garden"),
                  h.p(
                    "Provision, inspect, and prune from ",
                    h.code("platform.vibevarium.com"),
                    ". One platform token opens the gateway and every app; per-app grants revoke cleanly. Humans and agents share the same ",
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
              Card(h, "radix · roots", "Its own repo", [
                "Every app is a real GitHub repository from minute one — history, CI, and collaborators included. Fork the shape, keep the contract.",
              ]),
              Card(h, "caulis · stem", "Its own deploy", [
                "A Cloudflare Worker + D1 database per app, on its own hostname. Apps scale to zero and wake on demand; no shared blast radius.",
              ]),
              Card(h, "folium · leaves", "Its own auth", [
                "An OIDC client registered at deploy time. One platform token opens every app — with per-app grants you can revoke in the control plane.",
              ]),
              Card(h, "flos · bloom", "One gateway", [
                "The meta-MCP aggregates every app's tools into a single gateway, so agents see one interface while each app stays self-contained.",
              ]),
              Card(h, "sucus · sap", "Connections", [
                "Connect a provider once; per-app tokens are vended through a unified credential proxy, and revoking cascades. The plumbing stays out of your code.",
              ]),
              Card(h, "hortus · garden", "One control plane", [
                "The gardener at ",
                h.a.attr("href", "https://platform.vibevarium.com").children("platform.vibevarium.com"),
                ": provision, inspect, prune — a field guide to everything growing.",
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
                " vibevarium grow my-fernery\n",
                h.span.class("c").children("# repo        github.com/you/my-fernery          ✓ grown"),
                "\n",
                h.span.class("c").children("# deploy      my-fernery.vibevarium.com          ✓ live"),
                "\n",
                h.span.class("c").children("# database    d1://my-fernery-data               ✓ migrated"),
                "\n",
                h.span.class("c").children("# auth        oidc client registered             ✓ sealed"),
                "\n\n",
                h.span.class("p").children("$"),
                " vibevarium ls\n",
                h.span.class("g").children("my-fernery    healthy    3d    my-fernery.vibevarium.com"),
                "\n",
                h.span.class("g").children("tickets       healthy   12d    tickets.vibevarium.com"),
                "\n",
                h.span.class("g").children("expenses      healthy   21d    expenses.vibevarium.com"),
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
                " A vibevarium jar has its own soil, water, and air. An app has its own repo, deploy, and auth. Nothing leaks between jars.",
              ),
              h.li(
                h.strong("One gardener, many jars."),
                " The control plane sees every app, every token, every connection — and the meta-MCP hands agents the same view.",
              ),
              h.li(
                h.strong("Agents are first-class gardeners."),
                " The CLI composes app CLIs and MCP tool schemas so humans and agents tend the garden through one interface.",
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
                "The control plane runs on your AWS (ECS Fargate + RDS, one ",
                h.code("alchemy deploy"),
                "); apps deploy to your Cloudflare; repos live in your GitHub org. Nothing phones home.",
              ]),
              Card(h, "your identity", "Swappable auth", [
                "OIDC-only boundary — point the issuer at WorkOS, Casdoor, Keycloak, or your existing SSO. No vendor SDK anywhere; swapping providers is config, not code.",
              ]),
              Card(h, "your data", "Secrets stay home", [
                "OAuth tokens and API keys live in your AWS Secrets Manager, encrypted at rest. The control plane reads them at boot; they never leave your account.",
              ]),
              Card(h, "your domain", "One knob re-domains", [
                h.code("VIBEVARIUM_DOMAIN=yourcompany.com"),
                " and everything — auth, control plane, every app hostname — re-roots to your domain.",
              ]),
              Card(h, "your rules", "Audit everything", [
                "Every proxied API call writes an audit row in your database. Grants revoke in one place and the next call fails — because the control plane is yours.",
              ]),
            ),
          ),
        ),
        Rule(h),
        h.section.class("hero").style({ paddingBlock: "3.5rem" }).children(
          h.div.class("wrap").children(
            h.h1.style({ fontSize: "clamp(2rem, 5vw, 3.25rem)" }).children("grow your own."),
            h.p.class("lede").style({ maxWidth: "40rem" }).children(
              "There is no vibevarium cloud to sign up for — the software is the product. Fork the repo, bring your own AWS + Cloudflare + GitHub, and raise a garden of your own. The greenhouse you're standing in is one self-hosted instance; the setup guide gets you from zero to yours.",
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
            ),
          ),
        ),
      ),
      h.footer.class("site").children(
        h.div.class("wrap").children(
          h.span("vibevarium — ", h.em("your enclosed little garden of apps.")),
          h.span.class("links").children(
            h.a.attr("href", "https://github.com/aidansunbury/vibevarium/fork").children("fork"),
            h.a.attr("href", "https://github.com/aidansunbury/vibevarium").children("github"),
          ),
          h.span.class("colophon").children("set in fraunces & source sans · plate № 1 · vellum / graphite"),
        ),
      ),
    ),
});
