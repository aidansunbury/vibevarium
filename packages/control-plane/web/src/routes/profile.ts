import { Schema } from "effect";
import { Html } from "effect/ui/html";
import { DeveloperAccounts } from "../components/connections/developer-accounts";
import { OAuthConnections } from "../components/connections/oauth-connections";
import { AuthorizedMcpClientsCard, PersonalTokensCard } from "../components/profile-credentials";
import { Session } from "../routes";
import { Badge } from "@vibevarium/ui/components/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@vibevarium/ui/components/card";

export const ProfilePage = Html.component({
  name: "ProfilePage",
  props: Schema.Struct({ session: Session }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const { session } = h.props;
    const actor = session.actor;
    return h.div.class("flex flex-col gap-6").children(
      Card(h).children(
        CardHeader(h).children(
          CardTitle(h).children("Profile"),
          CardDescription(h).children("Your platform identity, developer handles, and personal OAuth connections."),
        ),
        CardContent(h).children(
          actor === null
            ? h.p.class("text-sm text-muted-foreground").children("Sign in with OIDC to manage your profile settings.")
            : h.div.class("flex flex-wrap items-center gap-3 text-sm").children(
                h.span.class("flex size-9 items-center justify-center rounded-full bg-primary text-sm font-medium text-primary-foreground")
                  .children((actor.name ?? actor.sub).slice(0, 1).toUpperCase()),
                h.div.class("flex flex-col").children(
                  h.span.class("font-medium text-foreground").children(actor.name ?? actor.sub),
                  h.span.class("font-mono text-xs text-muted-foreground").children(actor.sub),
                ),
                session.isSuperadmin && Badge(h, { variant: "default" }).children("Super admin"),
              ),
        ),
      ),
      DeveloperAccounts(h, { props: { session } }),
      PersonalTokensCard(h, { props: { signedIn: actor !== null } }),
      AuthorizedMcpClientsCard(h, { props: { signedIn: actor !== null } }),
      OAuthConnections(h, {}),
    );
  },
});
