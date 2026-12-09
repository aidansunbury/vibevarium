import * as AWS from "@alchemy.run/aws";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as GitHub from "@alchemy.run/github";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

/** One-shot, admin-run stack for the credentials and variables used by GitHub Actions. */
export default Alchemy.Stack(
  "VibevariumCi",
  {
    providers: Layer.mergeAll(AWS.providers(), Cloudflare.providers(), GitHub.providers()),
    state: AWS.state(),
  },
  Effect.gen(function* () {
    const owner = yield* Config.NonEmptyString("GITHUB_REPOSITORY_OWNER");
    const repository = yield* Config.NonEmptyString("GITHUB_REPOSITORY_NAME");
    const numericSubject = yield* Config.option(Config.NonEmptyString("GITHUB_OIDC_NUMERIC_SUBJECT"));
    const accountId = yield* Config.NonEmptyString("CLOUDFLARE_ACCOUNT_ID");
    const zoneId = yield* Config.NonEmptyString("CLOUDFLARE_ZONE_ID");
    const workersSubdomain = yield* Config.NonEmptyString("CLOUDFLARE_WORKERS_SUBDOMAIN");
    const githubOrg = yield* Config.NonEmptyString("VIBEVARIUM_GITHUB_ORG").pipe(
      Config.orElse(() => Config.NonEmptyString("GITHUB_ORG")),
    );
    const githubAppInstallationId = yield* Config.NonEmptyString("VIBEVARIUM_GITHUB_APP_INSTALLATION_ID").pipe(
      Config.orElse(() => Config.NonEmptyString("GITHUB_APP_INSTALLATION_ID")),
    );
    const stage = yield* Config.NonEmptyString("ALCHEMY_STAGE");
    const domain = yield* Config.NonEmptyString("VIBEVARIUM_DOMAIN").pipe(
      Config.orElse(() => Config.NonEmptyString("TERRARIUM_DOMAIN")),
    );
    const region = yield* Config.NonEmptyString("AWS_REGION");

    const oidc = yield* AWS.IAM.OpenIDConnectProvider("GitHubOidc", {
      url: "https://token.actions.githubusercontent.com",
      clientIDList: ["sts.amazonaws.com"],
      thumbprintList: ["6938fd4d98bab03faadb97b34396831e3780aea1"],
    });

    const oidcSubjects = [
      `repo:${owner}/${repository}:*`,
      ...(Option.isSome(numericSubject) ? [numericSubject.value] : []),
    ];

    const role = yield* AWS.IAM.Role("GitHubActionsRole", {
      roleName: "vibevarium-github-actions",
      assumeRolePolicyDocument: {
        Version: "2012-10-17",
        Statement: [{
          Effect: "Allow",
          Principal: { Federated: oidc.openIDConnectProviderArn },
          Action: ["sts:AssumeRoleWithWebIdentity"],
          Condition: {
            StringEquals: {
              "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
            },
            StringLike: {
              "token.actions.githubusercontent.com:sub": oidcSubjects,
            },
          },
        }],
      },
      managedPolicyArns: ["arn:aws:iam::aws:policy/AdministratorAccess"],
    });

    const apiToken = yield* Cloudflare.ApiToken.AccountApiToken("GitHubActionsToken", {
      accountId,
      policies: [
        {
          effect: "allow",
          permissionGroups: [
            "Account Settings Write",
            "D1 Write",
            "Pages Write",
            "Queues Write",
            "Secrets Store Write",
            "Workers KV Storage Write",
            "Workers R2 Storage Write",
            "Workers Scripts Write",
            "Workers Tail Read",
          ],
          resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
        },
        {
          effect: "allow",
          permissionGroups: ["DNS Write", "Workers Routes Write"],
          resources: { [`com.cloudflare.api.account.zone.${zoneId}`]: "*" },
        },
      ],
    });

    yield* GitHub.Secret("CloudflareApiToken", {
      owner,
      repository,
      name: "CLOUDFLARE_API_TOKEN",
      value: apiToken.value,
    });

    const variables = {
      ALCHEMY_STAGE: stage,
      AWS_ROLE_ARN: role.roleArn,
      AWS_REGION: region,
      CLOUDFLARE_ACCOUNT_ID: accountId,
      CLOUDFLARE_ZONE_ID: zoneId,
      CLOUDFLARE_WORKERS_SUBDOMAIN: workersSubdomain,
      // GitHub Actions rejects repository variable names starting with `GITHUB_`.
      VIBEVARIUM_GITHUB_ORG: githubOrg,
      VIBEVARIUM_GITHUB_APP_INSTALLATION_ID: githubAppInstallationId,
      VIBEVARIUM_DOMAIN: domain,
      ACM_CERTIFICATE_ARN: yield* Config.NonEmptyString("ACM_CERTIFICATE_ARN"),
      CASDOOR_ADMIN_PASSWORD_ARN: yield* Config.NonEmptyString("CASDOOR_ADMIN_PASSWORD_ARN"),
      CLOUDFLARE_API_TOKEN_ARN: yield* Config.NonEmptyString("CLOUDFLARE_API_TOKEN_ARN"),
      SECRETS_POLICY_ARN: yield* Config.NonEmptyString("SECRETS_POLICY_ARN"),
    };

    yield* Effect.forEach(
      Object.entries(variables),
      ([name, value]) => GitHub.Variable(name, { owner, repository, name, value }),
      { discard: true },
    );

    return { roleArn: role.roleArn };
  }),
);
