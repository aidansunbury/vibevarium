import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const stage = process.env.ALCHEMY_STAGE;
if (!stage) throw new Error("Set ALCHEMY_STAGE (e.g. prod)");
const stack = process.env.ALCHEMY_STACK_NAME ?? "VibevariumEcs";
const config = process.env.ALCHEMY_CONFIG ?? "packages/infra/src/main-ecs.ts";
const alchemy = process.env.ALCHEMY_BIN ?? "packages/infra/node_modules/alchemy/bin/alchemy.js";

const run = async (file: string, args: string[], timeout = 120_000) => {
  try {
    const { stdout } = await execFileAsync(file, args, { timeout, maxBuffer: 16 * 1024 * 1024 });
    return stdout.trim();
  } catch (error: any) {
    throw new Error(`${file} ${args.join(" ")} failed: ${error?.stderr ?? error?.message ?? error}`);
  }
};
const aws = (args: string[], timeout?: number) => run("aws", args, timeout);

const resource = async (id: string) => {
  const output = await run(process.execPath, [
    alchemy, "state", "read", `${stack}/${stage}/${id}`, "--config", config,
  ]);
  const jsonStart = output.indexOf("{");
  if (jsonStart < 0) throw new Error(`Alchemy state read returned no JSON for ${id}: ${output}`);
  const record = JSON.parse(output.slice(jsonStart));
  return record.attr ?? record;
};

const clusterArn = (await resource("Cluster")).clusterArn as string;
const serviceArn = async (id: string) => {
  const state = await resource(id);
  if (state.serviceArn) return state.serviceArn as string;
  const services = JSON.parse(await aws([
    "ecs", "list-services", "--cluster", clusterArn, "--output", "json",
  ]));
  const match = services.serviceArns.find((arn: string) =>
    arn.toLowerCase().includes(id.toLowerCase()),
  );
  if (!match) throw new Error(`Could not find ECS service for ${id}`);
  return match as string;
};

if (process.argv.includes("--restart-control-plane")) {
  const arn = await serviceArn("ControlPlaneService");
  console.log("Restarting the control plane to load updated discovery credentials…");
  await aws(["ecs", "update-service", "--cluster", clusterArn, "--service", arn, "--force-new-deployment"]);
  await aws(["ecs", "wait", "services-stable", "--cluster", clusterArn, "--services", arn], 600_000);
  process.exit(0);
}

const task = await resource("DatabaseInitTask");
const tasksSg = (await resource("TasksSg")).groupId as string;
const subnetIds = [
  (await resource("Network/PublicSubnet1")).subnetId,
  (await resource("Network/PublicSubnet2")).subnetId,
] as string[];

const sql = [
  "for db in control_plane casdoor; do",
  "  psql -v ON_ERROR_STOP=1 -tc \"SELECT 1 FROM pg_database WHERE datname='$db'\" | grep -q 1 ||",
  "  psql -v ON_ERROR_STOP=1 -c \"CREATE DATABASE $db\";",
  "done",
].join(" ");

console.log("Creating control_plane and casdoor databases idempotently…");
const started = JSON.parse(await aws([
  "ecs", "run-task",
  "--cluster", clusterArn,
  "--task-definition", task.taskDefinitionArn,
  "--launch-type", "FARGATE",
  "--network-configuration", JSON.stringify({
    awsvpcConfiguration: {
      subnets: subnetIds,
      securityGroups: [tasksSg],
      assignPublicIp: "ENABLED",
    },
  }),
  "--overrides", JSON.stringify({
    containerOverrides: [{ name: task.containerName, command: ["sh", "-c", sql] }],
  }),
  "--query", "tasks[0].taskArn",
  "--output", "json",
]));
if (!started || started.startsWith("arn:") === false) {
  throw new Error(`Could not start database initialization task: ${JSON.stringify(started)}`);
}
await aws(["ecs", "wait", "tasks-stopped", "--cluster", clusterArn, "--tasks", started], 600_000);
const taskResult = JSON.parse(await aws([
  "ecs", "describe-tasks", "--cluster", clusterArn, "--tasks", started, "--output", "json",
]));
const exitCode = taskResult.tasks[0]?.containers?.[0]?.exitCode;
if (exitCode !== 0) {
  const reason = taskResult.tasks[0]?.containers?.[0]?.reason ?? taskResult.tasks[0]?.stoppedReason;
  throw new Error(`Database initialization exited with ${exitCode ?? "unknown"}: ${reason ?? "no reason"}`);
}

console.log("Database initialization completed.");
