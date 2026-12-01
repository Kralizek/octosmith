import type {
  CollectionManagementMode,
  Environment,
  RepositoryPermission,
  Variable,
} from "../types.ts";
import type {
  CurrentActionsSettings,
  DesiredActionsOidcSettings,
  DesiredActionsSettings,
} from "../state/resources.ts";
import { equalCustomPropertyValues } from "../state/resources.ts";
import type {
  CurrentRepositorySettings,
  DesiredMergeSettings,
  DesiredRepositorySettings,
  DesiredSecurityAndAnalysis,
} from "../state/repository.ts";
import type {
  CurrentPushRule,
  CurrentRefRule,
  CurrentRuleset,
  DesiredRuleset,
  DesiredRulesetRule,
  RulesetDefinition,
} from "../state/rulesets.ts";
import type {
  CurrentFile,
  CurrentState,
  DesiredEnvironment,
  DesiredFile,
  DesiredState,
} from "../state/types.ts";
import type { RuntimeReference } from "../configuration/runtime_references.ts";
import type {
  ApplyEvaluation,
  Operation,
  Plan,
  ReconciliationScope,
} from "./types.ts";
import {
  assertBootstrapFileOwned,
  assertNoBootstrapFileDeclarations,
} from "../state/bootstrap.ts";

/** Build the operations required to move current state to desired state. */
export function buildPlan(
  current: CurrentState,
  desired: DesiredState,
  options: {
    readonly skippedRuntimeReferences?: readonly RuntimeReference[];
    readonly offlineValidation?: boolean;
    readonly scope?: ReconciliationScope;
  } = {},
): Plan {
  if (current.repository !== desired.repository) {
    throw new Error(
      "Cannot build a plan for different repositories: " +
        current.repository + " and " + desired.repository,
    );
  }

  const operations: Operation[] = [];
  const collections = desired.collections ?? "explicit";
  const skipped = options.skippedRuntimeReferences ?? [];
  const empty = current.history?.initialized === false;
  const githubOnly = options.scope === "github-only";
  assertNoBootstrapFileDeclarations(desired.files ?? []);
  if (current.bootstrapFile) assertBootstrapFileOwned(current.bootstrapFile);
  const lifecycle = !githubOnly &&
    (empty || current.bootstrapFile !== undefined);
  const pending = current.bootstrapBranchPending;
  const branch = empty || pending || desired.defaultBranchDrift === "enforce"
    ? desired.settings?.defaultBranch ??
      (empty || pending ? "main" : current.settings.defaultBranch)
    : current.settings.defaultBranch;

  if (!githubOnly && (empty || pending)) {
    operations.push({
      type: "initialize-repository",
      branch,
      ...(pending && { expectedHead: pending.head }),
    });
  }

  if (
    !githubOnly && desired.files?.length &&
    (current.filesBranch ?? current.settings.defaultBranch) !==
      branch
  ) {
    throw new Error(
      "Managed file snapshot does not match the execution branch",
    );
  }
  const settingsOperations: Operation[] = [];
  planRepositorySettings(
    current,
    desired,
    settingsOperations,
    options.offlineValidation ?? false,
    githubOnly,
  );
  const settingsAfterCleanup: Operation[] = [];
  for (const operation of settingsOperations) {
    if (
      lifecycle && operation.type === "update-repository-settings" &&
      operation.settings.defaultBranch !== undefined
    ) {
      const { defaultBranch, ...settings } = operation.settings;
      operations.push({
        type: "update-repository-settings",
        settings: { defaultBranch },
      });
      if (Object.keys(settings).length > 0) {
        settingsAfterCleanup.push({
          type: "update-repository-settings",
          settings,
        });
      }
    } else {
      settingsAfterCleanup.push(operation);
    }
  }
  if (lifecycle) {
    planFiles(current, desired, operations);
    operations.push({
      type: "cleanup-repository-bootstrap",
      ...(current.bootstrapFile && { sha: current.bootstrapFile.sha }),
    });
  }
  operations.push(...settingsAfterCleanup);
  planCustomProperties(current, desired, operations, collections);
  planActions(
    current,
    desired,
    operations,
    collections,
    skipped.filter((reference) => reference.scope === "actions"),
  );
  planDependabot(
    current,
    desired,
    operations,
    collections,
    new Set(
      skipped.filter((reference) =>
        reference.scope === "dependabot" && reference.kind === "secret"
      ).map((reference) => reference.target),
    ),
  );
  planAgents(
    current,
    desired,
    operations,
    collections,
    skipped.filter((reference) => reference.scope === "agents"),
  );
  planTeams(current, desired, operations, collections);
  planLabels(current, desired, operations, collections);
  if (
    githubOnly
      ? !empty && !pending
      : !lifecycle || desired.fileDelivery === "direct"
  ) {
    planRulesets(current, desired, operations, collections);
  }
  planEnvironments(
    current,
    desired,
    operations,
    collections,
    skipped.filter((reference) => reference.scope === "environment"),
  );
  if (!githubOnly && !lifecycle) planFiles(current, desired, operations);

  return {
    repository: desired.repository,
    operations,
    ...(!githubOnly && (lifecycle || current.filesBaseSha !== undefined) && {
      managedFiles: {
        branch: empty
          ? branch
          : current.filesBranch ?? current.settings.defaultBranch,
        ...(empty
          ? { uninitialized: true as const }
          : { baseSha: current.filesBaseSha! }),
        ...(lifecycle &&
          {
            bootstrapCleanup: current.bootstrapFile
              ? { sha: current.bootstrapFile.sha }
              : { afterInitialization: true as const },
          }),
        files: [...(desired.files ?? [])].sort((left, right) =>
          left.path < right.path ? -1 : left.path > right.path ? 1 : 0
        ),
      },
    }),
  };
}

function planRepositorySettings(
  current: CurrentState,
  desired: DesiredState,
  operations: Operation[],
  offlineValidation: boolean,
  githubOnly: boolean,
): void {
  if (!desired.settings) {
    return;
  }

  const changes = diffRepositorySettings(
    current.settings,
    {
      ...desired.settings,
      ...(githubOnly && (current.history?.initialized === false ||
        current.bootstrapBranchPending !== undefined) &&
        desired.settings.archived === true &&
        {
          archived: undefined,
        }),
      defaultBranch: current.history?.initialized !== false &&
          !current.bootstrapBranchPending &&
          desired.defaultBranchDrift === "enforce"
        ? desired.settings.defaultBranch
        : undefined,
    },
    { offlineValidation },
  );

  if (changes) {
    operations.push({
      type: "update-repository-settings",
      settings: changes,
    });
  }
}

