import { Effect, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Shell, ShellBody, ShellHeader, ShellHeaderActions, ShellHeaderTitle } from "@vibevarium/ui/layout/shell";
import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Logo } from "@vibevarium/ui/components/logo";
import { redirectToLogout } from "../client";

export const Session = Schema.Struct({
  authEnabled: Schema.Boolean,
  actor: Schema.NullOr(Schema.Struct({ sub: Schema.String, name: Schema.optional(Schema.String) })),
  forbidden: Schema.optional(Schema.Boolean),
});
export type Session = typeof Session.Type;

const HomeMessage = UiSchema.TaggedEnum({ ClickedLogout: {} });
const Logout = Command.make("vibevarium-app/Logout", {}, () =>
  Effect.sync(() => redirectToLogout()));

export const HomePage = Html.component({
  name: "VibevariumAppHome",
  props: Schema.Struct({ session: Session }),
  model: Schema.Null,
  message: HomeMessage,
}).make({
  init: () => null,
  update: { ClickedLogout: ($) => $.run(Logout.make({}).pipe(Command.asNoop)) },
  view: (h) => {
    const { authEnabled, actor, forbidden } = h.props.session;
    const displayName = actor?.name ?? actor?.sub;
    return Shell(h).children(
      ShellHeader(h).children(
        ShellHeaderTitle(h).children(
          Logo(h, { className: "size-5" }),
          h.span.class("font-semibold").style({ fontFamily: "var(--font-display)" }).children("Vibevarium App"),
        ),
        ShellHeaderActions(h).children(
          !authEnabled && Badge(h, { variant: "secondary" }).children("auth off"),
          authEnabled && actor !== null && h.div.class("flex items-center gap-2").children(
            h.span.class("hidden text-sm text-muted-foreground sm:inline").children(displayName ?? actor.sub),
            Button(h, {
              variant: "outline",
              size: "sm",
              onPress: HomeMessage.ClickedLogout(),
            }).children("Log out"),
          ),
        ),
      ),
      ShellBody(h, {
        className: "max-w-3xl",
        children: [forbidden === true
          ? Card(h).children(
              CardHeader(h).children(
                CardTitle(h).children("Access denied"),
                CardDescription(h).children(
                  "This app is restricted. Ask an app admin to add you as a member.",
                ),
              ),
              CardContent(h, { className: "text-sm text-muted-foreground" }).children(
                actor !== null
                  ? `Signed in as ${displayName} (${actor.sub}).`
                  : "Your account does not have permission to view this app.",
              ),
            )
          : Card(h).children(
              CardHeader(h).children(
                CardTitle(h).children("App is running"),
                CardDescription(h).children(
                  "This placeholder app is wired up with Cloudflare Workers, a D1 database, OIDC authentication, and MCP.",
                ),
              ),
              CardContent(h, { className: "text-sm text-muted-foreground" }).children(
                authEnabled && actor !== null
                  ? `Signed in as ${displayName} (${actor.sub}).`
                  : "Start editing src/AppWorker.ts and web/src/routes/index.ts to build your app.",
              ),
            )],
      }),
    );
  },
});
