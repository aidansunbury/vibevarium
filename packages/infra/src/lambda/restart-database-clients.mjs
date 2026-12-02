// The Lambda Node.js runtime includes the AWS SDK.
import { ECSClient, UpdateServiceCommand } from "@aws-sdk/client-ecs";

const ecs = new ECSClient({});

export default async function restartDatabaseClients() {
  await Promise.all([
    process.env.CASDOOR_SERVICE,
    process.env.CONTROL_PLANE_SERVICE,
  ].map((service) => ecs.send(new UpdateServiceCommand({
    cluster: process.env.ECS_CLUSTER,
    service,
    forceNewDeployment: true,
  }))));
}