function planCustomProperties(
  current: CurrentState,
  desired: DesiredState,
  operations: Operation[],
  collections: CollectionManagementMode,
): void {
  if (desired.customProperties === undefined) {
    return;
  }

  if (collections === "strict") {
    const desiredNames = new Set(Object.keys(desired.customProperties));

    for (const [name, value] of Object.entries(current.customProperties)) {
      if (!desiredNames.has(name) && value !== null) {
        operations.push({
          type: "set-custom-property",
          name,
          value: null,
        });
      }
    }
  }

  for (const [name, value] of Object.entries(desired.customProperties)) {
    if (!equalCustomPropertyValues(current.customProperties[name], value)) {
      operations.push({
        type: "set-custom-property",
        name,
        value,
      });
    }
  }
}

function planActions(
  current: CurrentState,
  desired: DesiredState,
  operations: Operation[],
  collections: CollectionManagementMode,
  skipped: readonly RuntimeReference[],
): void {
  if (!desired.actions) {
    return;
  }

  const settings = diffActionsSettings(current.actions, desired.actions);

  if (settings) {
    operations.push({
      type: "update-actions-settings",
      settings,
    });
  }

  if (desired.actions.oidc) {
    const oidc = diffActionsOidc(current.actions.oidc, desired.actions.oidc);

    if (oidc) {
      operations.push({
        type: "update-actions-oidc",
        settings: oidc,
      });
    }
  }

  planActionsSecrets(
    current,
    desired,
    operations,
    collections,
    new Set(
      skipped.filter((reference) => reference.kind === "secret").map(
        (reference) => reference.target,
      ),
    ),
  );
  planActionsVariables(
    current,
    desired,
    operations,
    collections,
    new Set(
      skipped.filter((reference) => reference.kind === "variable").map(
        (reference) => reference.target,
      ),
    ),
  );
}

function planLabels(
  current: CurrentState,
  desired: DesiredState,
  operations: Operation[],
  collections: CollectionManagementMode,
): void {
  if (desired.labels === undefined) return;
  assertUnique(
    desired.labels.map((label) => label.name.toLowerCase()),
    "label",
  );
  const desiredNames = new Set(
    desired.labels.map((label) => label.name.toLowerCase()),
  );
  const existing = current.labels ?? [];
  if (collections === "strict") {
    for (const label of existing) {
      if (!desiredNames.has(label.name.toLowerCase())) {
        operations.push({ type: "delete-label", name: label.name });
      }
    }
  }
  const byName = new Map(
    existing.map((label) => [label.name.toLowerCase(), label]),
  );
  for (const label of desired.labels) {
    const previous = byName.get(label.name.toLowerCase());
    const normalized = { ...label, color: label.color.toLowerCase() };
    if (!previous) {
      operations.push({ type: "create-label", label: normalized });
    } else if (
      previous.name !== label.name ||
      previous.color.toLowerCase() !== normalized.color ||
      (label.description !== undefined &&
        (previous.description ?? "") !== label.description)
    ) {
      operations.push({
        type: "update-label",
        name: previous.name,
        label: normalized,
      });
    }
  }
}

function planTeams(
  current: CurrentState,
  desired: DesiredState,
  operations: Operation[],
  collections: CollectionManagementMode,
): void {
  if (desired.teams === undefined) {
    return;
  }

  assertUnique(desired.teams.map((item) => item.team), "team");

  const desiredTeams = new Set(desired.teams.map((item) => item.team));

  if (collections === "strict") {
    for (const permission of current.teams) {
      if (!desiredTeams.has(permission.team)) {
        operations.push({
          type: "remove-team-permission",
          team: permission.team,
        });
      }
    }
  }

  const currentByTeam = new Map(current.teams.map((item) => [item.team, item]));

  for (const permission of desired.teams) {
    const actual = currentByTeam.get(permission.team);

    if (!actual || !equalPermission(actual.permission, permission.permission)) {
      operations.push({
        type: "set-team-permission",
        permission,
      });
    }
  }
}

function planActionsSecrets(
  current: CurrentState,
  desired: DesiredState,
  operations: Operation[],
  collections: CollectionManagementMode,
  skipped: ReadonlySet<string>,
): void {
  if (desired.actions?.secrets === undefined) {
    return;
  }

  assertUnique(
    desired.actions.secrets.map((secret) => secret.name),
    "Actions secret",
  );

  if (collections === "strict") {
    const desiredNames = new Set(
      desired.actions.secrets.map((secret) => secret.name),
    );

    for (const secret of current.actions.secrets) {
      if (!desiredNames.has(secret) && !skipped.has(secret)) {
        operations.push({
          type: "remove-actions-secret",
          secret,
        });
      }
    }
  }

  // GitHub exposes secret names but never values, so declared secrets must be
  // written on every apply to guarantee their desired runtime value.
  for (const secret of desired.actions.secrets) {
    if (skipped.has(secret.name)) continue;
    operations.push({
      type: "set-actions-secret",
      secret,
    });
  }
}

function planActionsVariables(
  current: CurrentState,
  desired: DesiredState,
  operations: Operation[],
  collections: CollectionManagementMode,
  skipped: ReadonlySet<string>,
): void {
  if (desired.actions?.variables === undefined) {
    return;
  }

  assertUnique(
    desired.actions.variables.map((item) => item.name),
    "Actions variable",
  );

  if (collections === "strict") {
    const desiredNames = new Set(
      desired.actions.variables.map((item) => item.name),
    );

    for (const variable of current.actions.variables) {
      if (!desiredNames.has(variable.name) && !skipped.has(variable.name)) {
        operations.push({
          type: "remove-actions-variable",
          name: variable.name,
        });
      }
    }
  }

  const currentByName = new Map(
    current.actions.variables.map((item) => [item.name, item]),
  );

  for (const variable of desired.actions.variables) {
    if (skipped.has(variable.name)) continue;
    const actual = currentByName.get(variable.name);

    if (!actual || actual.value !== variable.value) {
      operations.push({
        type: "set-actions-variable",
        variable,
      });
    }
  }
}

function planDependabot(
  current: CurrentState,
  desired: DesiredState,
  operations: Operation[],
  collections: CollectionManagementMode,
  skipped: ReadonlySet<string>,
): void {
  if (desired.dependabot?.secrets === undefined) {
    return;
  }

  assertUnique(
    desired.dependabot.secrets.map((secret) => secret.name),
    "Dependabot secret",
  );

  if (collections === "strict") {
    const desiredNames = new Set(
      desired.dependabot.secrets.map((secret) => secret.name),
    );

    for (const secret of current.dependabot.secrets) {
      if (!desiredNames.has(secret) && !skipped.has(secret)) {
        operations.push({
          type: "remove-dependabot-secret",
          secret,
        });
      }
    }
  }

  for (const secret of desired.dependabot.secrets) {
    if (skipped.has(secret.name)) continue;
    operations.push({
      type: "set-dependabot-secret",
      secret,
    });
  }
}

