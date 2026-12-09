import * as AWS from "@alchemy.run/aws";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { fileURLToPath } from "node:url";
import EdgeGatewayWorker, { AppsDispatchNamespace } from "@vibevarium/edge-gateway/worker";
import { EcsInfra } from "./ecs.ts";

// ECS Fargate stack for the Vibevarium auth server + control plane.
//
// Required env vars:
//   VIBEVARIUM_DOMAIN            — root domain (legacy alias: TERRARIUM_DOMAIN)
//   CLOUDFLARE_ACCOUNT_ID        — Cloudflare account ID
//   CLOUDFLARE_ZONE_ID           — Cloudflare zone ID for the root domain
//   CLOUDFLARE_WORKERS_SUBDOMAIN — Cloudflare workers.dev subdomain
//   GITHUB_ORG                   — GitHub organization for provisioned app repos
//   GITHUB_APP_INSTALLATION_ID   — GitHub App installation ID for the org
//   ACM_CERTIFICATE_ARN          — ACM cert covering api.<domain> + auth.<domain>
//   CASDOOR_ADMIN_PASSWORD_ARN   — full SM ARN of the casdoor admin password secret
//   CLOUDFLARE_API_TOKEN_ARN     — full SM ARN of the Cloudflare API token secret
//   SECRETS_POLICY_ARN           — IAM managed policy ARN for Secrets Manager access
//   AWS_REGION                   — AWS region (default us-east-1)
//
// Optional env vars:
//   CLOUDFLARE_DISPATCH_NAMESPACE — WfP dispatch namespace (default vibevarium-apps)
//   SECRETS_PREFIX                — Secrets Manager prefix (default /vibevarium/prod/)

const requireEnv = (name: string, fallbackName?: string) =>
  Effect.gen(function* () {
    const value = process.env[name] || (fallbackName ? process.env[fallbackName] : undefined);
    if (!value) {
      const label = fallbackName ? `${name} (or ${fallbackName})` : name;
      return yield* Effect.die(new Error(`Missing required env var: ${label}`));
    }
    return value;
  });

export default Alchemy.Stack(
  "VibevariumEcs",
  {
    providers: Layer.mergeAll(AWS.providers(), Cloudflare.providers()),
    state: AWS.state(),
  },
  Effect.gen(function* () {
    const domain = yield* requireEnv("VIBEVARIUM_DOMAIN", "TERRARIUM_DOMAIN");
    const cloudflareAccountId = yield* requireEnv("CLOUDFLARE_ACCOUNT_ID");
    const zoneId = yield* requireEnv("CLOUDFLARE_ZONE_ID");
    const cloudflareWorkersSubdomain = yield* requireEnv("CLOUDFLARE_WORKERS_SUBDOMAIN");
    const githubOrg = yield* requireEnv("GITHUB_ORG", "VIBEVARIUM_GITHUB_ORG");
    const githubAppInstallationId = yield* requireEnv(
      "GITHUB_APP_INSTALLATION_ID",
      "VIBEVARIUM_GITHUB_APP_INSTALLATION_ID",
    );
    const certificateArn = yield* requireEnv("ACM_CERTIFICATE_ARN");

    // The monorepo root is the Docker build context (the control-plane
    // Dockerfile copies packages/ from it). From src/main-ecs.ts, up 3 levels.
    const controlPlaneContext = fileURLToPath(new URL("../../../", import.meta.url));
    const controlPlaneDockerfile = fileURLToPath(new URL("../../control-plane/Dockerfile", import.meta.url));

    const casdoorAdminPasswordArn = yield* requireEnv("CASDOOR_ADMIN_PASSWORD_ARN");
    const cloudflareApiTokenArn = yield* requireEnv("CLOUDFLARE_API_TOKEN_ARN");
    const secretsPolicyArn = yield* requireEnv("SECRETS_POLICY_ARN");
    const awsRegion = process.env.AWS_REGION || "us-east-1";

    const ecs = yield* EcsInfra({
      controlPlaneContext,
      controlPlaneDockerfile,
      domain,
      cloudflareAccountId,
      zoneId,
      cloudflareWorkersSubdomain,
      ...(process.env.CLOUDFLARE_DISPATCH_NAMESPACE
        ? { cloudflareDispatchNamespace: process.env.CLOUDFLARE_DISPATCH_NAMESPACE }
        : {}),
      githubAppInstallationId,
      githubOrg,
      awsRegion,
      ...(process.env.SECRETS_PREFIX ? { secretsPrefix: process.env.SECRETS_PREFIX } : {}),
      certificateArn,
      casdoorAdminPasswordArn,
      cloudflareApiTokenArn,
      secretsPolicyArn,
      deployedGitSha: process.env.DEPLOYED_GIT_SHA ?? "manual",
    });

    const website = yield* AWS.Website.Vite("ControlPlaneWeb", {
      rootDir: fileURLToPath(new URL("../../control-plane/web", import.meta.url)),
      env: {
        VITE_API_ORIGIN: `https://api.${domain}`,
      },
      domain: {
        name: `platform.${domain}`,
        dns: Cloudflare.DNS.Adapter({ zone: zoneId }),
      },
    });

    // Workers for Platforms Edge Access Barrier (SUN-20): wildcard *.domain
    // traffic enters through the platform Dispatch Worker before any app runs.
    const dispatchNamespace = yield* AppsDispatchNamespace;
    yield* Cloudflare.DNS.Record("AppsWildcardDns", {
      zoneId,
      name: `*.${domain}`,
      type: "AAAA",
      content: "100::",
      proxied: true,
      ttl: 1,
      comment: "Vibevarium apps wildcard route (Edge Dispatch Worker)",
    });
    const edgeGateway = yield* EdgeGatewayWorker;

    return {
      domain,
      albDnsName: ecs.albDnsName,
      clusterArn: ecs.clusterArn,
      dbEndpoint: ecs.dbEndpoint,
      dbMasterSecretArn: ecs.dbMasterSecretArn,
      databaseInitTaskDefinitionArn: ecs.databaseInitTaskDefinitionArn,
      databaseInitContainerName: ecs.databaseInitContainerName,
      publicSubnetIds: ecs.publicSubnetIds,
      tasksSecurityGroupId: ecs.tasksSecurityGroupId,
      apiUrl: `https://api.${domain}`,
      authUrl: `https://auth.${domain}`,
      platformUrl: website.url,
      dispatchNamespace: dispatchNamespace.name,
      edgeGatewayWorker: edgeGateway.workerName,
    };
  }),
);
