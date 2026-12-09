import { fileURLToPath } from "node:url";
import * as AWS from "@alchemy.run/aws";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";

export interface EcsInfraOptions {
  /** Docker build context for the control-plane image (the monorepo root). */
  readonly controlPlaneContext: string;
  /** Absolute path to the control-plane Dockerfile (dockerfile resolves cwd-relative). */
  readonly controlPlaneDockerfile: string;
  /** The domain (e.g. internal.example.com) — drives the api./auth./platform. hostnames. */
  readonly domain: string;
  /** Cloudflare account ID for app deployments. */
  readonly cloudflareAccountId: string;
  /** Cloudflare zone that owns the API and auth records. */
  readonly zoneId: string;
  /** Cloudflare workers.dev subdomain for app deployments. */
  readonly cloudflareWorkersSubdomain: string;
  /** Cloudflare Workers for Platforms Dispatch Namespace for user Workers. */
  readonly cloudflareDispatchNamespace?: string;
  /** GitHub App installation ID for provisioning app repositories. */
  readonly githubAppInstallationId: string;
  /** GitHub organization where provisioned app repositories are created. */
  readonly githubOrg: string;
  /** AWS region for Secrets Manager reads. */
  readonly awsRegion: string;
  /** AWS Secrets Manager prefix (default `/vibevarium/prod/`). */
  readonly secretsPrefix?: string;
  /** ACM certificate ARN for the shared 443 listener (covers api. + auth.). */
  readonly certificateArn: string;
  /** Full SM ARN of the casdoor admin password secret. */
  readonly casdoorAdminPasswordArn: string;
  /** Full SM ARN of the Cloudflare API token. */
  readonly cloudflareApiTokenArn: string;
  /** Managed policy ARN granting the task role SM read+write on the configured prefix. */
  readonly secretsPolicyArn: string;
  /** Commit SHA reported by the control plane for deployment verification. */
  readonly deployedGitSha: string;
  /** RDS instance class. */
  readonly dbInstanceClass?: string;
}

/**
 * ECS Fargate infrastructure for the Vibevarium auth server + control plane:
 * - One VPC (2 AZs, public + private subnets, no NAT).
 * - One RDS Postgres in the private subnets (control_plane + casdoor DBs).
 * - One ECS Fargate cluster. Two services, each a pre-built registry image:
 *     - casdoor (casbin/casdoor image) → auth.<domain>
 *     - control-plane (our ECR image)   → api.<domain>
 * - A stack-owned shared public ALB with a 443/HTTPS listener (ACM cert);
 *   each service attaches a host rule for its domain and terminates TLS at the ALB.
 * - A task IAM role with Secrets Manager read+write on the configured secrets prefix.
 * - The RDS SG allows Postgres from the ECS tasks' SG.
 */