function planAgents(
  current: CurrentState,
  desired: DesiredState,
  operations: Operation[],
  collections: CollectionManagementMode,
  skipped: readonly RuntimeReference[],
): void {
  if (desired.agents === undefined) {
    return;
  }

  const existing = current.agents ?? { secrets: [], variables: [] };
  const skippedNames = (kind: RuntimeReference["kind"]) =>
    new Set(
      skipped.filter((reference) => reference.kind === kind).map((reference) =>
        reference.target
      ),
    );

  if (desired.agents.secrets !== undefined) {
    const secrets = desired.agents.secrets;
    const skippedSecrets = skippedNames("secret");
    assertUnique(secrets.map((secret) => secret.name), "Agents secret");

    if (collections === "strict") {
      const desiredNames = new Set(secrets.map((secret) => secret.name));

      for (const secret of existing.secrets) {
        if (!desiredNames.has(secret) && !skippedSecrets.has(secret)) {
          operations.push({ type: "remove-agents-secret", secret });
        }
      }
    }

    // As with Actions secrets, GitHub never returns values, so every declared
    // secret is written on each apply.
    for (const secret of secrets) {
      if (skippedSecrets.has(secret.name)) continue;
      operations.push({ type: "set-agents-secret", secret });
    }
  }

  if (desired.agents.variables !== undefined) {
    const variables = desired.agents.variables;
    const skippedVariables = skippedNames("variable");
    assertUnique(variables.map((item) => item.name), "Agents variable");

    if (collections === "strict") {
      const desiredNames = new Set(variables.map((item) => item.name));

      for (const variable of existing.variables) {
        if (
          !desiredNames.has(variable.name) &&
          !skippedVariables.has(variable.name)
        ) {
          operations.push({
            type: "remove-agents-variable",
            name: variable.name,
          });
        }
      }
    }

    const currentByName = new Map(
      existing.variables.map((item) => [item.name, item]),
    );

    for (const variable of variables) {
      if (skippedVariables.has(variable.name)) continue;
      const actual = currentByName.get(variable.name);

      if (!actual || actual.value !== variable.value) {
        operations.push({ type: "set-agents-variable", variable });
      }
    }
  }
}

function planRulesets(
  current: CurrentState,
  desired: DesiredState,
  operations: Operation[],
  collections: CollectionManagementMode,
): void {
  if (desired.rulesets === undefined) {
    return;
  }

  assertUnique(desired.rulesets.map((item) => item.name), "ruleset");

  const desiredNames = new Set(desired.rulesets.map((item) => item.name));

  if (collections === "strict") {
    for (const ruleset of current.rulesets) {
      if (!desiredNames.has(ruleset.name)) {
        operations.push({
          type: "delete-ruleset",
          id: ruleset.id,
          name: ruleset.name,
        });
      }
    }
  }

  const currentByName = new Map(
    current.rulesets.map((item) => [item.name, item]),
  );

  for (const ruleset of desired.rulesets) {
    const actual = currentByName.get(ruleset.name);

    if (!actual) {
      operations.push({
        type: "create-ruleset",
        ruleset: materializeRuleset(ruleset),
      });

      continue;
    }

    const changes = diffRuleset(actual, ruleset, collections);

    if (changes) {
      operations.push({
        type: "update-ruleset",
        id: actual.id,
        changes,
      });
    }
  }
}

function planEnvironments(
  current: CurrentState,
  desired: DesiredState,
  operations: Operation[],
  collections: CollectionManagementMode,
  skipped: readonly RuntimeReference[],
): void {
  if (desired.environments === undefined) {
    return;
  }

  assertUnique(desired.environments.map((item) => item.name), "environment");

  for (const environment of desired.environments) {
    if (environment.secrets !== undefined) {
      assertUnique(
        environment.secrets.map((secret) => secret.name),
        "environment secret",
      );
    }

    if (environment.variables !== undefined) {
      assertUnique(
        environment.variables.map((item) => item.name),
        "environment variable",
      );
    }
  }

  const desiredNames = new Set(desired.environments.map((item) => item.name));

  if (collections === "strict") {
    for (const environment of current.environments) {
      if (
        !desiredNames.has(environment.name) &&
        !(desired.secretsExcluded && environment.secrets.length > 0)
      ) {
        operations.push({
          type: "delete-environment",
          name: environment.name,
        });
      }
    }
  }

  const currentByName = new Map(
    current.environments.map((item) => [item.name, item]),
  );

  for (const environment of desired.environments) {
    const actual = currentByName.get(environment.name);
    const skippedSecrets = new Set(
      skipped.filter((reference) =>
        reference.environment === environment.name &&
        reference.kind === "secret"
      ).map((reference) => reference.target),
    );
    const skippedVariables = new Set(
      skipped.filter((reference) =>
        reference.environment === environment.name &&
        reference.kind === "variable"
      ).map((reference) => reference.target),
    );
    const filteredEnvironment: DesiredEnvironment = {
      name: environment.name,
      ...(environment.secrets !== undefined &&
        (skippedSecrets.size === 0 || collections === "strict" ||
          environment.secrets.some((secret) =>
            !skippedSecrets.has(secret.name)
          )) &&
        {
          secrets: environment.secrets.filter((secret) =>
            !skippedSecrets.has(secret.name)
          ),
        }),
      ...(environment.variables !== undefined &&
        (skippedVariables.size === 0 || collections === "strict" ||
          environment.variables.some((variable) =>
            !skippedVariables.has(variable.name)
          )) &&
        {
          variables: environment.variables.filter((variable) =>
            !skippedVariables.has(variable.name)
          ),
        }),
    };

    if (!actual) {
      if (
        skipped.some((reference) =>
          reference.environment === environment.name
        ) &&
        (filteredEnvironment.secrets?.length ?? 0) === 0 &&
        (filteredEnvironment.variables?.length ?? 0) === 0
      ) {
        continue;
      }

      operations.push({
        type: "create-environment",
        environment: materializeEnvironment(
          filteredEnvironment,
          !desired.secretsExcluded,
        ),
        ...(skippedSecrets.size > 0 && {
          preserveSecrets: [...skippedSecrets].sort(),
        }),
        ...(skippedVariables.size > 0 && {
          preserveVariables: [...skippedVariables].sort(),
        }),
      });

      continue;
    }

    const managedActual = {
      ...actual,
      secrets: actual.secrets.filter((name) => !skippedSecrets.has(name)),
      variables: actual.variables.filter((variable) =>
        !skippedVariables.has(variable.name)
      ),
    };
    if (
      environmentNeedsUpdate(managedActual, filteredEnvironment, collections)
    ) {
      operations.push({
        type: "update-environment",
        environment: filteredEnvironment,
        collections,
        ...(collections === "strict" && skippedSecrets.size > 0 && {
          preserveSecrets: [...skippedSecrets].sort(),
        }),
        ...(collections === "strict" && skippedVariables.size > 0 && {
          preserveVariables: [...skippedVariables].sort(),
        }),
      });
    }
  }
}

function planFiles(
  current: CurrentState,
  desired: DesiredState,
  operations: Operation[],
): void {
  if (desired.files === undefined) {
    return;
  }

  operations.push(...buildFileOperations(current.files, desired.files));
}

