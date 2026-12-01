import {
  type CurrentState,
  type DesiredState,
  fileExecutionBranch,
  type Operation,
  type ReconciliationScope,
} from "../mod.ts";
import type { RepositoryStateSource } from "./state_source.ts";
import { GitHubRequestError } from "./client.ts";
import {
  assertBootstrapFileOwned,
  BOOTSTRAP_FILE_PATH,
} from "../state/bootstrap.ts";

/** Read the current GitHub state needed for the supplied desired state. */
export async function readCurrentState(
  source: RepositoryStateSource,
  desired: DesiredState,
  operations?: readonly Operation[],
  options: {
    readonly authoritativeFiles?: boolean;
    readonly scope?: ReconciliationScope;
  } = {},
): Promise<CurrentState> {
  const repository = desired.repository;
  if (desired.labels !== undefined && source.getLabels === undefined) {
    throw new Error("Repository state source does not support labels");
  }
  if (
    (desired.agents?.secrets !== undefined &&
      source.getAgentsSecrets === undefined) ||
    (desired.agents?.variables !== undefined &&
      source.getAgentsVariables === undefined)
  ) {
    throw new Error(
      "Repository state source does not support Agents secrets and variables",
    );
  }
  const strict = desired.collections === "strict";
  const githubOnly = options.scope === "github-only";
  const scopedSettings = githubOnly
    ? await source.getRepositorySettings(repository)
    : undefined;
  const scopedHistory = scopedSettings
    ? await source.getRepositoryHistory?.(
      repository,
      scopedSettings.defaultBranch,
      {
        allowEmptyBranchList: true,
      },
    )
    : undefined;

  const [
    settings,
    customProperties,
    actionsSettings,
    actionsOidc,
    actionsSecrets,
    actionsVariables,
    dependabotSecrets,
    agentsSecrets,
    agentsVariables,
    teams,
    labels,
    rulesets,
    environments,
  ] = await Promise.all([
    scopedSettings ?? source.getRepositorySettings(repository),
    desired.customProperties !== undefined
      ? source.getCustomProperties(repository)
      : Promise.resolve({}),
    desired.actions !== undefined &&
      hasActionsPermissionSettings(desired.actions)
      ? source.getActionsSettings(repository)
      : defaultActionsPermissionSettings(),
    desired.actions?.oidc !== undefined
      ? source.getActionsOidcSettings(repository)
      : defaultActionsOidcSettings(),
    desired.actions?.secrets !== undefined
      ? source.getActionsSecrets(repository)
      : Promise.resolve([]),
    desired.actions?.variables !== undefined
      ? source.getActionsVariables(repository)
      : Promise.resolve([]),
    desired.dependabot?.secrets !== undefined
      ? source.getDependabotSecrets(repository)
      : Promise.resolve([]),
    desired.agents?.secrets !== undefined
      ? readAgents(
        repository,
        "secrets",
        () => source.getAgentsSecrets!(repository),
      )
      : Promise.resolve([]),
    desired.agents?.variables !== undefined
      ? readAgents(
        repository,
        "variables",
        () => source.getAgentsVariables!(repository),
      )
      : Promise.resolve([]),
    desired.teams !== undefined
      ? source.getTeams(repository)
      : Promise.resolve([]),
    desired.labels !== undefined
      ? source.getLabels!(repository)
      : Promise.resolve([]),
    desired.rulesets !== undefined && scopedHistory?.initialized !== false
      ? source.getRulesets(repository)
      : Promise.resolve([]),
    desired.environments !== undefined
      ? source.getEnvironments(repository)
      : Promise.resolve([]),
  ]);

  const history = githubOnly
    ? scopedHistory
    : await source.getRepositoryHistory?.(
      repository,
      settings.defaultBranch,
    );
  const empty = history?.initialized === false;
  const recovering = history?.initialized === true &&
    history.branch !== settings.defaultBranch;
  const desiredBranch =
    empty || recovering || desired.defaultBranchDrift === "enforce"
      ? desired.settings?.defaultBranch ??
        (empty || recovering ? "main" : settings.defaultBranch)
      : settings.defaultBranch;
  if (!githubOnly && recovering && history.branch !== desiredBranch) {
    throw new Error(
      "Repository has history but its configured default branch is missing. Inspect branches and complete initialization manually; Octosmith will not create another branch.",
    );
  }
  const filesBranch = operations === undefined
    ? desiredBranch
    : fileExecutionBranch(settings.defaultBranch, operations);
  if (!empty && !recovering && desiredBranch !== settings.defaultBranch) {
    try {
      await source.getBranchHead(repository, desiredBranch);
    } catch (error) {
      if (!(error instanceof GitHubRequestError) || error.status !== 404) {
        throw error;
      }
      throw new Error(
        "Cannot enforce default branch " + desiredBranch +
          ". Ensure the branch exists and is accessible before applying; Octosmith does not create branches on initialized repositories.",
        { cause: error },
      );
    }
  }
  const paths = [
    ...new Set([
      ...(desired.files ?? []).map((file) => file.path),
      ...(operations ?? []).flatMap((operation) => {
        switch (operation.type) {
          case "create-file":
          case "update-file":
            return [operation.file.path];
          case "delete-file":
            return [operation.path];
          default:
            return [];
        }
      }),
    ]),
  ];
  const snapshotHead = !githubOnly && !empty && history?.initialized
    ? history.branch === filesBranch
      ? history.head
      : await source.getBranchHead(repository, filesBranch)
    : undefined;
  const bootstrapFile = snapshotHead !== undefined
    ? await source.getFile(repository, BOOTSTRAP_FILE_PATH, snapshotHead)
    : undefined;
  if (bootstrapFile) assertBootstrapFileOwned(bootstrapFile);
  if (!githubOnly && recovering && !bootstrapFile) {
    throw new Error(
      "Incomplete repository initialization has no recognized bootstrap file; inspect the default branch manually",
    );
  }
  const filesBaseSha = !githubOnly && !empty &&
      (options.authoritativeFiles || bootstrapFile !== undefined)
    ? snapshotHead ?? await source.getBranchHead(repository, filesBranch)
    : undefined;
  const files = empty || githubOnly ? [] : await readOwnedFiles(
    source,
    repository,
    paths,
    filesBranch,
    filesBaseSha,
  );

  return {
    repository,
    ...(history !== undefined &&
      { history: { initialized: history.initialized } }),
    ...(bootstrapFile !== undefined && { bootstrapFile }),
    ...(recovering &&
      {
        bootstrapBranchPending: { branch: history.branch, head: history.head },
      }),
    settings,
    customProperties: desired.customProperties === undefined
      ? {}
      : strict
      ? customProperties
      : pickKeys(customProperties, Object.keys(desired.customProperties)),
    actions: {
      ...actionsSettings,
      oidc: actionsOidc,
      secrets: desired.actions?.secrets === undefined
        ? []
        : strict
        ? actionsSecrets
        : actionsSecrets.filter((name) =>
          desired.actions?.secrets?.some((secret) => secret.name === name)
        ),
      variables: desired.actions?.variables === undefined
        ? []
        : strict
        ? actionsVariables
        : filterNamed(
          actionsVariables,
          desired.actions.variables.map((item) => item.name),
          "name",
        ),
    },
    dependabot: {
      secrets: desired.dependabot?.secrets === undefined
        ? []
        : strict
        ? dependabotSecrets
        : dependabotSecrets.filter((name) =>
          desired.dependabot?.secrets?.some((secret) => secret.name === name)
        ),
    },
    ...(desired.agents !== undefined && {
      agents: {
        secrets: desired.agents.secrets === undefined
          ? []
          : strict
          ? agentsSecrets
          : agentsSecrets.filter((name) =>
            desired.agents?.secrets?.some((secret) => secret.name === name)
          ),
        variables: desired.agents.variables === undefined
          ? []
          : strict
          ? agentsVariables
          : filterNamed(
            agentsVariables,
            desired.agents.variables.map((item) => item.name),
            "name",
          ),
      },
    }),
    ...(desired.labels !== undefined && {
      labels: strict
        ? labels
        : labels.filter((label) =>
          desired.labels!.some((owned) =>
            owned.name.toLowerCase() === label.name.toLowerCase()
          )
        ),
    }),
    teams: desired.teams === undefined
      ? []
      : strict
      ? teams
      : filterNamed(teams, desired.teams.map((item) => item.team), "team"),
    rulesets: desired.rulesets === undefined
      ? []
      : strict
      ? rulesets
      : filterNamed(
        rulesets,
        desired.rulesets.map((item) => item.name),
        "name",
      ),
    environments: desired.environments === undefined
      ? []
      : strict
      ? environments
      : filterSparseEnvironments(environments, desired.environments),
    ...(!githubOnly &&
      (empty || paths.length > 0 || filesBaseSha !== undefined) &&
      { filesBranch }),
    ...(filesBaseSha !== undefined && { filesBaseSha }),
    files,
  };
}

