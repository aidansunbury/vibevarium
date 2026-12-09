import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import AppWorker, { Database } from "./src/server/worker.ts";

export default Alchemy.Stack(
  process.env.STACK_NAME ?? "VibevariumApp",
  {
    providers: Cloudflare.providers(),
    // Local file state: per-app stacks keep their state with the deployment
    // (or persisted by the control plane across GitHub Actions deploys), so
    // app deploys need only Workers/D1 perms, not account R2.
    state: Alchemy.localState(),
  },
  Effect.gen(function*() {
    const worker = yield* AppWorker;
    const database = yield* Database;
    return {
      workerName: worker.workerName,
      url: process.env.CLOUDFLARE_DISPATCH_NAMESPACE && process.env.APP_HOSTNAME
        ? `https://${process.env.APP_HOSTNAME}`
        : worker.url.as<string>(),
      databaseId: database.databaseId,
      databaseName: database.databaseName,
    };
  }),
);