/** Compute the complete managed-file delta against a target snapshot. */
export function buildFileOperations(
  current: readonly CurrentFile[],
  desired: readonly DesiredFile[],
): Extract<
  Operation,
  { type: "create-file" | "update-file" | "delete-file" }
>[] {
  const operations: Extract<
    Operation,
    { type: "create-file" | "update-file" | "delete-file" }
  >[] = [];

  assertUnique(desired.map((item) => item.path), "file");

  const currentByPath = new Map(current.map((item) => [item.path, item]));

  for (const file of desired) {
    const actual = currentByPath.get(file.path);

    if (file.ensure === "absent") {
      if (actual) {
        operations.push({
          type: "delete-file",
          path: file.path,
          sha: actual.sha,
        });
      }

      continue;
    }

    if (!actual) {
      operations.push({
        type: "create-file",
        file,
      });

      continue;
    }

    if (
      file.ensure === "exact" &&
      normalizeLineEndings(actual.content) !==
        normalizeLineEndings(file.content)
    ) {
      operations.push({
        type: "update-file",
        sha: actual.sha,
        file,
      });
    }
  }
  return operations;
}

function normalizeLineEndings(content: string): string {
  return content.replace(/\r\n?/g, "\n");
}

/** Build apply evaluations for the operations in a plan. */
export function buildApplyEvaluations(
  desired: DesiredState,
  operations: readonly Operation[],
  current?: CurrentState,
  options: { readonly scope?: ReconciliationScope } = {},
): readonly ApplyEvaluation[] {
  const evaluations = operations.map((operation) =>
    operationEvaluation(operation, current)
  );
  const has = (predicate: (operation: Operation) => boolean) =>
    operations.some(predicate);
  const deferredSettings = options.scope === "github-only" &&
      (current?.history?.initialized === false ||
        current?.bootstrapBranchPending !== undefined)
    ? [
      ...(desired.settings?.defaultBranch !== undefined
        ? ["defaultBranch"]
        : []),
      ...(desired.settings?.archived === true ? ["archived"] : []),
    ]
    : [];
  if (deferredSettings.length > 0) {
    evaluations.push({
      type: "repository-settings",
      details: {
        fields: deferredSettings,
        deferred: true,
        deferredReason: "until Git content bootstrap completes",
      },
    });
  }

  if (
    desired.settings !== undefined &&
    !has((operation) => operation.type === "update-repository-settings") &&
    deferredSettings.length === 0
  ) {
    evaluations.push({
      type: "repository-settings",
      details: {},
    });
  }

  if (desired.customProperties !== undefined) {
    for (const [name, value] of Object.entries(desired.customProperties)) {
      if (
        !has((operation) =>
          operation.type === "set-custom-property" && operation.name === name
        )
      ) {
        evaluations.push({
          type: "custom-property",
          details: { name, value },
        });
      }
    }
  }

  if (desired.actions !== undefined) {
    const ownsSettings = desired.actions.enabled !== undefined ||
      desired.actions.allowedActions !== undefined ||
      desired.actions.shaPinningRequired !== undefined ||
      desired.actions.selectedActions !== undefined;

    if (
      ownsSettings &&
      !has((operation) => operation.type === "update-actions-settings")
    ) {
      evaluations.push({
        type: "actions-settings",
        details: {},
      });
    }

    if (
      desired.actions.oidc !== undefined &&
      !has((operation) => operation.type === "update-actions-oidc")
    ) {
      evaluations.push({
        type: "actions-oidc",
        details: {},
      });
    }

    for (const variable of desired.actions.variables ?? []) {
      if (
        !has((operation) =>
          operation.type === "set-actions-variable" &&
          operation.variable.name === variable.name
        )
      ) {
        evaluations.push({
          type: "actions-variable",
          details: { name: variable.name },
        });
      }
    }
  }

  for (const variable of desired.agents?.variables ?? []) {
    if (
      !has((operation) =>
        operation.type === "set-agents-variable" &&
        operation.variable.name === variable.name
      )
    ) {
      evaluations.push({
        type: "agents-variable",
        details: { name: variable.name },
      });
    }
  }

  for (const label of desired.labels ?? []) {
    if (
      !has((operation) =>
        (operation.type === "create-label" ||
          operation.type === "update-label") &&
        operation.label.name.toLowerCase() === label.name.toLowerCase()
      )
    ) {
      evaluations.push({ type: "label", details: { name: label.name } });
    }
  }

  for (const permission of desired.teams ?? []) {
    if (
      !has((operation) =>
        operation.type === "set-team-permission" &&
        operation.permission.team === permission.team
      )
    ) {
      evaluations.push({
        type: "team-permission",
        details: {
          team: permission.team,
          permission: permission.permission.name,
          permissionKind: permission.permission.kind,
        },
      });
    }
  }

  for (const ruleset of desired.rulesets ?? []) {
    if (
      !has((operation) =>
        (
          operation.type === "create-ruleset" &&
          operation.ruleset.name === ruleset.name
        ) ||
        (
          operation.type === "update-ruleset" &&
          operation.changes.name === ruleset.name
        )
      )
    ) {
      evaluations.push({
        type: "ruleset",
        details: {
          name: ruleset.name,
          ...((current?.history?.initialized === false ||
            current?.bootstrapFile !== undefined) &&
            (options.scope === "github-only" ||
              desired.fileDelivery !== "direct") &&
            { deferred: true }),
          ...(options.scope === "github-only" &&
            (current?.history?.initialized === false ||
              current?.bootstrapBranchPending !== undefined) &&
            {
              deferred: true,
              deferredReason: "until Git content bootstrap completes",
            }),
        },
      });
    }
  }

  for (const environment of desired.environments ?? []) {
    if (
      !has((operation) => (
        (operation.type === "create-environment" ||
          operation.type === "update-environment") &&
        operation.environment.name === environment.name
      ))
    ) {
      evaluations.push({
        type: "environment",
        details: { name: environment.name },
      });
    }
  }

  for (const file of desired.files ?? []) {
    if (
      !has((operation) =>
        (
            operation.type === "create-file" ||
            operation.type === "update-file"
          ) && operation.file.path === file.path ||
        operation.type === "delete-file" && operation.path === file.path
      )
    ) {
      evaluations.push({
        type: "file",
        details: {
          path: file.path,
          ensure: file.ensure,
          ...(options.scope === "github-only" && { deferred: true }),
        },
      });
    }
  }

  return evaluations;
}