export const EcsInfra = (options: EcsInfraOptions) =>
  Effect.gen(function* () {
    const dbInstanceClass = options.dbInstanceClass ?? "db.t4g.micro";

    // --- Network -----------------------------------------------------------
    const network = yield* AWS.EC2.Network("Network", {
      cidrBlock: "10.0.0.0/16",
      availabilityZones: 2,
      nat: "none",
    });

    // --- Security groups ----------------------------------------------------
    const albSg = yield* AWS.EC2.SecurityGroup("AlbSg", {
      vpcId: network.vpcId,
      description: "Vibevarium ALB ingress",
      ingress: [
        { ipProtocol: "tcp", fromPort: 443, toPort: 443, cidrIpv4: "0.0.0.0/0", description: "HTTPS" },
      ],
      tags: { Name: "vibevarium-alb" },
    });

    const tasksSg = yield* AWS.EC2.SecurityGroup("TasksSg", {
      vpcId: network.vpcId,
      description: "Vibevarium ECS tasks",
      ingress: [
        { ipProtocol: "tcp", fromPort: 8000, toPort: 8000, referencedGroupId: albSg.groupId, description: "casdoor from ALB" },
        { ipProtocol: "tcp", fromPort: 4100, toPort: 4100, referencedGroupId: albSg.groupId, description: "control-plane from ALB" },
      ],
      tags: { Name: "vibevarium-ecs-tasks" },
    });

    const rdsSg = yield* AWS.EC2.SecurityGroup("RdsSg", {
      vpcId: network.vpcId,
      description: "Vibevarium RDS - reachable from ECS tasks only",
      ingress: [
        { ipProtocol: "tcp", fromPort: 5432, toPort: 5432, referencedGroupId: tasksSg.groupId, description: "Postgres from ECS tasks" },
      ],
      tags: { Name: "vibevarium-rds" },
    });

    // --- RDS Postgres -------------------------------------------------------
    const subnetGroup = yield* AWS.RDS.DBSubnetGroup("DbSubnets", {
      description: "Vibevarium private subnets",
      subnetIds: network.privateSubnetIds,
    });

    const db = yield* AWS.RDS.DBInstance("Postgres", {
      engine: "postgres",
      engineVersion: "16",
      dbInstanceClass,
      dbName: "postgres",
      masterUsername: "postgres",
      manageMasterUserPassword: true,
      allocatedStorage: 20,
      storageType: "gp3",
      publiclyAccessible: false,
      dbSubnetGroupName: subnetGroup.dbSubnetGroupName,
      vpcSecurityGroupIds: [rdsSg.groupId],
      backupRetentionPeriod: "7 days",
      skipFinalSnapshot: false,
      tags: { Name: "vibevarium-postgres" },
    });

    // --- ECS cluster ---------------------------------------------------------
    const cluster = yield* AWS.ECS.Cluster("Cluster", {
      tags: { Name: "vibevarium" },
    });

    const databaseInitSecretPolicy = yield* AWS.IAM.Policy("DatabaseInitSecretRead", {
      policyDocument: {
        Version: "2012-10-17",
        Statement: [{
          Effect: "Allow",
          Action: ["secretsmanager:GetSecretValue"],
          Resource: db.masterUserSecretArn,
        }],
      },
    });
    const databasePassword = {
      name: "PGPASSWORD",
      valueFrom: Output.interpolate`${db.masterUserSecretArn}:password::`,
    };
    const databaseExecutionPolicy = [databaseInitSecretPolicy.policyArn];
    const databaseInitTask = yield* AWS.ECS.Task("DatabaseInitTask", {
      image: "postgres:16-alpine",
      env: {
        PGHOST: db.endpointAddress,
        PGUSER: "postgres",
        PGDATABASE: "postgres",
      },
      container: {
        secrets: [databasePassword],
      },
      executionRoleManagedPolicyArns: databaseExecutionPolicy,
    });

    // --- Shared public ALB + 443 listener ------------------------------------
    const alb = yield* AWS.ELBv2.LoadBalancer("Alb", {
      type: "application",
      scheme: "internet-facing",
      subnets: network.publicSubnetIds,
      securityGroups: [albSg.groupId],
    });

    const listener = yield* AWS.ELBv2.Listener("HttpsListener", {
      loadBalancerArn: alb.loadBalancerArn,
      port: 443,
      protocol: "HTTPS",
      certificates: [options.certificateArn],
      defaultActions: [
        { type: "fixedResponse", statusCode: "404", contentType: "text/plain", messageBody: "no route" },
      ],
    });

    yield* Cloudflare.DNS.Record("ApiDns", {
      zoneId: options.zoneId,
      name: `api.${options.domain}`,
      type: "CNAME",
      content: alb.dnsName,
      proxied: false,
      ttl: 300,
      comment: "Vibevarium control-plane API",
    });
    yield* Cloudflare.DNS.Record("AuthDns", {
      zoneId: options.zoneId,
      name: `auth.${options.domain}`,
      type: "CNAME",
      content: alb.dnsName,
      proxied: false,
      ttl: 300,
      comment: "Vibevarium Casdoor OIDC server",
    });

    // --- casdoor service (registry image) → auth.<domain> ---------------------
    // The Service synthesizes its own task + execution roles; SM access comes
    // from the execution-role secrets policy built from the `secrets` prop.
    const casdoorService = yield* AWS.ECS.Service("CasdoorService", {
      cluster,
      image: "casbin/casdoor:latest",
      port: 8000,
      desiredCount: 1,
      deploymentConfiguration: {
        deploymentCircuitBreaker: { enable: true, rollback: true },
      },
      vpcId: network.vpcId,
      subnets: network.publicSubnetIds,
      securityGroups: [tasksSg.groupId],
      assignPublicIp: true,
      env: {
        RUNNING_IN_DOCKER: "true",
        runmode: "prod",
        driverName: "postgres",
        dbName: "casdoor",
        // Casdoor uses lib/pq, which reads PGPASSWORD from the environment.
        dataSourceName: Output.interpolate`host=${db.endpointAddress} port=5432 user=postgres dbname=casdoor sslmode=require`,
        origin: `https://auth.${options.domain}`,
      },
      secrets: {
        PGPASSWORD: databasePassword.valueFrom,
        initAdminPassword: options.casdoorAdminPasswordArn,
      },
      // The synthesized task role needs broad SM read for boot-time secret
      // resolution (loadBootSecrets fetches every boot secret via the task role).
      taskRoleManagedPolicyArns: [options.secretsPolicyArn],
      healthCheckPath: "/api/health",
      loadBalancer: {
        listener,
        rules: [{ host: `auth.${options.domain}`, priority: 100 }],
      },
    });

    // --- control-plane service (built from our Dockerfile → ECR) → api.<domain>
    const controlPlaneService = yield* AWS.ECS.Service("ControlPlaneService", {
      cluster,
      context: options.controlPlaneContext,
      dockerfile: options.controlPlaneDockerfile,
      port: 4100,
      // App provisioning bundles Workers in a child process in this task.
      // The Alchemy/Rolldown build alone exceeds the 512 MiB default.
      cpu: 512,
      memory: 2048,
      desiredCount: 1,
      deploymentConfiguration: {
        deploymentCircuitBreaker: { enable: true, rollback: true },
      },
      vpcId: network.vpcId,
      subnets: network.publicSubnetIds,
      securityGroups: [tasksSg.groupId],
      assignPublicIp: true,
      env: {
        PORT: "4100",
        RDS_HOST: db.endpointAddress,
        HOST: "0.0.0.0",
        VIBEVARIUM_AUTH_PROVIDER: "casdoor",
        VIBEVARIUM_FEATURES: "r2",
        VIBEVARIUM_ISSUER: `https://auth.${options.domain}/orgs/vibevarium`,
        CASDOOR_ISSUER: `https://auth.${options.domain}/orgs/vibevarium`,
        CONTROL_PLANE_BASE_URL: `https://api.${options.domain}`,
        GUI_ORIGIN: `https://platform.${options.domain}`,
        COOKIE_DOMAIN: `.${options.domain}`,
        PLATFORM_OIDC_AUDIENCE: `https://api.${options.domain}/mcp`,
        GIT_PROVIDER: "github",
        GITHUB_APP_INSTALLATION_ID: options.githubAppInstallationId,
        GITHUB_ORG: options.githubOrg,
        CLOUDFLARE_ACCOUNT_ID: options.cloudflareAccountId,
        CLOUDFLARE_WORKERS_SUBDOMAIN: options.cloudflareWorkersSubdomain,
        CLOUDFLARE_ZONE_ID: options.zoneId,
        CLOUDFLARE_DISPATCH_NAMESPACE: options.cloudflareDispatchNamespace ?? "vibevarium-apps",
        ALCHEMY_HOME: "/data/alchemy-home",
        VIBEVARIUM_DOMAIN: options.domain,
        SECRETS_PROVIDER: "aws",
        AWS_REGION: options.awsRegion,
        SECRETS_PREFIX: options.secretsPrefix ?? "/vibevarium/prod/",
        DISCOVERY_INTERVAL_MS: "30000",
        DEPLOYED_GIT_SHA: options.deployedGitSha,
      },
      secrets: {
        PGPASSWORD: databasePassword.valueFrom,
        // App deployments use this token from env (Fargate has no Alchemy profile).
        CLOUDFLARE_API_TOKEN: options.cloudflareApiTokenArn,
      },
      taskRoleManagedPolicyArns: [options.secretsPolicyArn],
      healthCheckPath: "/health",
      loadBalancer: {
        listener,
        rules: [{ host: `api.${options.domain}`, priority: 200 }],
      },
    });

    const restartServices = yield* AWS.Lambda.Function("RestartDatabaseClients", {
      main: fileURLToPath(new URL("./lambda/restart-database-clients.mjs", import.meta.url)),
      bundle: false,
      functionUrl: false,
      env: {
        ECS_CLUSTER: cluster.clusterArn,
        CASDOOR_SERVICE: casdoorService.serviceArn,
        CONTROL_PLANE_SERVICE: controlPlaneService.serviceArn,
      },
    });
    yield* restartServices.bind("RestartDatabaseClients", {
      policyStatements: [{
        Effect: "Allow",
        Action: ["ecs:UpdateService"],
        Resource: [casdoorService.serviceArn, controlPlaneService.serviceArn],
      }],
    });
    yield* AWS.EventBridge.events("DatabasePasswordChanged", {
      source: ["aws.secretsmanager"],
      "detail-type": ["Secret Label Updated"],
      resources: [db.masterUserSecretArn],
      detail: { labelUpdated: ["AWSCURRENT"] },
    }).toLambda(restartServices);

    return {
      vpcId: network.vpcId,
      publicSubnetIds: network.publicSubnetIds,
      privateSubnetIds: network.privateSubnetIds,
      albSecurityGroupId: albSg.groupId,
      tasksSecurityGroupId: tasksSg.groupId,
      rdsSecurityGroupId: rdsSg.groupId,
      albDnsName: alb.dnsName,
      dbEndpoint: db.endpointAddress,
      dbPort: db.endpointPort ?? 5432,
      dbMasterSecretArn: db.masterUserSecretArn,
      databaseInitTaskDefinitionArn: databaseInitTask.taskDefinitionArn,
      databaseInitContainerName: databaseInitTask.containerName,
      clusterArn: cluster.clusterArn,
      casdoorServiceArn: casdoorService.serviceArn,
      controlPlaneServiceArn: controlPlaneService.serviceArn,
    };
  });
