import { Effect, Schema } from "effect";
import { Command, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { Badge } from "@vibevarium/ui/components/badge";
import { Button } from "@vibevarium/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";
import { Logo } from "@vibevarium/ui/components/logo";
import { Shell, ShellBody, ShellHeader, ShellHeaderActions, ShellHeaderTitle } from "@vibevarium/ui/layout/shell";
import { Session } from "../../shared/session.ts";
import { redirectToLogout } from "../session.ts";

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
    const { authEnabled, actor } = h.props.session;
    const displayName = actor?.name ?? actor?.sub;
    return Shell(h).children(
      ShellHeader(h).children(
        ShellHeaderTitle(h).children(
          Logo(h, { className: "size-5" }),
          h.span.class("font-semibold").style({ fontFamily: "var(--font-display)" }).children("Vibevarium App"),
        ),
        ShellHeaderActions(h).children(
          !authEnabled && Badge(h, { variant: "secondary" }).children("local dev"),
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
        children: [Card(h).children(
          CardHeader(h).children(
            CardTitle(h).children("App is running"),
            CardDescription(h).children(
              "Wired up with Cloudflare Workers, a D1 database, edge authentication, and MCP.",
            ),
          ),
          CardContent(h, { className: "text-sm text-muted-foreground" }).children(
            authEnabled && actor !== null
              ? `Signed in as ${displayName} (${actor.sub}).`
              : "Start editing src/server/routes.ts, src/server/mcp.ts, and src/web/pages/home.ts to build your app.",
          ),
        )],
      }),
    );
  },
});