function operationEvaluation(
  operation: Operation,
  current?: CurrentState,
): ApplyEvaluation {
  switch (operation.type) {
    case "cleanup-repository-bootstrap":
      return {
        type: "bootstrap-cleanup",
        details: { action: "remove" },
        operation,
      };
    case "initialize-repository":
      return {
        type: "repository-initialization",
        details: { branch: operation.branch },
        operation,
      };
    case "update-repository-settings":
      return {
        type: "repository-settings",
        details: {
          settings: operation.settings,
          action: "update",
          ...(current !== undefined && {
            changes: settingChanges(operation.settings, current.settings),
          }),
        },
        operation,
      };
    case "set-custom-property":
      return {
        type: "custom-property",
        details: {
          name: operation.name,
          value: operation.value,
          action: operation.value === null ? "remove" : "set",
        },
        operation,
      };
    case "update-actions-settings":
      return {
        type: "actions-settings",
        details: {
          settings: operation.settings,
          action: "update",
          ...(current !== undefined && {
            changes: settingChanges(operation.settings, current.actions),
          }),
        },
        operation,
      };
    case "update-actions-oidc":
      return {
        type: "actions-oidc",
        details: {
          settings: operation.settings,
          action: "update",
          ...(current !== undefined && {
            changes: settingChanges(operation.settings, current.actions.oidc),
          }),
        },
        operation,
      };
    case "set-actions-variable":
      return {
        type: "actions-variable",
        details: {
          name: operation.variable.name,
          action: current === undefined ||
              current.actions.variables.some((variable) =>
                variable.name === operation.variable.name
              )
            ? "update"
            : "create",
        },
        operation,
      };
    case "remove-actions-variable":
      return {
        type: "actions-variable",
        details: { name: operation.name, action: "remove" },
        operation,
      };
    case "set-actions-secret":
      return {
        type: "actions-secret",
        details: { name: operation.secret.name, action: "set" },
        operation,
      };
    case "remove-actions-secret":
      return {
        type: "actions-secret",
        details: { name: operation.secret, action: "remove" },
        operation,
      };
    case "set-dependabot-secret":
      return {
        type: "dependabot-secret",
        details: { name: operation.secret.name, action: "set" },
        operation,
      };
    case "remove-dependabot-secret":
      return {
        type: "dependabot-secret",
        details: { name: operation.secret, action: "remove" },
        operation,
      };
    case "set-agents-variable":
      return {
        type: "agents-variable",
        details: {
          name: operation.variable.name,
          action: current === undefined ||
              (current.agents?.variables ?? []).some((variable) =>
                variable.name === operation.variable.name
              )
            ? "update"
            : "create",
        },
        operation,
      };
    case "remove-agents-variable":
      return {
        type: "agents-variable",
        details: { name: operation.name, action: "remove" },
        operation,
      };
    case "set-agents-secret":
      return {
        type: "agents-secret",
        details: { name: operation.secret.name, action: "set" },
        operation,
      };
    case "remove-agents-secret":
      return {
        type: "agents-secret",
        details: { name: operation.secret, action: "remove" },
        operation,
      };
    case "create-label":
    case "update-label":
      return {
        type: "label",
        details: {
          ...operation.label,
          action: operation.type === "create-label" ? "create" : "update",
        },
        operation,
      };
    case "delete-label":
      return {
        type: "label",
        details: { name: operation.name, action: "delete" },
        operation,
      };
    case "set-team-permission": {
      const currentPermission = current?.teams.find((permission) =>
        permission.team === operation.permission.team
      )?.permission;
      return {
        type: "team-permission",
        details: {
          team: operation.permission.team,
          permission: operation.permission.permission.name,
          permissionKind: operation.permission.permission.kind,
          ...(currentPermission === undefined
            ? { action: current === undefined ? "set" : "grant" }
            : {
              action: "change",
              beforePermission: currentPermission.name,
              beforePermissionKind: currentPermission.kind,
            }),
        },
        operation,
      };
    }
    case "remove-team-permission":
      return {
        type: "team-permission",
        details: { team: operation.team, action: "remove" },
        operation,
      };
    case "create-ruleset":
      return {
        type: "ruleset",
        details: { name: operation.ruleset.name, action: "create" },
        operation,
      };
    case "update-ruleset":
      return {
        type: "ruleset",
        details: { name: operation.changes.name, action: "update" },
        operation,
      };
    case "delete-ruleset":
      return {
        type: "ruleset",
        details: { name: operation.name, action: "delete" },
        operation,
      };
    case "create-environment":
      return {
        type: "environment",
        details: { name: operation.environment.name, action: "create" },
        operation,
      };
    case "update-environment":
      return {
        type: "environment",
        details: { name: operation.environment.name, action: "update" },
        operation,
      };
    case "delete-environment":
      return {
        type: "environment",
        details: { name: operation.name, action: "delete" },
        operation,
      };
    case "create-file":
      return {
        type: "file",
        details: { path: operation.file.path, action: "create" },
        operation,
      };
    case "update-file":
      return {
        type: "file",
        details: { path: operation.file.path, action: "update" },
        operation,
      };
    case "delete-file":
      return {
        type: "file",
        details: { path: operation.path, action: "remove" },
        operation,
      };
  }
}

function settingChanges(
  desired: unknown,
  current: unknown,
): readonly {
  readonly path: string;
  readonly before?: unknown;
  readonly beforeSet: boolean;
  readonly after: unknown;
}[] {
  return flattenSettings(desired).map(([path, after]) => {
    const before = readSetting(current, path);
    const beforeSet = before.set && before.value !== undefined;
    return {
      path,
      ...(beforeSet && { before: before.value }),
      beforeSet,
      after,
    };
  });
}

function flattenSettings(
  value: unknown,
  prefix = "",
): readonly [string, unknown][] {
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    return [[prefix, value]];
  }

  return Object.entries(value as Record<string, unknown>).flatMap((
    [key, child],
  ) => {
    const path = prefix.length === 0 ? key : prefix + "." + key;
    return child !== null && typeof child === "object" &&
        !Array.isArray(child)
      ? flattenSettings(child, path)
      : [[path, child] as [string, unknown]];
  });
}

function readSetting(
  value: unknown,
  path: string,
): { readonly set: boolean; readonly value?: unknown } {
  let current = value;
  for (const segment of path.split(".")) {
    if (
      current === null || typeof current !== "object" ||
      !Object.hasOwn(current, segment)
    ) {
      return { set: false };
    }
    current = Reflect.get(current, segment);
  }
  return { set: true, value: current };
}

