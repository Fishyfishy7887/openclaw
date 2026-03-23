import { spawnSync } from "node:child_process";
import { isValueToken } from "../infra/cli-root-options.js";

type CliContainerParseResult =
  | { ok: true; container: string | null; argv: string[] }
  | { ok: false; error: string };

export type CliContainerTargetResult =
  | { handled: true; exitCode: number }
  | { handled: false; argv: string[] };

type ContainerTargetDeps = {
  env: NodeJS.ProcessEnv;
  spawnSync: typeof spawnSync;
};

function takeValue(
  raw: string,
  next: string | undefined,
): {
  value: string | null;
  consumedNext: boolean;
} {
  if (raw.includes("=")) {
    const [, value] = raw.split("=", 2);
    const trimmed = (value ?? "").trim();
    return { value: trimmed || null, consumedNext: false };
  }
  const consumedNext = isValueToken(next);
  const trimmed = consumedNext ? next!.trim() : "";
  return { value: trimmed || null, consumedNext };
}

export function parseCliContainerArgs(argv: string[]): CliContainerParseResult {
  if (argv.length < 2) {
    return { ok: true, container: null, argv };
  }

  const out: string[] = argv.slice(0, 2);
  let container: string | null = null;
  let sawCommand = false;

  const args = argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }

    if (sawCommand) {
      out.push(arg);
      continue;
    }

    if (arg === "--container" || arg.startsWith("--container=")) {
      const next = args[i + 1];
      const { value, consumedNext } = takeValue(arg, next);
      if (consumedNext) {
        i += 1;
      }
      if (!value) {
        return { ok: false, error: "--container requires a value" };
      }
      container = value;
      continue;
    }

    if (!arg.startsWith("-")) {
      sawCommand = true;
    }

    out.push(arg);
  }

  return { ok: true, container, argv: out };
}

export function resolveCliContainerTarget(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const parsed = parseCliContainerArgs(argv);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  return parsed.container ?? env.OPENCLAW_CONTAINER?.trim() ?? null;
}

function isContainerRunning(params: {
  runtime: "podman" | "docker";
  containerName: string;
  deps: Pick<ContainerTargetDeps, "spawnSync">;
}): boolean {
  const result = params.deps.spawnSync(
    params.runtime,
    ["inspect", "--format", "{{.State.Running}}", params.containerName],
    { encoding: "utf8" },
  );
  return result.status === 0 && result.stdout.trim() === "true";
}

function resolveRunningContainer(params: {
  containerName: string;
  deps: Pick<ContainerTargetDeps, "spawnSync">;
}): { runtime: "podman" | "docker"; containerName: string } | null {
  if (
    isContainerRunning({
      runtime: "podman",
      containerName: params.containerName,
      deps: params.deps,
    })
  ) {
    return { runtime: "podman", containerName: params.containerName };
  }
  if (
    isContainerRunning({
      runtime: "docker",
      containerName: params.containerName,
      deps: params.deps,
    })
  ) {
    return { runtime: "docker", containerName: params.containerName };
  }
  return null;
}

function buildContainerExecArgs(params: {
  runtime: "podman" | "docker";
  containerName: string;
  argv: string[];
}): string[] {
  const envFlag = params.runtime === "docker" ? "-e" : "--env";
  return [
    "exec",
    envFlag,
    `OPENCLAW_CONTAINER=${params.containerName}`,
    envFlag,
    "OPENCLAW_CLI_CONTAINER_BYPASS=1",
    params.containerName,
    "openclaw",
    ...params.argv,
  ];
}

export function maybeRunCliInContainer(
  argv: string[],
  deps?: Partial<ContainerTargetDeps>,
): CliContainerTargetResult {
  const resolvedDeps: ContainerTargetDeps = {
    env: deps?.env ?? process.env,
    spawnSync: deps?.spawnSync ?? spawnSync,
  };

  if (resolvedDeps.env.OPENCLAW_CLI_CONTAINER_BYPASS === "1") {
    return { handled: false, argv };
  }

  const parsed = parseCliContainerArgs(argv);
  if (!parsed.ok) {
    throw new Error(parsed.error);
  }
  const containerName = resolveCliContainerTarget(argv, resolvedDeps.env);
  if (!containerName) {
    return { handled: false, argv: parsed.argv };
  }

  const runningContainer = resolveRunningContainer({
    containerName,
    deps: resolvedDeps,
  });
  if (!runningContainer) {
    throw new Error(`No running container matched "${containerName}" under podman or docker.`);
  }

  const result = resolvedDeps.spawnSync(
    runningContainer.runtime,
    buildContainerExecArgs({
      runtime: runningContainer.runtime,
      containerName: runningContainer.containerName,
      argv: parsed.argv.slice(2),
    }),
    {
      stdio: "inherit",
      env: resolvedDeps.env,
    },
  );
  return {
    handled: true,
    exitCode: typeof result.status === "number" ? result.status : 1,
  };
}