/**
 * Read an Agents collection, turning GitHub's "not found" and "forbidden"
 * answers into an error that names the setting rather than a bare HTTP failure.
 */
async function readAgents<T>(
  repository: string,
  kind: "secrets" | "variables",
  read: () => Promise<readonly T[]>,
): Promise<readonly T[]> {
  try {
    return await read();
  } catch (error) {
    if (
      !(error instanceof GitHubRequestError) ||
      (error.status !== 403 && error.status !== 404)
    ) {
      throw error;
    }
    const permission = kind === "secrets" ? "Agent secrets" : "Agent variables";
    throw new Error(
      "Agents " + kind + " are not available for repository " + repository +
        " (GitHub returned " + error.status +
        (error.details?.message ? ": " + error.details.message : "") +
        "). Check that Copilot cloud agent is available to the repository's " +
        "plan and organization, and that the token has the " + permission +
        " repository permission.",
      { cause: error },
    );
  }
}

function filterSparseEnvironments(
  environments: CurrentState["environments"],
  desired: NonNullable<DesiredState["environments"]>,
): CurrentState["environments"] {
  const desiredByName = new Map(desired.map((item) => [item.name, item]));

  return environments.flatMap((environment) => {
    const owned = desiredByName.get(environment.name);

    if (!owned) {
      return [];
    }

    return [{
      ...environment,
      secrets: owned.secrets === undefined
        ? []
        : owned.secrets.length === 0
        ? environment.secrets
        : environment.secrets.filter((name) =>
          owned.secrets?.some((secret) => secret.name === name)
        ),
      variables: owned.variables === undefined
        ? []
        : owned.variables.length === 0
        ? environment.variables
        : filterNamed(
          environment.variables,
          owned.variables.map((item) => item.name),
          "name",
        ),
    }];
  });
}