/** Build repository-setting operations for current and desired state. */
export function diffRepositorySettings(
  current: CurrentRepositorySettings,
  desired: DesiredRepositorySettings,
  options: { readonly offlineValidation?: boolean } = {},
): DesiredRepositorySettings | undefined {
  const changes: Record<string, unknown> = {};

  copyChangedScalar(current, desired, changes, "description");
  copyChangedScalar(current, desired, changes, "website");

  if (
    desired.topics !== undefined &&
    !equalUnorderedStrings(current.topics, desired.topics)
  ) {
    changes.topics = desired.topics;
  }

  copyChangedScalar(current, desired, changes, "visibility");
  copyChangedScalar(current, desired, changes, "hasIssues");
  copyChangedScalar(current, desired, changes, "hasProjects");
  copyChangedScalar(current, desired, changes, "hasWiki");
  copyChangedScalar(current, desired, changes, "hasDiscussions");
  copyChangedScalar(current, desired, changes, "hasPullRequests");
  copyChangedScalar(
    current,
    desired,
    changes,
    "pullRequestCreationPolicy",
  );
  copyChangedScalar(current, desired, changes, "isTemplate");
  copyChangedScalar(current, desired, changes, "defaultBranch");
  copyChangedScalar(current, desired, changes, "archived");
  copyChangedScalar(current, desired, changes, "allowForking");
  copyChangedScalar(
    current,
    desired,
    changes,
    "webCommitSignoffRequired",
  );

  if (desired.merge) {
    const merge = diffMergeSettings(
      current.merge,
      desired.merge,
      current.name,
      options.offlineValidation ?? false,
    );

    if (merge) {
      changes.merge = merge;
    }
  }

  if (desired.securityAndAnalysis) {
    const securityAndAnalysis = diffSecurityAndAnalysis(
      current.securityAndAnalysis,
      desired.securityAndAnalysis,
    );

    if (securityAndAnalysis) {
      changes.securityAndAnalysis = securityAndAnalysis;
    }
  }

  return Object.keys(changes).length > 0
    ? changes as DesiredRepositorySettings
    : undefined;
}

function diffMergeSettings(
  current: CurrentRepositorySettings["merge"],
  desired: DesiredMergeSettings,
  repository: string,
  offlineValidation: boolean,
): DesiredMergeSettings | undefined {
  if (
    desired.squashMergeCommitTitle !== undefined ||
    desired.squashMergeCommitMessage !== undefined
  ) {
    const title = desired.squashMergeCommitTitle ??
      current.squashMergeCommitTitle;
    const message = desired.squashMergeCommitMessage ??
      current.squashMergeCommitMessage;
    if (
      title === "commit-or-pull-request-title" &&
      message !== "commit-messages"
    ) {
      throw new Error(
        "Repository " + repository +
          ": invalid squash merge title/message combination. " +
          (offlineValidation
            ? "Configured: " + title + " / " + message + ". "
            : "Current: " + current.squashMergeCommitTitle + " / " +
              current.squashMergeCommitMessage + "; effective: " + title +
              " / " + message + ". ") +
          "Supported combinations: " +
          "pull-request-title / pull-request-body, pull-request-title / blank, " +
          "pull-request-title / commit-messages, " +
          "commit-or-pull-request-title / commit-messages. " +
          "Explicitly configure both settings, for example: " +
          "merge: { squash_commit_title: pull-request-title, squash_commit_message: blank }.",
      );
    }
  }

  const changes: Record<string, unknown> = {};

  copyChangedScalar(current, desired, changes, "allowSquashMerge");
  copyChangedScalar(current, desired, changes, "allowMergeCommit");
  copyChangedScalar(current, desired, changes, "allowRebaseMerge");
  copyChangedScalar(current, desired, changes, "allowAutoMerge");
  copyChangedScalar(current, desired, changes, "allowUpdateBranch");
  copyChangedScalar(current, desired, changes, "deleteBranchOnMerge");
  copyChangedScalar(
    current,
    desired,
    changes,
    "squashMergeCommitTitle",
  );
  copyChangedScalar(
    current,
    desired,
    changes,
    "squashMergeCommitMessage",
  );
  copyChangedScalar(current, desired, changes, "mergeCommitTitle");
  copyChangedScalar(current, desired, changes, "mergeCommitMessage");

  return Object.keys(changes).length > 0
    ? changes as DesiredMergeSettings
    : undefined;
}

function diffSecurityAndAnalysis(
  current: CurrentRepositorySettings["securityAndAnalysis"],
  desired: DesiredSecurityAndAnalysis,
): DesiredSecurityAndAnalysis | undefined {
  const changes: Record<string, unknown> = {};

  copyChangedScalar(current, desired, changes, "advancedSecurity");
  copyChangedScalar(current, desired, changes, "codeSecurity");
  copyChangedScalar(current, desired, changes, "secretScanning");
  copyChangedScalar(
    current,
    desired,
    changes,
    "secretScanningPushProtection",
  );
  copyChangedScalar(
    current,
    desired,
    changes,
    "secretScanningAiDetection",
  );

  return Object.keys(changes).length > 0
    ? changes as DesiredSecurityAndAnalysis
    : undefined;
}

function diffActionsSettings(
  current: CurrentActionsSettings,
  desired: DesiredActionsSettings,
): DesiredActionsSettings | undefined {
  const changes: Record<string, unknown> = {};

  copyChangedScalar(current, desired, changes, "enabled");
  copyChangedScalar(current, desired, changes, "allowedActions");
  copyChangedScalar(current, desired, changes, "shaPinningRequired");

  if (desired.selectedActions) {
    if (
      current.allowedActions !== "selected" &&
      (
        desired.selectedActions.githubOwnedAllowed === undefined ||
        desired.selectedActions.verifiedAllowed === undefined ||
        desired.selectedActions.patternsAllowed === undefined
      )
    ) {
      throw new Error(
        "Selected Actions settings must be complete when enabling selected actions",
      );
    }

    if (
      desired.allowedActions === undefined &&
      current.allowedActions !== "selected"
    ) {
      changes.allowedActions = "selected";
    }

    const selectedChanges: Record<string, unknown> = {};
    const actual = current.selectedActions;

    if (
      desired.selectedActions.githubOwnedAllowed !== undefined &&
      desired.selectedActions.githubOwnedAllowed !== actual?.githubOwnedAllowed
    ) {
      selectedChanges.githubOwnedAllowed =
        desired.selectedActions.githubOwnedAllowed;
    }

    if (
      desired.selectedActions.verifiedAllowed !== undefined &&
      desired.selectedActions.verifiedAllowed !== actual?.verifiedAllowed
    ) {
      selectedChanges.verifiedAllowed = desired.selectedActions.verifiedAllowed;
    }

    if (
      desired.selectedActions.patternsAllowed !== undefined &&
      (
        !actual ||
        !equalUnorderedStrings(
          actual.patternsAllowed,
          desired.selectedActions.patternsAllowed,
        )
      )
    ) {
      selectedChanges.patternsAllowed = desired.selectedActions.patternsAllowed;
    }

    if (Object.keys(selectedChanges).length > 0) {
      changes.selectedActions = selectedChanges;
    }
  }

  return Object.keys(changes).length > 0
    ? changes as DesiredActionsSettings
    : undefined;
}

function diffActionsOidc(
  current: CurrentActionsSettings["oidc"],
  desired: DesiredActionsOidcSettings,
): DesiredActionsOidcSettings | undefined {
  const changes: Record<string, unknown> = {};

  if (
    desired.subjectClaimTemplate !== undefined &&
    !deepEqual(current.subjectClaimTemplate, desired.subjectClaimTemplate)
  ) {
    changes.subjectClaimTemplate = desired.subjectClaimTemplate;
  }

  copyChangedScalar(current, desired, changes, "immutableSubject");

  return Object.keys(changes).length > 0
    ? changes as DesiredActionsOidcSettings
    : undefined;
}

