import type {
  CurrentRuleset,
  CurrentState,
  DesiredRuleset,
  DesiredRulesetRule,
  DesiredState,
  Operation,
} from "../mod.ts";
import type { RuntimeReference } from "../configuration/runtime_references.ts";
import { persistedOperationContract } from "./operation_contract.ts";
import { canonicalize } from "./canonical.ts";

/**
 * Semantic current state relevant to planning plus exact replay dependencies.
 *
 * Template-owned planning state and persisted-operation replay dependencies are
 * projected independently so apply-time reads cannot silently drift from the
 * state precondition.
 */
export type OwnedCurrentState = Readonly<Record<string, unknown>>;

/** Options controlling how {@link projectOwnedCurrentState} projects state. */
export interface ProjectOwnedCurrentStateOptions {
  /**
   * How a pull-request managed-file snapshot participates in the projection.
   *
   * - `commit` (default) includes the immutable target commit, so any target
   *   advancement changes the projection, including commits that touch only
   *   unmanaged paths. Persisted plans rely on this.
   * - `paths` omits the target commit and includes the blob identity (or
   *   absence) of every managed path instead, so only changes to managed paths
   *   change the projection. Fresh apply uses this to tolerate unrelated
   *   commits and then rebases its snapshot onto the verified target.
   */
  readonly managedFileBase?: "commit" | "paths";
}