async function readOwnedFiles(
  source: RepositoryStateSource,
  repository: string,
  paths: readonly string[],
  branch: string,
  baseSha?: string,
): Promise<CurrentState["files"]> {
  if (paths.length === 0) {
    return [];
  }

  if (baseSha === undefined) {
    await source.getBranchHead(repository, branch);
  }
  const files = await Promise.all(
    paths.map((path) => source.getFile(repository, path, baseSha ?? branch)),
  );

  return files.filter((file): file is NonNullable<typeof file> =>
    file !== undefined
  );
}

function pickKeys<T>(
  values: Readonly<Record<string, T>>,
  names: readonly string[],
): Readonly<Record<string, T>> {
  const wanted = new Set(names);

  return Object.fromEntries(
    Object.entries(values).filter(([name]) => wanted.has(name)),
  );
}

function filterNamed<T extends object>(
  values: readonly T[],
  names: readonly string[],
  field: string,
): readonly T[] {
  const wanted = new Set(names);

  return values.filter((value) =>
    wanted.has(String(Reflect.get(value, field)))
  );
}

function hasActionsPermissionSettings(
  actions: NonNullable<DesiredState["actions"]>,
): boolean {
  return actions.enabled !== undefined ||
    actions.allowedActions !== undefined ||
    actions.shaPinningRequired !== undefined ||
    actions.selectedActions !== undefined;
}

function defaultActionsPermissionSettings(): Omit<
  CurrentState["actions"],
  "oidc" | "secrets" | "variables"
> {
  return {
    enabled: false,
    allowedActions: "all",
    shaPinningRequired: false,
  };
}

function defaultActionsOidcSettings(): CurrentState["actions"]["oidc"] {
  return {
    subjectClaimTemplate: { source: "default" },
    immutableSubject: false,
  };
}