function diffRuleset(
  current: CurrentRuleset,
  desired: DesiredRuleset,
  collections: CollectionManagementMode,
): DesiredRuleset | undefined {
  const changes: Record<string, unknown> = {
    name: desired.name,
  };

  copyChangedScalar(current, desired, changes, "target");
  copyChangedScalar(current, desired, changes, "enforcement");

  if (
    desired.bypassActors !== undefined &&
    !deepEqual(current.bypassActors, desired.bypassActors)
  ) {
    changes.bypassActors = desired.bypassActors;
  }

  const effectiveTarget = desired.target ?? current.target;

  if (desired.conditions !== undefined && effectiveTarget === "push") {
    throw new Error(
      "Push ruleset " + desired.name + " cannot declare ref conditions",
    );
  }

  if (effectiveTarget !== "push") {
    const currentConditions = current.target === "push"
      ? {
        refName: {
          include: [],
          exclude: [],
        },
      }
      : current.conditions;

    if (desired.conditions !== undefined || current.target === "push") {
      const merged = desired.conditions === undefined
        ? currentConditions
        : mergeOwned(currentConditions, desired.conditions);

      if (current.target === "push" || !deepEqual(currentConditions, merged)) {
        changes.conditions = merged;
      }
    }
  }

  if (desired.rules !== undefined) {
    const merged = mergeRules(
      current.rules,
      desired.rules,
      collections,
      effectiveTarget,
    );

    if (!deepEqual(current.rules, merged)) {
      changes.rules = merged;
    }
  }

  if (
    changes.target === undefined &&
    (changes.rules !== undefined || changes.conditions !== undefined)
  ) {
    changes.target = effectiveTarget;
  }

  if (changes.target !== undefined && changes.rules === undefined) {
    changes.rules = current.rules.map((rule) =>
      materializeRule(rule, effectiveTarget)
    );
  }

  return Object.keys(changes).length > 1
    ? changes as unknown as DesiredRuleset
    : undefined;
}

function materializeRuleset(desired: DesiredRuleset): RulesetDefinition {
  if (!desired.target) {
    throw new Error(
      "Ruleset " + desired.name + " requires target when it does not exist",
    );
  }

  const target = desired.target;

  if (!desired.enforcement) {
    throw new Error(
      "Ruleset " + desired.name +
        " requires enforcement when it does not exist",
    );
  }

  const bypassActors = desired.bypassActors ?? [];
  const rules = desired.rules ?? [];

  assertUnique(rules.map((rule) => rule.type), "ruleset rule type");

  if (target === "push") {
    if (desired.conditions !== undefined) {
      throw new Error(
        "Push ruleset " + desired.name + " cannot declare ref conditions",
      );
    }

    return {
      name: desired.name,
      target,
      enforcement: desired.enforcement,
      bypassActors,
      rules: rules.map((rule) =>
        materializeRule(rule, "push")
      ) as readonly CurrentPushRule[],
    };
  }

  const refName = desired.conditions?.refName;

  if (!refName) {
    throw new Error(
      "Ruleset " + desired.name +
        " requires conditions.refName when it does not exist",
    );
  }

  return {
    name: desired.name,
    target,
    enforcement: desired.enforcement,
    bypassActors,
    conditions: {
      refName: {
        include: refName.include ?? [],
        exclude: refName.exclude ?? [],
      },
    },
    rules: rules.map((rule) =>
      materializeRule(rule, target)
    ) as readonly CurrentRefRule[],
  };
}

function mergeRules(
  current: readonly (CurrentRefRule | CurrentPushRule)[],
  desired: readonly DesiredRulesetRule[],
  collections: CollectionManagementMode,
  target: "branch" | "tag" | "push",
): readonly DesiredRulesetRule[] {
  if (desired.length === 0) {
    return collections === "strict"
      ? []
      : current.map((rule) => materializeRule(rule, target));
  }

  assertUnique(desired.map((rule) => rule.type), "ruleset rule type");

  const result = collections === "strict"
    ? []
    : current.map((rule) => structuredClone(rule)) as unknown[];
  const indexByType = new Map(
    current.map((rule, index) => [rule.type, index]),
  );

  for (const rule of desired) {
    const index = indexByType.get(rule.type);

    if (index === undefined) {
      result.push(materializeRule(rule, target));
      continue;
    }

    if (collections === "strict") {
      result.push(mergeOwned(current[index], rule));
    } else {
      result[index] = mergeOwned(result[index], rule);
    }
  }

  return result.map((rule) =>
    materializeRule(rule as DesiredRulesetRule, target)
  );
}