/** Project current state to planner-owned state plus exact replay dependencies. */
export function projectOwnedCurrentState(
  current: CurrentState,
  desired: DesiredState,
  operations: readonly Operation[] = [],
  skippedRuntimeReferences: readonly RuntimeReference[] = [],
  options: ProjectOwnedCurrentStateOptions = {},
): OwnedCurrentState {
  const strict = desired.collections === "strict";
  const skipped = (
    scope: RuntimeReference["scope"],
    kind: RuntimeReference["kind"],
    environment?: string,
  ) =>
    new Set(
      skippedRuntimeReferences.filter((reference) =>
        reference.scope === scope && reference.kind === kind &&
        (environment === undefined || reference.environment === environment)
      ).map((reference) => reference.target),
    );
  const projected: Record<string, unknown> = {
    repository: current.repository,
  };
  if (current.bootstrapFile !== undefined) {
    projected.bootstrapFile = current.bootstrapFile;
  }
  if (current.bootstrapBranchPending !== undefined) {
    projected.bootstrapBranchPending = current.bootstrapBranchPending;
  }

  if (desired.settings !== undefined) {
    const { defaultBranch, ...otherSettings } = desired.settings;
    const settings = projectShape(
      current.settings,
      desired.defaultBranchDrift === "enforce"
        ? { ...otherSettings, defaultBranch }
        : otherSettings,
    ) as Record<string, unknown>;

    if (desired.settings.topics !== undefined) {
      settings.topics = [...current.settings.topics].sort();
    }

    if (
      desired.settings.merge?.squashMergeCommitTitle !== undefined ||
      desired.settings.merge?.squashMergeCommitMessage !== undefined
    ) {
      settings.merge = {
        ...settings.merge as Record<string, unknown>,
        squashMergeCommitTitle: current.settings.merge.squashMergeCommitTitle,
        squashMergeCommitMessage:
          current.settings.merge.squashMergeCommitMessage,
      };
    }

    projected.settings = settings;
  }

  if (desired.customProperties !== undefined) {
    const owned = Object.fromEntries(
      Object.keys(desired.customProperties).sort().map((name) => {
        const present = Object.hasOwn(current.customProperties, name);
        const value = current.customProperties[name];

        return [
          name,
          {
            present,
            ...(present && {
              value: Array.isArray(value) ? [...value].sort() : value,
            }),
          },
        ];
      }),
    );
    const strictUnowned = strict
      ? Object.entries(current.customProperties)
        .filter(([name, value]) =>
          !Object.hasOwn(desired.customProperties!, name) && value !== null
        )
        .map(([name]) => name)
        .sort()
      : [];

    projected.customProperties = {
      owned,
      ...(strict && { strictUnowned }),
    };
  }

  if (desired.actions !== undefined) {
    const actions: Record<string, unknown> = {};

    for (
      const key of [
        "enabled",
        "allowedActions",
        "shaPinningRequired",
        "selectedActions",
      ] as const
    ) {
      if (desired.actions[key] !== undefined) {
        actions[key] = projectShape(
          Reflect.get(current.actions, key),
          Reflect.get(desired.actions, key),
        );
      }
    }

    if (desired.actions.selectedActions !== undefined) {
      if (
        desired.actions.selectedActions.patternsAllowed !== undefined &&
        current.actions.selectedActions !== undefined
      ) {
        const selected = actions.selectedActions as Record<string, unknown>;
        selected.patternsAllowed = [
          ...current.actions.selectedActions.patternsAllowed,
        ].sort();
      }

      if (desired.actions.allowedActions === undefined) {
        actions.allowedActions = current.actions.allowedActions;
      }
    }

    if (desired.actions.oidc !== undefined) {
      actions.oidc = projectShape(current.actions.oidc, desired.actions.oidc);
    }

    if (desired.actions.secrets !== undefined && strict) {
      const skippedNames = skipped("actions", "secret");
      actions.secrets = current.actions.secrets
        .filter((name) => !skippedNames.has(name))
        .sort();
    }

    if (desired.actions.variables !== undefined) {
      const skippedNames = skipped("actions", "variable");
      actions.variables = projectNamedCollection(
        current.actions.variables,
        desired.actions.variables,
        "name",
        strict,
      ).filter((item) =>
        !skippedNames.has(String(Reflect.get(item as object, "name")))
      );
    }

    projected.actions = actions;
  }

  if (desired.dependabot?.secrets !== undefined && strict) {
    const skippedNames = skipped("dependabot", "secret");
    projected.dependabot = {
      secrets: current.dependabot.secrets
        .filter((name) => !skippedNames.has(name))
        .sort(),
    };
  }

  if (desired.agents !== undefined) {
    const currentAgents = current.agents ?? { secrets: [], variables: [] };
    const agents: Record<string, unknown> = {};

    if (desired.agents.secrets !== undefined && strict) {
      const skippedNames = skipped("agents", "secret");
      agents.secrets = currentAgents.secrets
        .filter((name) => !skippedNames.has(name))
        .sort();
    }

    if (desired.agents.variables !== undefined) {
      const skippedNames = skipped("agents", "variable");
      agents.variables = projectNamedCollection(
        currentAgents.variables,
        desired.agents.variables,
        "name",
        strict,
      ).filter((item) =>
        !skippedNames.has(String(Reflect.get(item as object, "name")))
      );
    }

    if (Object.keys(agents).length > 0) {
      projected.agents = agents;
    }
  }

  if (desired.labels !== undefined) {
    const byName = new Map(
      desired.labels.map((label) => [label.name.toLowerCase(), label]),
    );
    projected.labels = (current.labels ?? [])
      .filter((label) => strict || byName.has(label.name.toLowerCase()))
      .map((label) => {
        const owned = byName.get(label.name.toLowerCase());
        return {
          name: label.name,
          ...(owned !== undefined && {
            color: label.color.toLowerCase(),
            ...(owned.description !== undefined && {
              description: label.description ?? "",
            }),
          }),
        };
      })
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  if (desired.teams !== undefined) {
    projected.teams = projectNamedCollection(
      current.teams,
      desired.teams,
      "team",
      strict,
    );
  }

  if (desired.rulesets !== undefined) {
    projected.rulesets = projectRulesets(
      current.rulesets,
      desired.rulesets,
      strict,
    );
  }

  if (desired.environments !== undefined) {
    projected.environments = projectEnvironments(
      current.environments,
      desired.environments,
      strict,
      skippedRuntimeReferences,
      desired.secretsExcluded,
    );
  }

  if (desired.files !== undefined) {
    projected.files = projectFiles(current.files, desired.files);
    if (desired.files.length > 0) {
      projected.filesBranch = current.filesBranch ??
        current.settings.defaultBranch;
    }
  }

  if (current.filesBaseSha !== undefined) {
    if (options.managedFileBase === "paths") {
      projected.managedFileBlobs = projectManagedFileBlobs(
        current.files,
        desired.files ?? [],
      );
    } else {
      projected.filesBaseSha = current.filesBaseSha;
    }
    projected.filesBranch = current.filesBranch ??
      current.settings.defaultBranch;
  }

  const replay = persistedOperationContract(current, operations).state;
  if (Object.keys(replay).length > 0) {
    projected.replay = replay;
  }

  return projected;
}

/**
 * List the paths at which two owned-state projections differ.
 *
 * Paths name object keys and collection members only, never values, so they
 * are safe to report even when the projection holds variable values or file
 * contents. Collection members are identified by their `name`, `path`, `team`
 * or `type` when that key is a string unique within each array (for example
 * `rulesets[protect-default-branch].enforcement`); other arrays are reported
 * as a whole. Added or removed members are reported at the member path, and an
 * array whose members are equal but reordered is reported at the array path.
 * Two projections that differ always produce at least one path.
 */
export function diffOwnedCurrentState(
  before: OwnedCurrentState,
  after: OwnedCurrentState,
): readonly string[] {
  const changed: string[] = [];
  collectDifferences(before, after, "", changed);
  return changed;
}

const memberIdentities = ["name", "path", "team", "type"] as const;

function collectDifferences(
  before: unknown,
  after: unknown,
  path: string,
  changed: string[],
): void {
  if (
    JSON.stringify(canonicalize(before)) === JSON.stringify(canonicalize(after))
  ) {
    return;
  }

  if (isRecord(before) && isRecord(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of [...keys].sort()) {
      collectDifferences(
        before[key],
        after[key],
        path === "" ? key : path + "." + key,
        changed,
      );
    }
    return;
  }

  if (Array.isArray(before) && Array.isArray(after)) {
    const identity = memberIdentity(before, after);
    if (identity !== undefined) {
      const reported = changed.length;
      const byIdentity = (items: readonly unknown[]) =>
        new Map(
          items.map((item) => [
            String((item as Record<string, unknown>)[identity]),
            item,
          ]),
        );
      const beforeMembers = byIdentity(before);
      const afterMembers = byIdentity(after);
      const members = new Set([
        ...beforeMembers.keys(),
        ...afterMembers.keys(),
      ]);
      for (const member of [...members].sort()) {
        collectDifferences(
          beforeMembers.get(member),
          afterMembers.get(member),
          path + "[" + member + "]",
          changed,
        );
      }
      if (changed.length === reported) {
        // Same members in a different order: order is part of the state.
        changed.push(path === "" ? "(state)" : path);
      }
      return;
    }
  }

  changed.push(path === "" ? "(state)" : path);
}

function memberIdentity(
  before: readonly unknown[],
  after: readonly unknown[],
): (typeof memberIdentities)[number] | undefined {
  if (
    before.length + after.length === 0 || !before.every(isRecord) ||
    !after.every(isRecord)
  ) {
    return undefined;
  }

  // An identity must be a unique string within each array, otherwise keying by
  // it would collapse distinct members and hide their differences.
  const uniqueStrings = (
    items: readonly Record<string, unknown>[],
    identity: string,
  ) => {
    const values = items.map((item) => item[identity]);
    return values.every((value) => typeof value === "string") &&
      new Set(values).size === values.length;
  };

  return memberIdentities.find((identity) =>
    uniqueStrings(before, identity) && uniqueStrings(after, identity)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function projectShape(current: unknown, desired: unknown): unknown {
  if (Array.isArray(desired)) {
    return current;
  }

  if (
    desired === null ||
    typeof desired !== "object" ||
    current === null ||
    typeof current !== "object" ||
    Array.isArray(current)
  ) {
    return current;
  }

  return Object.fromEntries(
    Object.entries(desired as Record<string, unknown>)
      .filter(([, value]) => value !== undefined)
      .map(([key, value]) => [
        key,
        projectShape(Reflect.get(current, key), value),
      ]),
  );
}

function projectNamedCollection<
  Current extends object,
  Desired extends object,
>(
  current: readonly Current[],
  desired: readonly Desired[],
  identity: string,
  strict: boolean,
): readonly unknown[] {
  const desiredByName = new Map(
    desired.map((item) => [String(Reflect.get(item, identity)), item]),
  );

  return current.flatMap((item) => {
    const name = String(Reflect.get(item, identity));
    const owned = desiredByName.get(name);

    if (owned === undefined) {
      return strict ? [{ [identity]: name }] : [];
    }

    return [{
      [identity]: name,
      ...projectShape(item, owned) as Record<string, unknown>,
    }];
  }).sort((left, right) =>
    String(Reflect.get(left, identity)).localeCompare(
      String(Reflect.get(right, identity)),
    )
  );
}

function projectRulesets(
  current: readonly CurrentRuleset[],
  desired: readonly DesiredRuleset[],
  strict: boolean,
): readonly unknown[] {
  const desiredByName = new Map(desired.map((item) => [item.name, item]));

  return current.flatMap((ruleset) => {
    const owned = desiredByName.get(ruleset.name);

    if (owned === undefined) {
      return strict ? [{ name: ruleset.name }] : [];
    }

    const result: Record<string, unknown> = {
      name: ruleset.name,
      ...projectShape(ruleset, owned) as Record<string, unknown>,
    };

    if (owned.rules !== undefined) {
      result.rules = projectRules(ruleset.rules, owned.rules, strict);
    }

    return [result];
  }).sort((left, right) =>
    String(Reflect.get(left, "name")).localeCompare(
      String(Reflect.get(right, "name")),
    )
  );
}

function projectRules(
  current: CurrentRuleset["rules"],
  desired: readonly DesiredRulesetRule[],
  strict: boolean,
): readonly unknown[] {
  const desiredByType = new Map(desired.map((rule) => [rule.type, rule]));

  return current.flatMap((rule) => {
    const owned = desiredByType.get(rule.type);

    if (owned === undefined) {
      return strict ? [{ type: rule.type }] : [];
    }

    return [{
      type: rule.type,
      ...projectShape(rule, owned) as Record<string, unknown>,
    }];
  }).sort((left, right) =>
    String(Reflect.get(left, "type")).localeCompare(
      String(Reflect.get(right, "type")),
    )
  );
}

function projectEnvironments(
  current: CurrentState["environments"],
  desired: NonNullable<DesiredState["environments"]>,
  strict: boolean,
  skippedRuntimeReferences: readonly RuntimeReference[],
  secretsExcluded = false,
): readonly unknown[] {
  const desiredByName = new Map(desired.map((item) => [item.name, item]));

  return current.flatMap((environment) => {
    const owned = desiredByName.get(environment.name);
    const skippedSecrets = new Set(
      skippedRuntimeReferences.filter((reference) =>
        reference.scope === "environment" && reference.kind === "secret" &&
        reference.environment === environment.name
      ).map((reference) => reference.target),
    );
    const skippedVariables = new Set(
      skippedRuntimeReferences.filter((reference) =>
        reference.scope === "environment" && reference.kind === "variable" &&
        reference.environment === environment.name
      ).map((reference) => reference.target),
    );

    if (owned === undefined) {
      return strict
        ? [{
          name: environment.name,
          ...(secretsExcluded &&
            { hasSecrets: environment.secrets.length > 0 }),
        }]
        : [];
    }

    return [{
      name: environment.name,
      ...(owned.secrets !== undefined &&
        (strict || owned.secrets.length === 0) && {
        secrets: environment.secrets
          .filter((name) => !skippedSecrets.has(name))
          .sort(),
      }),
      ...(owned.variables !== undefined && {
        variables: projectNamedCollection(
          environment.variables,
          owned.variables,
          "name",
          strict || owned.variables.length === 0,
        ).filter((item) =>
          !skippedVariables.has(String(Reflect.get(item as object, "name")))
        ),
      }),
    }];
  }).sort((left, right) =>
    String(Reflect.get(left, "name")).localeCompare(
      String(Reflect.get(right, "name")),
    )
  );
}

function projectManagedFileBlobs(
  current: CurrentState["files"],
  desired: NonNullable<DesiredState["files"]>,
): readonly unknown[] {
  const currentByPath = new Map(current.map((file) => [file.path, file]));
  const paths = new Set([
    ...desired.map((file) => file.path),
    ...currentByPath.keys(),
  ]);

  return [...paths].sort().map((path) => {
    const actual = currentByPath.get(path);
    return actual === undefined
      ? { path, exists: false }
      : { path, exists: true, sha: actual.sha };
  });
}

function projectFiles(
  current: CurrentState["files"],
  desired: NonNullable<DesiredState["files"]>,
): readonly unknown[] {
  const currentByPath = new Map(current.map((file) => [file.path, file]));

  return desired.map((file) => {
    const actual = currentByPath.get(file.path);

    if (actual === undefined) {
      return { path: file.path, exists: false };
    }

    if (file.ensure === "exists") {
      return { path: file.path, exists: true };
    }

    if (file.ensure === "absent") {
      return { path: file.path, exists: true };
    }

    return {
      path: file.path,
      exists: true,
      content: actual.content,
    };
  }).sort((left, right) =>
    String(Reflect.get(left, "path")).localeCompare(
      String(Reflect.get(right, "path")),
    )
  );
}
