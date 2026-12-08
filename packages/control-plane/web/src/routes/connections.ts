import { Schema } from "effect";
import { Html } from "effect/ui/html";
import { OAuthProvidersCatalog } from "../components/connections/oauth-connections";
import { ProxiedSecrets } from "../components/connections/proxied-secrets";
import { Webhooks } from "../components/connections/webhooks";
import { Session } from "../routes";

export const ConnectionsPage = Html.component({
  name: "ConnectionsPage",
  props: Schema.Struct({ session: Session }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    h.div.class("flex flex-col gap-6").children(
      OAuthProvidersCatalog(h, {}),
      ProxiedSecrets(h, {}),
      Webhooks(h, {}),
    ),
});