function materializeRule(
  rule: DesiredRulesetRule,
  target: "branch" | "tag" | "push",
): CurrentRefRule | CurrentPushRule {
  const pushTypes = new Set([
    "file-path-restriction",
    "max-file-path-length",
    "file-extension-restriction",
    "max-file-size",
  ]);
  const isPush = pushTypes.has(rule.type);

  if ((target === "push") !== isPush) {
    throw new Error(
      "Rule " + rule.type + " is not valid for " + target + " rulesets",
    );
  }

  switch (rule.type) {
    case "creation":
    case "deletion":
    case "required-linear-history":
    case "required-signatures":
    case "non-fast-forward":
    case "license-compliance-scanning":
      return rule;

    case "update":
      requireRuleFields(rule, ["updateAllowsFetchAndMerge"]);
      return rule as CurrentRefRule;

    case "merge-queue":
      requireRuleFields(rule, [
        "checkResponseTimeoutMinutes",
        "groupingStrategy",
        "maxEntriesToBuild",
        "maxEntriesToMerge",
        "mergeMethod",
        "minEntriesToMerge",
        "minEntriesToMergeWaitMinutes",
      ]);
      return rule as CurrentRefRule;

    case "required-deployments":
      requireRuleFields(rule, ["environments"]);
      return rule as CurrentRefRule;

    case "pull-request": {
      requireRuleFields(rule, ["allowedMergeMethods"]);
      rejectNullRuleFields(rule, [
        "dismissStaleReviewsOnPush",
        "requireCodeOwnerReview",
        "requireLastPushApproval",
        "requiredApprovingReviewCount",
        "requiredReviewThreadResolution",
        "requiredReviewers",
      ]);

      const restriction = rule.dismissalRestriction;
      if (
        restriction !== undefined &&
        (restriction === null ||
          restriction.enabled == null ||
          restriction.allowedActors == null)
      ) {
        throw new Error(
          "Rule pull-request requires complete dismissalRestriction",
        );
      }
      const dismissalRestriction = {
        ...restriction,
        enabled: restriction?.enabled ?? false,
        allowedActors: restriction?.allowedActors ?? [],
      };

      const requiredReviewers = rule.requiredReviewers ?? [];

      assertCompleteObjects(
        "pull-request dismissal actor",
        dismissalRestriction.allowedActors,
        ["id", "type"],
      );
      assertCompleteObjects(
        "pull-request required reviewer",
        requiredReviewers,
        ["reviewerTeamId", "filePatterns", "minimumApprovals"],
      );

      return {
        ...rule,
        type: "pull-request",
        allowedMergeMethods: rule.allowedMergeMethods!,
        dismissStaleReviewsOnPush: rule.dismissStaleReviewsOnPush ?? false,
        dismissalRestriction,
        requireCodeOwnerReview: rule.requireCodeOwnerReview ?? false,
        requireLastPushApproval: rule.requireLastPushApproval ?? false,
        requiredApprovingReviewCount: rule.requiredApprovingReviewCount ?? 0,
        requiredReviewThreadResolution: rule.requiredReviewThreadResolution ??
          false,
        requiredReviewers,
      };
    }

    case "required-status-checks":
      requireRuleFields(rule, ["doNotEnforceOnCreate", "checks", "strict"]);
      assertCompleteObjects(
        "required status check",
        rule.checks ?? [],
        ["context"],
      );
      return rule as CurrentRefRule;

    case "commit-message-pattern":
    case "commit-author-email-pattern":
    case "committer-email-pattern":
    case "branch-name-pattern":
    case "tag-name-pattern":
      requireRuleFields(rule, ["operator", "pattern"]);
      return rule as CurrentRefRule;

    case "workflows":
      requireRuleFields(rule, ["doNotEnforceOnCreate", "workflows"]);
      assertCompleteObjects(
        "required workflow",
        rule.workflows ?? [],
        ["path", "repositoryId"],
      );
      return rule as CurrentRefRule;

    case "code-scanning":
      requireRuleFields(rule, ["tools"]);
      assertCompleteObjects(
        "code scanning tool",
        rule.tools ?? [],
        ["tool", "alertsThreshold", "securityAlertsThreshold"],
      );
      return rule as CurrentRefRule;

    case "code-quality":
      requireRuleFields(rule, ["severity"]);
      return rule as CurrentRefRule;

    case "code-coverage":
      return rule as CurrentRefRule;

    case "copilot-code-review":
      requireRuleFields(rule, ["reviewDraftPullRequests", "reviewOnPush"]);
      return rule as CurrentRefRule;

    case "file-path-restriction":
      requireRuleFields(rule, ["restrictedFilePaths"]);
      return rule as CurrentPushRule;

    case "max-file-path-length":
      requireRuleFields(rule, ["maxFilePathLength"]);
      return rule as CurrentPushRule;

    case "file-extension-restriction":
      requireRuleFields(rule, ["restrictedFileExtensions"]);
      return rule as CurrentPushRule;

    case "max-file-size":
      requireRuleFields(rule, ["maxFileSizeMb"]);
      return rule as CurrentPushRule;

    default:
      throw new Error(
        "Unsupported ruleset rule type: " +
          String(Reflect.get(rule as unknown as object, "type")),
      );
  }
}

function rejectNullRuleFields(
  rule: DesiredRulesetRule,
  fields: readonly string[],
): void {
  for (const field of fields) {
    if (Reflect.get(rule, field) === null) {
      throw new Error(
        "Rule " + rule.type + " does not allow null " + field,
      );
    }
  }
}

function requireRuleFields(
  rule: DesiredRulesetRule,
  fields: readonly string[],
): void {
  for (const field of fields) {
    if (Reflect.get(rule, field) == null) {
      throw new Error(
        "Rule " + rule.type + " requires " + field,
      );
    }
  }
}

function assertCompleteObjects(
  resource: string,
  values: readonly object[],
  fields: readonly string[],
): void {
  for (const [index, value] of values.entries()) {
    if (value === null || typeof value !== "object") {
      throw new Error(resource + " at index " + index + " must be an object");
    }

    for (const field of fields) {
      if (Reflect.get(value, field) == null) {
        throw new Error(
          resource + " at index " + index + " requires " + field,
        );
      }
    }
  }
}

function environmentNeedsUpdate(
  current: Environment,
  desired: DesiredEnvironment,
  collections: CollectionManagementMode,
): boolean {
  if (desired.secrets !== undefined) {
    if (desired.secrets.length > 0) {
      return true;
    }

    if (current.secrets.length > 0) {
      return true;
    }
  }

  if (desired.variables === undefined) {
    return false;
  }

  if (desired.variables.length === 0) {
    return current.variables.length > 0;
  }

  if (collections === "strict") {
    return !equalVariables(current.variables, desired.variables);
  }

  const currentByName = new Map(
    current.variables.map((item) => [item.name, item.value]),
  );

  return desired.variables.some((item) =>
    currentByName.get(item.name) !== item.value
  );
}

function materializeEnvironment(
  desired: DesiredEnvironment,
  includeSecrets = true,
): DesiredEnvironment {
  return {
    name: desired.name,
    ...(includeSecrets && { secrets: desired.secrets ?? [] }),
    variables: desired.variables ?? [],
  };
}

function equalVariables(
  left: readonly Variable[],
  right: readonly Variable[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  const leftByName = new Map(left.map((item) => [item.name, item.value]));

  return right.every((item) => leftByName.get(item.name) === item.value);
}

function equalPermission(
  left: RepositoryPermission,
  right: RepositoryPermission,
): boolean {
  return left.kind === right.kind && left.name === right.name;
}

function copyChangedScalar(
  current: object,
  desired: object,
  changes: Record<string, unknown>,
  key: string,
): void {
  const currentValue = Reflect.get(current, key);
  const desiredValue = Reflect.get(desired, key);

  if (desiredValue !== undefined && desiredValue !== currentValue) {
    changes[key] = desiredValue;
  }
}

function equalUnorderedStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }

  const leftSorted = [...left].sort();
  const rightSorted = [...right].sort();

  return leftSorted.every((value, index) => value === rightSorted[index]);
}

function deepEqual(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalize(left)) ===
    JSON.stringify(canonicalize(right));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }

  if (value === null || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonicalize(child)]),
  );
}

function mergeOwned(current: unknown, desired: unknown): unknown {
  if (Array.isArray(desired)) {
    return structuredClone(desired);
  }

  if (
    desired === null ||
    typeof desired !== "object" ||
    current === null ||
    typeof current !== "object" ||
    Array.isArray(current)
  ) {
    return structuredClone(desired);
  }

  const result = structuredClone(current) as Record<string, unknown>;

  for (
    const [key, value] of Object.entries(desired as Record<string, unknown>)
  ) {
    result[key] = value === undefined
      ? result[key]
      : mergeOwned(result[key], value);
  }

  return result;
}

function assertUnique(values: readonly string[], resource: string): void {
  const seen = new Set<string>();

  for (const value of values) {
    if (seen.has(value)) {
      throw new Error("Duplicate " + resource + ": " + value);
    }

    seen.add(value);
  }
}
