import {
  assertEquals,
  assertNotEquals,
  assertRejects,
  assertThrows,
} from "@std/assert";
import { stringify } from "@std/yaml";
import {
  ApplyConflictError,
  applyPlan,
  BOOTSTRAP_FILE_CONTENT,
  BOOTSTRAP_FILE_PATH,
  buildApplyEvaluations,
  buildPlan,
  createPersistedPlanArtifact,
  type DesiredState,
  type ExecutableResourcePlan,
  hashCanonical,
  hashEffectiveTemplate,
  type LoadedConfiguration,
  MissingRuntimeValueError,
  type Operation,
  parsePersistedPlanArtifact,
  persistedOperationContract,
  projectOwnedCurrentState,
  resolveDesiredState,
} from "../packages/octosmith/mod.ts";
import legacyPlanFixture from "./fixtures/persisted-plan-v1.json" with {
  type: "json",
};
import { currentState } from "./plan/fixtures.ts";
import { applyPersistedPlan } from "../packages/cli/persisted.ts";
import { apply } from "../packages/cli/apply.ts";
import { executeExecutableResources } from "../packages/cli/execution.ts";
import { main } from "../packages/cli/mod.ts";
import type { ApplyRuntime, RecheckOptions } from "../packages/cli/apply.ts";

function resolveTestOwner(loaded: LoadedConfiguration) {
  return Promise.resolve({
    login: loaded.configuration.organization,
    type: "Organization" as const,
  });
}

Deno.test("label plans round trip and track only owned state", async () => {
  const loaded: LoadedConfiguration = {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: { scope: { include: "all" } },
    },
    templates: {
      "repository:issues": {
        version: 1,
        kind: "repository",
        match: { include: "all" },
        repository: {
          labels: [{ name: "security", color: "b60205" }, {
            name: "new",
            color: "ffffff",
            description: "New",
          }],
        },
      },
    },
  };
  const desired = await resolveDesiredState(loaded, {
    name: "sample",
    teams: [],
    properties: {},
  }, () => "unused");
  const current = currentState({
    labels: [{ name: "security", color: "123456", description: "keep" }, {
      name: "extra",
      color: "aaaaaa",
    }],
  });
  const plan = buildPlan(current, desired);
  const artifact = await createPersistedPlanArtifact(loaded, [{
    current,
    desired,
    plan,
    evaluations: buildApplyEvaluations(desired, plan.operations, current),
  }]);
  assertEquals(
    parsePersistedPlanArtifact(JSON.parse(JSON.stringify(artifact)))
      .resources[0].operations,
    plan.operations,
  );
  const projected = projectOwnedCurrentState(current, desired, plan.operations);
  assertEquals(
    projectOwnedCurrentState(
      {
        ...current,
        labels: [{
          name: "security",
          color: "123456",
          description: "changed but unowned",
        }, { name: "different extra", color: "bbbbbb" }],
      },
      desired,
      plan.operations,
    ),
    projected,
  );
  assertNotEquals(
    projectOwnedCurrentState(
      { ...current, labels: [{ name: "security", color: "ffffff" }] },
      desired,
      plan.operations,
    ),
    projected,
  );
  const malformed = JSON.parse(JSON.stringify(artifact));
  malformed.resources[0].operations[0].label.color = "#b60205";
  assertThrows(() => parsePersistedPlanArtifact(malformed), Error);
  const strict = { ...desired, collections: "strict" as const };
  const strictPlan = buildPlan(current, strict);
  assertEquals(
    projectOwnedCurrentState({
      ...current,
      labels: [
        { name: "security", color: "123456", description: "unowned change" },
        { name: "extra", color: "ffffff", description: "also unowned" },
      ],
    }, strict),
    projectOwnedCurrentState(current, strict),
  );
  const strictArtifact = await createPersistedPlanArtifact(loaded, [{
    current,
    desired: strict,
    plan: strictPlan,
    evaluations: buildApplyEvaluations(strict, strictPlan.operations, current),
  }]);
  assertEquals(
    parsePersistedPlanArtifact(JSON.parse(JSON.stringify(strictArtifact)))
      .resources[0].operations,
    strictPlan.operations,
  );
  assertNotEquals(
    projectOwnedCurrentState({
      ...current,
      labels: current.labels!.slice(0, 1),
    }, strict),
    projectOwnedCurrentState(current, strict),
  );
});

Deno.test("bootstrap persisted plans round trip and reject concurrent initialization", async () => {
  const loaded: LoadedConfiguration = {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: {
        scope: { include: "all" },
        fileChanges: { mode: "direct" },
      },
    },
    templates: {
      "repository:code": {
        version: 1,
        kind: "repository",
        match: { include: "all" },
        repository: {},
      },
    },
  };
  const metadata = { name: "sample", teams: [], properties: {} };
  const desired = await resolveDesiredState(loaded, metadata, () => "unused");
  const current = currentState({
    history: { initialized: false },
    filesBranch: "main",
  });
  const plan = buildPlan(current, desired);
  const artifact = parsePersistedPlanArtifact(
    JSON.parse(
      JSON.stringify(
        await createPersistedPlanArtifact(loaded, [{
          desired,
          current,
          plan,
          evaluations: buildApplyEvaluations(desired, plan.operations, current),
        }]),
      ),
    ),
  );
  assertEquals(artifact.resources[0].managedFiles, {
    bootstrapCleanup: { afterInitialization: true },
    branch: "main",
    uninitialized: true,
    files: [],
  });
  let changed = false;
  let preparations = 0;
  let applications = 0;
  const runtime = {
    resolveOwner: resolveTestOwner,
    discover: () => Promise.resolve({ repositories: [metadata], failures: [] }),
    read: () =>
      Promise.resolve(
        changed ? { ...current, history: { initialized: true } } : current,
      ),
    prepare() {
      preparations++;
    },
    recheck() {},
    apply() {
      applications++;
      return Promise.resolve({ repository: "sample", operations: [] });
    },
  };
  await applyPersistedPlan(runtime, loaded, artifact, () => {});
  assertEquals(applications, 1);
  changed = true;
  preparations = 0;
  await assertRejects(
    () => applyPersistedPlan(runtime, loaded, artifact, () => {}),
    Error,
    "stale",
  );
  assertEquals(preparations, 0);
  assertEquals(applications, 1);
});

Deno.test("persisted cleanup owns only its reserved snapshot and rejects changed content, commits, and completion", async () => {
  const loaded: LoadedConfiguration = {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: {
        scope: { include: "all" },
        fileChanges: { mode: "direct" },
      },
    },
    templates: {
      "repository:code": {
        version: 1,
        kind: "repository",
        match: { include: "all" },
        repository: {},
      },
    },
  };
  const metadata = { name: "sample", teams: [], properties: {} };
  const desired = await resolveDesiredState(loaded, metadata, () => "unused");
  const current = currentState({
    history: { initialized: true },
    filesBranch: "main",
    filesBaseSha: "root",
    bootstrapFile: {
      path: BOOTSTRAP_FILE_PATH,
      content: BOOTSTRAP_FILE_CONTENT,
      sha: "owned-sha",
    },
  });
  const plan = buildPlan(current, desired);
  const artifact = await createPersistedPlanArtifact(loaded, [{
    current,
    desired,
    plan,
    evaluations: buildApplyEvaluations(desired, plan.operations, current),
  }]);
  assertEquals(parsePersistedPlanArtifact(structuredClone(artifact)), artifact);
  let preparations = 0;
  for (
    const changed of [
      {
        ...current,
        bootstrapFile: {
          ...current.bootstrapFile!,
          content: "unrecognized replacement",
          sha: "other",
        },
      },
      { ...current, filesBaseSha: "advanced" },
      {
        ...current,
        bootstrapFile: undefined,
        filesBaseSha: "cleanup-committed",
      },
    ]
  ) {
    await assertRejects(
      () =>
        applyPersistedPlan(
          {
            resolveOwner: resolveTestOwner,
            discover: () =>
              Promise.resolve({ repositories: [metadata], failures: [] }),
            read: () => Promise.resolve(changed),
            prepare() {
              preparations++;
            },
            recheck() {},
            apply() {
              throw new Error("must not mutate");
            },
          },
          loaded,
          artifact,
          () => {},
        ),
      Error,
      "stale",
    );
  }
  assertEquals(preparations, 0);
  for (
    const tamper of [
      "drop-snapshot",
      "drop-operation",
      "change-sha",
      "ordinary-delete",
    ] as const
  ) {
    const changed = structuredClone(artifact);
    const resource = changed.resources[0];
    if (tamper === "drop-snapshot") {
      delete (resource.managedFiles as { bootstrapCleanup?: unknown })
        .bootstrapCleanup;
    }
    if (tamper === "drop-operation") {
      (resource.operations as Operation[]).splice(0);
    }
    if (tamper === "change-sha") {
      (resource.operations as Operation[])[0] = {
        type: "cleanup-repository-bootstrap",
        sha: "other",
      };
    }
    if (tamper === "ordinary-delete") {
      (resource.operations as Operation[])[0] = {
        type: "delete-file",
        path: BOOTSTRAP_FILE_PATH,
        sha: "owned-sha",
      };
    }
    assertThrows(() => parsePersistedPlanArtifact(changed));
  }
});

Deno.test("pre-revision bootstrap plans without internal cleanup require regeneration", async () => {
  const loaded = legacyFixtureConfiguration();
  const current = currentState({
    history: { initialized: false },
    filesBranch: "main",
  });
  const desired = await resolveDesiredState(loaded, {
    name: "sample",
    teams: [],
    properties: {},
  }, () => "unused");
  const plan = buildPlan(current, desired);
  const artifact = await createPersistedPlanArtifact(loaded, [{
    current,
    desired,
    plan,
    evaluations: buildApplyEvaluations(desired, plan.operations, current),
  }]);
  (artifact.resources[0].operations as Operation[]).splice(
    artifact.resources[0].operations.findIndex((operation) =>
      operation.type === "cleanup-repository-bootstrap"
    ),
    1,
  );
  assertThrows(
    () => parsePersistedPlanArtifact(artifact),
    Error,
    "recreate older bootstrap plans",
  );
});

Deno.test("persisted artifact parsing rejects cleanup reordered across protections and other mutations", async () => {
  const loaded = legacyFixtureConfiguration();
  const current = currentState({
    history: { initialized: true },
    filesBranch: "main",
    filesBaseSha: "root",
    bootstrapFile: {
      path: BOOTSTRAP_FILE_PATH,
      content: BOOTSTRAP_FILE_CONTENT,
      sha: "owned",
    },
  });
  const desired = await resolveDesiredState(loaded, {
    name: "sample",
    teams: [],
    properties: {},
  }, () => "unused");
  const plan = buildPlan(current, desired);
  const artifact = await createPersistedPlanArtifact(loaded, [{
    current,
    desired,
    plan,
    evaluations: buildApplyEvaluations(desired, plan.operations, current),
  }]);
  assertEquals(parsePersistedPlanArtifact(structuredClone(artifact)), artifact);
  for (
    const mutation of [
      "create-protection",
      "update-protection",
      "settings-before-cleanup",
      "files-after-cleanup",
      "branch-after-cleanup",
    ]
  ) {
    const changed = structuredClone(artifact);
    const operations = changed.resources[0].operations as Operation[];
    if (mutation === "create-protection") {
      operations.unshift({
        type: "create-ruleset",
        ruleset: {
          name: "protect",
          target: "push",
          enforcement: "active",
          rules: [],
          bypassActors: [],
        },
      });
    }
    if (mutation === "update-protection") {
      operations.unshift({
        type: "update-ruleset",
        id: 1,
        changes: { name: "protect", enforcement: "active" },
      });
    }
    if (mutation === "settings-before-cleanup") {
      operations.splice(1, 0, operations.shift()!);
    }
    if (mutation === "files-after-cleanup") {
      operations.splice(1, 0, {
        type: "create-file",
        file: { path: "managed.txt", ensure: "exact", content: "managed" },
      });
    }
    if (mutation === "branch-after-cleanup") {
      operations.push({
        type: "update-repository-settings",
        settings: { defaultBranch: "develop" },
      });
    }
    assertThrows(
      () => parsePersistedPlanArtifact(changed),
      Error,
      "Bootstrap cleanup",
    );
  }
});

function legacyFixtureConfiguration(
  secrets?: "automatic" | "manual",
): LoadedConfiguration {
  return {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: {
        scope: { include: "all" },
        settings: {
          collectionManagement: "strict",
          ...(secrets && { secrets }),
        },
        fileChanges: { mode: "direct" },
      },
    },
    templates: {
      "repository:legacy": {
        version: 1,
        kind: "repository",
        match: { include: "all" },
        repository: {
          settings: { hasIssues: false },
          actions: {
            variables: [{ name: "REGION", value: "east" }],
            secrets: [{ from: "DEPLOY_TOKEN", to: "TOKEN" }],
          },
          dependabot: { secrets: ["DEPENDABOT_TOKEN"] },
          environments: [{
            name: "production",
            variables: [{ name: "REGION", value: "east" }],
            secrets: ["ENV_TOKEN"],
          }],
        },
      },
    },
  };
}

function legacyFixtureCurrent() {
  return currentState({
    actions: { secrets: ["OLD_ACTIONS"] },
    dependabot: { secrets: ["OLD_DEPENDABOT"] },
    environments: [{ name: "production", secrets: ["OLD_ENV"], variables: [] }],
  });
}

Deno.test("v1 fixture emitted by base 15ce6076 preserves its schema, hashes and serialization", async () => {
  const legacy = parsePersistedPlanArtifact(legacyPlanFixture);
  assertEquals(legacy.version, 1);
  assertEquals<unknown>(legacy, legacyPlanFixture);
  const loaded = legacyFixtureConfiguration();
  const desired = await resolveDesiredState(
    loaded,
    { name: "sample", teams: [], properties: {} },
    () => {
      throw new Error("No runtime variable sources required");
    },
  );
  const current = legacyFixtureCurrent();
  const plan = buildPlan(current, desired);
  const generated = await createPersistedPlanArtifact(loaded, [{
    desired,
    current,
    plan,
    evaluations: buildApplyEvaluations(desired, plan.operations, current),
  }], new Date(legacy.createdAt));
  assertEquals<unknown>(generated, { ...legacyPlanFixture, version: 2 });
});

for (
  const flag of [[], ["--include-secrets"], ["--include-secrets=true"], [
    "--include-secrets=false",
  ]]
) {
  Deno.test(`legacy v1 CLI replay ignores ${flag.join(" ") || "omitted secret flag"}`, async () => {
    const root = await Deno.makeTempDir();
    try {
      await Deno.mkdir(root + "/templates");
      await Deno.writeTextFile(
        root + "/octosmith.yml",
        stringify({
          version: 1,
          organization: "acme",
          repositories: {
            scope: { include: "all" },
            settings: { collection_management: "strict", secrets: "manual" },
            file_changes: { mode: "direct" },
          },
        }),
      );
      const template =
        legacyFixtureConfiguration().templates["repository:legacy"];
      await Deno.writeTextFile(
        root + "/templates/legacy.yml",
        stringify({
          ...template,
          repository: {
            ...template.repository,
            settings: { has_issues: false },
          },
        }),
      );
      const path = root + "/legacy-plan.json";
      const serialized = JSON.stringify(legacyPlanFixture);
      await Deno.writeTextFile(path, serialized);
      const operations: Operation[] = [];
      const sources: string[] = [];
      const output: string[] = [];
      const errors: string[] = [];
      assertEquals(
        await main([
          "apply",
          "--path",
          root,
          "--plan",
          path,
          "--template",
          "legacy",
          "--format",
          "json",
          ...flag,
        ], {
          runtime: {
            resolveOwner: resolveTestOwner,
            value: (name) => {
              sources.push(name);
              return "legacy-runtime-secret";
            },
            discover: () =>
              Promise.resolve({
                repositories: [{ name: "sample", teams: [], properties: {} }],
                failures: [],
              }),
            read: () => Promise.resolve(legacyFixtureCurrent()),
            prepare: () => {},
            recheck: () => {},
            apply: (resource) =>
              applyPlan({
                apply: (_repository, operation) => {
                  operations.push(operation);
                  return Promise.resolve();
                },
              }, resource.plan),
          },
          write: (value) => output.push(value),
          writeError: (value) => errors.push(value),
        }),
        0,
        errors.join("\n"),
      );
      assertEquals<unknown>(
        operations,
        legacyPlanFixture.resources[0].operations,
      );
      assertEquals(sources.sort(), [
        "DEPENDABOT_TOKEN",
        "DEPLOY_TOKEN",
        "ENV_TOKEN",
      ]);
      assertEquals(output.join("\n").includes("legacy-runtime-secret"), false);
      assertEquals(await Deno.readTextFile(path), serialized);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
}

Deno.test("new persisted plans use v2 even with no selected resources", async () => {
  for (const secrets of ["automatic", "manual"] as const) {
    const artifact = await createPersistedPlanArtifact(
      legacyFixtureConfiguration(secrets),
      [],
    );
    assertEquals(artifact.version, 2);
    assertEquals(parsePersistedPlanArtifact(artifact).resources, []);
  }
});

for (const version of [1, 2]) {
  for (const secrets of ["automatic", "manual"] as const) {
    Deno.test(`v${version} fixture replays exact operations with current secrets=${secrets}`, async () => {
      const artifact = parsePersistedPlanArtifact({
        ...legacyPlanFixture,
        version,
      });
      const executed: Operation[] = [];
      const sources: string[] = [];
      const reports: unknown[] = [];
      let prepared = 0;
      const runtime = {
        resolveOwner: resolveTestOwner,
        value: (name: string) => {
          sources.push(name);
          return "runtime-secret-never-serialize";
        },
        discover: () =>
          Promise.resolve({
            repositories: [{ name: "sample", teams: [], properties: {} }],
            failures: [],
          }),
        read: () => Promise.resolve(legacyFixtureCurrent()),
        prepare: () => {
          prepared++;
        },
        recheck: () => {},
        apply: (resource: ExecutableResourcePlan) =>
          applyPlan({
            apply: (_repository, operation) => {
              executed.push(operation);
              return Promise.resolve();
            },
          }, resource.plan),
      };
      const loaded = legacyFixtureConfiguration(secrets);
      await applyPersistedPlan(runtime, loaded, artifact, (report) => {
        reports.push(report);
      });
      assertEquals(prepared, 1);
      assertEquals(executed, artifact.resources[0].operations);
      assertEquals(sources.sort(), [
        "DEPENDABOT_TOKEN",
        "DEPLOY_TOKEN",
        "ENV_TOKEN",
      ]);
      assertEquals(
        JSON.stringify({ artifact, reports }).includes(
          "runtime-secret-never-serialize",
        ),
        false,
      );

      const executedCount = executed.length;
      const changedTemplate = {
        ...loaded,
        templates: {
          "repository:legacy": {
            ...loaded.templates["repository:legacy"],
            repository: {
              ...loaded.templates["repository:legacy"].repository,
              settings: { hasIssues: true },
            },
          },
        },
      };
      await assertRejects(
        () => applyPersistedPlan(runtime, changedTemplate, artifact, () => {}),
        Error,
        "saved plan is stale",
      );
      await assertRejects(
        () =>
          applyPersistedPlan(
            runtime,
            {
              ...loaded,
              configuration: {
                ...loaded.configuration,
                organization: "changed",
              },
            },
            artifact,
            () => {},
          ),
        Error,
        "saved plan is stale",
      );
      await assertRejects(
        () =>
          applyPersistedPlan(
            {
              ...runtime,
              read: () =>
                Promise.resolve({
                  ...legacyFixtureCurrent(),
                  dependabot: { secrets: ["DRIFT"] },
                }),
            },
            loaded,
            artifact,
            () => {},
          ),
        Error,
        "saved plan is stale",
      );
      await assertRejects(
        () =>
          applyPersistedPlan(
            {
              ...runtime,
              read: () =>
                Promise.resolve({
                  ...legacyFixtureCurrent(),
                  environments: [{
                    name: "production",
                    secrets: ["DRIFT"],
                    variables: [],
                  }],
                }),
            },
            loaded,
            artifact,
            () => {},
          ),
        Error,
        "saved plan is stale",
      );
      await assertRejects(
        () =>
          applyPersistedPlan(
            {
              ...runtime,
              value: (name: string): string => {
                throw new MissingRuntimeValueError(name);
              },
            },
            loaded,
            artifact,
            () => {},
          ),
        Error,
        "Missing environment value",
      );
      assertEquals(prepared, 1);
      assertEquals(executed.length, executedCount);
    });
  }

  Deno.test(`v${version} rejects malformed artifacts without weakening integrity checks`, () => {
    const base = { ...legacyPlanFixture, version };
    const resource = base.resources[0];
    const invalid = [
      { ...base, createdAt: "2026-02-30T12:00:00Z" },
      { ...base, configuration: { algorithm: "sha256", hash: "invalid" } },
      { ...base, unexpected: true },
      { ...base, resources: [resource, resource] },
      {
        ...base,
        resources: [{ ...resource, operations: [{ type: "unsupported" }] }],
      },
      {
        ...base,
        resources: [{
          ...resource,
          evaluations: [{
            type: "environment",
            details: {},
            operationIndex: 999,
          }],
        }],
      },
      {
        ...base,
        resources: [{
          ...resource,
          operations: [{
            type: "set-actions-secret",
            secret: {
              name: "TOKEN",
              source: "DEPLOY_TOKEN",
              value: "do-not-serialize",
            },
          }],
        }],
      },
      {
        ...base,
        resources: [{
          ...resource,
          operations: [{
            type: "update-ruleset",
            id: 1,
            changes: { name: "main", target: "push" },
          }],
        }],
      },
    ];
    for (const value of invalid) {
      assertThrows(
        () => parsePersistedPlanArtifact(value),
        Error,
        "Invalid persisted plan",
      );
    }
  });
}

Deno.test("secret exclusion is a v2-only literal true resource property", () => {
  const resource = legacyPlanFixture.resources[0];
  for (const version of [1, 2]) {
    for (const secretsExcluded of [false, null, "true", 1]) {
      assertThrows(
        () =>
          parsePersistedPlanArtifact({
            ...legacyPlanFixture,
            version,
            resources: [{ ...resource, secretsExcluded }],
          }),
        Error,
        "Invalid persisted plan",
      );
    }
  }
  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...legacyPlanFixture,
        resources: [{ ...resource, secretsExcluded: true }],
      }),
    Error,
    "/resources/0/secretsExcluded",
  );
  const excluded = parsePersistedPlanArtifact({
    ...legacyPlanFixture,
    version: 2,
    resources: [{
      ...resource,
      secretsExcluded: true,
      operations: [],
      evaluations: [],
    }],
  });
  assertEquals(excluded.resources[0].secretsExcluded, true);
  for (const version of [0, 3, -1, "2", null]) {
    assertThrows(
      () => parsePersistedPlanArtifact({ ...legacyPlanFixture, version }),
      Error,
      "Unsupported persisted plan version",
    );
  }
});

Deno.test("canonical hashing is independent of object key order", async () => {
  assertEquals(
    await hashCanonical({ b: 2, nested: { z: true, a: "x" }, a: 1 }),
    await hashCanonical({ a: 1, nested: { a: "x", z: true }, b: 2 }),
  );

  assertNotEquals(
    await hashCanonical({ values: ["a", "b"] }),
    await hashCanonical({ values: ["b", "a"] }),
  );
});

Deno.test("persisted state projection excludes skipped runtime-backed values", () => {
  const left = currentState({
    actions: {
      secrets: ["ACTIONS_SECRET"],
      variables: [{ name: "ACTIONS_VARIABLE", value: "before" }],
    },
    dependabot: { secrets: ["DEPENDABOT_SECRET"] },
    environments: [{
      name: "production",
      secrets: ["ENVIRONMENT_SECRET"],
      variables: [{ name: "ENVIRONMENT_VARIABLE", value: "before" }],
    }],
  });
  const right = currentState({
    actions: {
      secrets: ["ACTIONS_SECRET"],
      variables: [{ name: "ACTIONS_VARIABLE", value: "after" }],
    },
    dependabot: { secrets: ["DEPENDABOT_SECRET"] },
    environments: [{
      name: "production",
      secrets: ["ENVIRONMENT_SECRET"],
      variables: [{ name: "ENVIRONMENT_VARIABLE", value: "after" }],
    }],
  });
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:code",
    collections: "strict",
    actions: { secrets: [], variables: [] },
    dependabot: { secrets: [] },
    environments: [{
      name: "production",
      secrets: [],
      variables: [],
    }],
  };
  const skipped = [
    {
      kind: "secret",
      name: "ACTIONS_SECRET",
      target: "ACTIONS_SECRET",
      scope: "actions",
      path: "repository.actions.secrets[0]",
    },
    {
      kind: "variable",
      name: "ACTIONS_VARIABLE",
      target: "ACTIONS_VARIABLE",
      scope: "actions",
      path: "repository.actions.variables[0]",
    },
    {
      kind: "secret",
      name: "DEPENDABOT_SECRET",
      target: "DEPENDABOT_SECRET",
      scope: "dependabot",
      path: "repository.dependabot.secrets[0]",
    },
    {
      kind: "secret",
      name: "ENVIRONMENT_SECRET",
      target: "ENVIRONMENT_SECRET",
      scope: "environment",
      environment: "production",
      path: "repository.environments[0].secrets[0]",
    },
    {
      kind: "variable",
      name: "ENVIRONMENT_VARIABLE",
      target: "ENVIRONMENT_VARIABLE",
      scope: "environment",
      environment: "production",
      path: "repository.environments[0].variables[0]",
    },
  ] as const;

  assertEquals(
    projectOwnedCurrentState(left, desired, [], skipped),
    projectOwnedCurrentState(right, desired, [], skipped),
  );
});

Deno.test("replay contract captures sparse apply-time live state", () => {
  const current = currentState({
    rulesets: [{
      id: 7,
      name: "main",
      target: "branch",
      enforcement: "active",
      bypassActors: [],
      conditions: {
        refName: { include: ["~DEFAULT_BRANCH"], exclude: [] },
      },
      rules: [{ type: "required-linear-history" }],
    }],
    environments: [{
      name: "production",
      secrets: ["TOKEN", "OTHER"],
      variables: [{ name: "A", value: "1" }, { name: "B", value: "2" }],
    }],
  });

  const contract = persistedOperationContract(current, [
    {
      type: "update-actions-settings",
      settings: { enabled: false },
    },
    {
      type: "update-actions-oidc",
      settings: { immutableSubject: true },
    },
    {
      type: "update-ruleset",
      id: 7,
      changes: { name: "main", enforcement: "evaluate" },
    },
    {
      type: "update-environment",
      environment: { name: "production", variables: [] },
      collections: "explicit",
    },
  ]);

  assertEquals(contract.state.actions, {
    settings: {
      allowedActions: current.actions.allowedActions,
      shaPinningRequired: current.actions.shaPinningRequired,
    },
    oidc: {
      subjectClaimTemplate: current.actions.oidc.subjectClaimTemplate,
    },
  });
  assertEquals(contract.state.rulesets, [{
    operation: "update",
    id: 7,
    exists: true,
    target: "branch",
    bypassActors: [],
    conditions: {
      refName: { include: ["~DEFAULT_BRANCH"], exclude: [] },
    },
    rules: [{ type: "required-linear-history" }],
  }]);
  assertEquals(contract.state.environments, [{
    operation: "update",
    name: "production",
    exists: true,
    variables: ["A", "B"],
  }]);
});

Deno.test("replay contract tracks ruleset fields copied into stored updates", () => {
  const current = currentState({
    rulesets: [{
      id: 7,
      name: "main",
      target: "branch",
      enforcement: "active",
      bypassActors: [],
      conditions: {
        refName: {
          include: ["~DEFAULT_BRANCH"],
          exclude: ["refs/heads/legacy"],
        },
      },
      rules: [
        { type: "required-linear-history" },
        {
          type: "required-status-checks",
          doNotEnforceOnCreate: false,
          checks: [{ context: "build" }],
          strict: false,
        },
      ],
    }],
  });
  const plan = buildPlan(current, {
    repository: "sample",
    template: "repository:sample",
    rulesets: [{
      name: "main",
      conditions: {
        refName: { include: ["refs/heads/main"] },
      },
      rules: [{
        type: "required-status-checks",
        strict: true,
      }],
    }],
  });
  const update = plan.operations[0];
  if (update?.type !== "update-ruleset") {
    throw new Error("Expected update-ruleset");
  }

  const dependency = persistedOperationContract(current, [update]).state
    .rulesets as readonly Record<string, unknown>[];

  assertEquals(dependency[0].conditions, {
    refName: { exclude: ["refs/heads/legacy"] },
  });
  assertEquals(dependency[0].rules, [{
    type: "required-linear-history",
  }, {
    type: "required-status-checks",
    doNotEnforceOnCreate: false,
    checks: [{ context: "build" }],
    strict: false,
  }]);
});

Deno.test("replacement rule preconditions cover fields outside the saved shape", async () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    rulesets: [{
      name: "main",
      rules: [{ type: "commit-message-pattern", pattern: "reviewed" }],
    }],
  };
  const current = currentState({
    rulesets: [{
      id: 7,
      name: "main",
      target: "branch",
      enforcement: "active",
      bypassActors: [],
      conditions: { refName: { include: [], exclude: [] } },
      rules: [{
        type: "commit-message-pattern",
        operator: "contains",
        pattern: "original",
      }],
    }],
  });
  const operations = buildPlan(current, desired).operations;
  const before = await hashCanonical(
    projectOwnedCurrentState(current, desired, operations),
  );

  for (
    const added of [
      { negate: true },
      { futureField: { nested: ["new"] } },
    ]
  ) {
    const changed = structuredClone(current);
    Object.assign(changed.rulesets[0].rules[0], added);
    assertNotEquals(
      before,
      await hashCanonical(
        projectOwnedCurrentState(changed, desired, operations),
      ),
    );
  }
});

Deno.test("replay contract tracks newly populated fields overwritten by materialized rules", () => {
  const baseRule = {
    type: "pull-request" as const,
    allowedMergeMethods: ["squash" as const],
    dismissStaleReviewsOnPush: false,
    dismissalRestriction: { enabled: false, allowedActors: [] },
    requireCodeOwnerReview: false,
    requiredApprovingReviewCount: 0,
    requiredReviewThreadResolution: false,
    requiredReviewers: [],
  };
  const left = currentState({
    rulesets: [{
      id: 7,
      name: "main",
      target: "branch",
      enforcement: "active",
      bypassActors: [],
      conditions: { refName: { include: [], exclude: [] } },
      rules: [baseRule as never],
    }],
  });
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    rulesets: [{
      name: "main",
      rules: [{
        type: "pull-request",
        allowedMergeMethods: ["merge"],
      }],
    }],
  };
  const operations = buildPlan(left, desired).operations;
  const right = currentState({
    rulesets: [{
      ...left.rulesets[0],
      rules: [{ ...baseRule, requireLastPushApproval: true } as never],
    }],
  });

  assertNotEquals(
    projectOwnedCurrentState(left, desired, operations),
    projectOwnedCurrentState(right, desired, operations),
  );
});

Deno.test("strict rule removal ignores unrelated rule contents", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    collections: "strict",
    rulesets: [{ name: "main", rules: [] }],
  };
  const left = currentState({
    rulesets: [{
      id: 7,
      name: "main",
      target: "branch",
      enforcement: "active",
      bypassActors: [],
      conditions: { refName: { include: [], exclude: [] } },
      rules: [{
        type: "required-status-checks",
        doNotEnforceOnCreate: false,
        checks: [],
        strict: false,
      }],
    }],
  });
  const right = currentState({
    rulesets: [{
      id: 7,
      name: "main",
      target: "branch",
      enforcement: "active",
      bypassActors: [],
      conditions: { refName: { include: [], exclude: [] } },
      rules: [{
        type: "required-status-checks",
        doNotEnforceOnCreate: false,
        checks: [],
        strict: true,
      }],
    }],
  });
  const operations = buildPlan(left, desired).operations;

  assertEquals(
    projectOwnedCurrentState(left, desired, operations),
    projectOwnedCurrentState(right, desired, operations),
  );
});

Deno.test("replay contract tracks create-time absence and file branch dependencies", () => {
  const current = currentState();
  const contract = persistedOperationContract(current, [
    {
      type: "create-ruleset",
      ruleset: {
        name: "new",
        target: "branch",
        enforcement: "active",
        bypassActors: [],
        conditions: { refName: { include: [], exclude: [] } },
        rules: [],
      },
    },
    {
      type: "create-environment",
      environment: { name: "production", secrets: [], variables: [] },
    },
    {
      type: "create-file",
      file: { path: "managed.txt", ensure: "exact", content: "x" },
    },
  ]);

  assertEquals(contract.state.rulesets, [{
    operation: "create",
    name: "new",
    exists: false,
  }]);
  assertEquals(contract.state.environments, [{
    operation: "create",
    name: "production",
    exists: false,
  }]);
  assertEquals(contract.state.files, [{
    operation: "create",
    path: "managed.txt",
    exists: false,
  }]);
  assertEquals(contract.state.defaultBranch, current.settings.defaultBranch);
});

Deno.test("owned state ignores unowned repository settings", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    settings: { hasIssues: false },
  };
  const original = currentState();
  const unrelated = currentState({
    settings: {
      ...original.settings,
      description: "changed but unowned",
    },
  });
  const owned = currentState({
    settings: {
      ...original.settings,
      hasIssues: false,
    },
  });

  assertEquals(
    projectOwnedCurrentState(original, desired),
    projectOwnedCurrentState(unrelated, desired),
  );
  assertNotEquals(
    projectOwnedCurrentState(original, desired),
    projectOwnedCurrentState(owned, desired),
  );
});

Deno.test("strict collections track membership but not unowned member details", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    collections: "strict",
    teams: [{
      team: "platform",
      permission: { kind: "built-in", name: "push" },
    }],
  };
  const left = currentState({
    teams: [
      { team: "platform", permission: { kind: "built-in", name: "pull" } },
      { team: "legacy", permission: { kind: "built-in", name: "pull" } },
    ],
  });
  const right = currentState({
    teams: [
      { team: "platform", permission: { kind: "built-in", name: "pull" } },
      { team: "legacy", permission: { kind: "built-in", name: "admin" } },
    ],
  });

  assertEquals(
    projectOwnedCurrentState(left, desired),
    projectOwnedCurrentState(right, desired),
  );
});

Deno.test("owned state follows planner equivalence for unordered settings", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    settings: { topics: ["github", "deno"] },
  };
  const left = currentState({
    settings: {
      ...currentState().settings,
      topics: ["deno", "github"],
    },
  });
  const right = currentState({
    settings: {
      ...currentState().settings,
      topics: ["github", "deno"],
    },
  });

  assertEquals(
    projectOwnedCurrentState(left, desired),
    projectOwnedCurrentState(right, desired),
  );
});

Deno.test("file concurrency sha participates only when a stored operation depends on it", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    files: [{ path: "managed.txt", ensure: "exact", content: "target" }],
  };
  const left = currentState({
    files: [{ path: "managed.txt", content: "target", sha: "sha-1" }],
  });
  const right = currentState({
    files: [{ path: "managed.txt", content: "target", sha: "sha-2" }],
  });

  assertEquals(
    projectOwnedCurrentState(left, desired),
    projectOwnedCurrentState(right, desired),
  );

  const operation = {
    type: "update-file" as const,
    sha: "sha-1",
    file: { path: "managed.txt", ensure: "exact" as const, content: "target" },
  };

  assertNotEquals(
    projectOwnedCurrentState(left, desired, [operation]),
    projectOwnedCurrentState(right, desired, [operation]),
  );
});

Deno.test("explicit custom-property preconditions ignore unrelated properties", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    customProperties: { owner: "platform" },
  };
  const left = currentState({
    customProperties: {
      owner: "platform",
      unrelated: "left",
    },
  });
  const right = currentState({
    customProperties: {
      owner: "platform",
      unrelated: "right",
    },
  });

  assertEquals(
    projectOwnedCurrentState(left, desired),
    projectOwnedCurrentState(right, desired),
  );
});

Deno.test("strict custom-property preconditions track unowned presence, not value", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    collections: "strict",
    customProperties: { owner: "platform" },
  };
  const left = currentState({
    customProperties: {
      owner: "platform",
      unrelated: "left",
    },
  });
  const right = currentState({
    customProperties: {
      owner: "platform",
      unrelated: "right",
    },
  });
  const removed = currentState({
    customProperties: {
      owner: "platform",
      unrelated: null,
    },
  });

  assertEquals(
    projectOwnedCurrentState(left, desired),
    projectOwnedCurrentState(right, desired),
  );
  assertNotEquals(
    projectOwnedCurrentState(left, desired),
    projectOwnedCurrentState(removed, desired),
  );
});

Deno.test("strict custom-property preconditions track prototype-like unowned names", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    collections: "strict",
    customProperties: {},
  };
  const before = currentState({ customProperties: {} });
  const added = currentState({ customProperties: { toString: "platform" } });

  assertNotEquals(
    projectOwnedCurrentState(before, desired),
    projectOwnedCurrentState(added, desired),
  );
  assertEquals(projectOwnedCurrentState(added, desired).customProperties, {
    owned: {},
    strictUnowned: ["toString"],
  });
  assertEquals(
    projectOwnedCurrentState(added, {
      ...desired,
      customProperties: { toString: "platform" },
    }).customProperties,
    {
      owned: { toString: { present: true, value: "platform" } },
      strictUnowned: [],
    },
  );
});

Deno.test("ruleset preconditions include fields materialized into stored updates", () => {
  const leftRuleset = {
    id: 7,
    name: "main",
    target: "branch" as const,
    enforcement: "active" as const,
    bypassActors: [],
    conditions: {
      refName: {
        include: ["~DEFAULT_BRANCH"],
        exclude: [],
      },
    },
    rules: [
      {
        type: "update" as const,
        updateAllowsFetchAndMerge: false,
      },
      {
        type: "required-status-checks" as const,
        doNotEnforceOnCreate: false,
        checks: [{ context: "build" }],
        strict: false,
      },
    ],
  };
  const rightRuleset = {
    ...leftRuleset,
    rules: [
      leftRuleset.rules[0],
      {
        ...leftRuleset.rules[1],
        strict: true,
      },
    ],
  };
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    rulesets: [{
      name: "main",
      rules: [{
        type: "update",
        updateAllowsFetchAndMerge: true,
      }],
    }],
  };
  const left = currentState({ rulesets: [leftRuleset] });
  const right = currentState({ rulesets: [rightRuleset] });
  const plan = buildPlan(left, desired);

  assertEquals(plan.operations[0]?.type, "update-ruleset");
  assertNotEquals(
    projectOwnedCurrentState(left, desired, plan.operations),
    projectOwnedCurrentState(right, desired, plan.operations),
  );
});

for (
  const [source, target] of [
    ["branch", "push"],
    ["tag", "push"],
    ["push", "branch"],
    ["push", "tag"],
  ] as const
) {
  Deno.test(`executable ${source} to ${target} updates reject unsafe payloads before any resource mutates`, async () => {
    const loaded: LoadedConfiguration = {
      root: ".",
      configuration: {
        version: 1,
        organization: "acme",
        repositories: { scope: { include: "all" } },
      },
      templates: {
        code: {
          version: 1,
          kind: "repository",
          match: { include: "all" },
          repository: {
            settings: { hasIssues: false },
            rulesets: [{ name: "main", target }],
          },
        },
      },
    };
    const current = currentState({
      rulesets: [
        source === "push"
          ? {
            id: 7,
            name: "main",
            target: source,
            enforcement: "active",
            bypassActors: [],
            rules: [{ type: "max-file-size", maxFileSizeMb: 1 }],
          }
          : {
            id: 7,
            name: "main",
            target: source,
            enforcement: "active",
            bypassActors: [],
            conditions: { refName: { include: [], exclude: [] } },
            rules: [{ type: "deletion" }],
          },
      ],
    });
    const desired: DesiredState = {
      repository: "sample",
      template: "code",
      settings: { hasIssues: false },
      rulesets: [{ name: "main", target }],
    };
    const applied: string[] = [];
    const runtime = {
      resolveOwner: resolveTestOwner,
      discover: (_loaded: LoadedConfiguration, repository?: string) =>
        Promise.resolve({
          repositories: [{
            name: repository!,
            teams: [],
            visibility: "private" as const,
            properties: {},
          }],
          failures: [],
        }),
      read: (state: DesiredState) =>
        Promise.resolve({ ...current, repository: state.repository }),
      prepare: () => {},
      recheck: () => {},
      apply: (resource: ExecutableResourcePlan) => {
        applied.push(resource.plan.repository);
        return Promise.resolve({
          repository: resource.plan.repository,
          operations: [],
        });
      },
    };
    const earlier: ExecutableResourcePlan = {
      desired: { ...desired, repository: "earlier" },
      current: { ...current, repository: "earlier" },
      plan: {
        repository: "earlier",
        operations: [{
          type: "update-repository-settings",
          settings: { hasIssues: false },
        }],
      },
      evaluations: [],
    };
    for (
      const rules of [
        undefined,
        current.rulesets[0].rules,
        target === "push"
          ? [{ type: "max-file-size" as const }]
          : [{ type: "update" as const }],
      ]
    ) {
      const resource: ExecutableResourcePlan = {
        desired,
        current,
        evaluations: [],
        plan: {
          repository: "sample",
          operations: [
            {
              type: "update-repository-settings",
              settings: { hasIssues: false },
            },
            {
              type: "update-ruleset",
              id: 7,
              changes: {
                name: "main",
                target,
                ...(rules !== undefined && { rules }),
              },
            },
          ],
        },
      };
      const resources = [earlier, resource];
      const artifact = await createPersistedPlanArtifact(loaded, resources);
      assertThrows(
        () => parsePersistedPlanArtifact(JSON.parse(JSON.stringify(artifact))),
        Error,
        "Invalid persisted plan",
      );
      await assertRejects(
        () => executeExecutableResources(runtime, resources, () => {}),
        Error,
        "Invalid executable ruleset update",
      );
      await assertRejects(
        () => applyPersistedPlan(runtime, loaded, artifact, () => {}),
        Error,
        "Invalid executable ruleset update",
      );
      assertEquals(applied, []);
    }

    const compatibleCurrent = {
      ...current,
      rulesets: current.rulesets.map((ruleset) => ({ ...ruleset, rules: [] })),
    };
    const plan = buildPlan(compatibleCurrent, desired);
    const artifact = await createPersistedPlanArtifact(loaded, [{
      desired,
      current: compatibleCurrent,
      plan,
      evaluations: [],
    }]);
    assertEquals(
      parsePersistedPlanArtifact(JSON.parse(JSON.stringify(artifact)))
        .resources[0].operations,
      plan.operations,
    );
    await executeExecutableResources(runtime, [{
      desired,
      current: compatibleCurrent,
      plan,
      evaluations: [],
    }], () => {});
    assertEquals(applied, ["sample"]);
  });
}

Deno.test("target-only ruleset updates depend on current rules", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    rulesets: [{
      name: "main",
      target: "tag",
    }],
  };
  const baseRuleset = {
    id: 7,
    name: "main",
    target: "branch" as const,
    enforcement: "active" as const,
    bypassActors: [],
    conditions: {
      refName: { include: ["~DEFAULT_BRANCH"], exclude: [] },
    },
    rules: [{
      type: "required-linear-history" as const,
    }],
  };
  const changedRuleset = {
    ...baseRuleset,
    rules: [
      ...baseRuleset.rules,
      {
        type: "deletion" as const,
      },
    ],
  };
  const left = currentState({ rulesets: [baseRuleset] });
  const right = currentState({ rulesets: [changedRuleset] });
  const plan = buildPlan(left, desired);

  assertEquals(plan.operations[0]?.type, "update-ruleset");
  if (plan.operations[0]?.type === "update-ruleset") {
    assertEquals(plan.operations[0].changes.rules, baseRuleset.rules);
  }
  assertNotEquals(
    projectOwnedCurrentState(left, desired, plan.operations),
    projectOwnedCurrentState(right, desired, plan.operations),
  );
});

Deno.test("target-dependent ruleset updates persist the effective target", () => {
  const current = currentState({
    rulesets: [{
      id: 7,
      name: "main",
      target: "branch",
      enforcement: "active",
      bypassActors: [],
      conditions: {
        refName: { include: ["~DEFAULT_BRANCH"], exclude: [] },
      },
      rules: [{
        type: "update",
        updateAllowsFetchAndMerge: false,
      }],
    }],
  });
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    rulesets: [{
      name: "main",
      rules: [{
        type: "update",
        updateAllowsFetchAndMerge: true,
      }],
    }],
  };
  const plan = buildPlan(current, desired);
  const operation = plan.operations[0];

  assertEquals(operation?.type, "update-ruleset");
  if (operation?.type === "update-ruleset") {
    assertEquals(operation.changes.target, "branch");
  }
});

Deno.test("explicit Actions and Dependabot secrets ignore unrelated current names", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    actions: {
      secrets: [{ name: "TOKEN", source: "TOKEN" }],
    },
    dependabot: {
      secrets: [{ name: "DEPENDABOT", source: "DEPENDABOT" }],
    },
  };
  const left = currentState({
    actions: { secrets: ["TOKEN", "UNRELATED_A"] },
    dependabot: { secrets: ["DEPENDABOT", "UNRELATED_A"] },
  });
  const right = currentState({
    actions: { secrets: ["TOKEN", "UNRELATED_B"] },
    dependabot: { secrets: ["DEPENDABOT", "UNRELATED_B"] },
  });
  const plan = buildPlan(left, desired);

  assertEquals(
    projectOwnedCurrentState(left, desired, plan.operations),
    projectOwnedCurrentState(right, desired, plan.operations),
  );
});

Deno.test("environment secret names are dependencies only when update removes undeclared secrets", () => {
  const desiredExplicit: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    environments: [{
      name: "production",
      secrets: [{ name: "TOKEN", source: "TOKEN" }],
    }],
  };
  const left = currentState({
    environments: [{
      name: "production",
      secrets: ["TOKEN", "UNRELATED_A"],
      variables: [],
    }],
  });
  const right = currentState({
    environments: [{
      name: "production",
      secrets: ["TOKEN", "UNRELATED_B"],
      variables: [],
    }],
  });
  const explicitPlan = buildPlan(left, desiredExplicit);

  assertEquals(
    projectOwnedCurrentState(left, desiredExplicit, explicitPlan.operations),
    projectOwnedCurrentState(right, desiredExplicit, explicitPlan.operations),
  );

  const desiredClear: DesiredState = {
    ...desiredExplicit,
    environments: [{
      name: "production",
      secrets: [],
    }],
  };
  const clearPlan = buildPlan(left, desiredClear);

  assertNotEquals(
    projectOwnedCurrentState(left, desiredClear, clearPlan.operations),
    projectOwnedCurrentState(right, desiredClear, clearPlan.operations),
  );
});

Deno.test("file operations depend on the repository default branch", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    files: [{ path: "managed.txt", ensure: "exact", content: "target" }],
  };
  const leftBase = currentState();
  const left = currentState({
    settings: {
      ...leftBase.settings,
      defaultBranch: "main",
    },
    files: [{ path: "managed.txt", content: "old", sha: "sha-1" }],
  });
  const right = currentState({
    settings: {
      ...leftBase.settings,
      defaultBranch: "next",
    },
    files: [{ path: "managed.txt", content: "old", sha: "sha-1" }],
  });
  const plan = buildPlan(left, desired);

  assertNotEquals(
    projectOwnedCurrentState(left, desired, plan.operations),
    projectOwnedCurrentState(right, desired, plan.operations),
  );
});

Deno.test("explicit materialized rulesets track concurrently added rules", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    rulesets: [{
      name: "main",
      rules: [{
        type: "update",
        updateAllowsFetchAndMerge: true,
      }],
    }],
  };
  const baseRuleset = {
    id: 7,
    name: "main",
    target: "branch" as const,
    enforcement: "active" as const,
    bypassActors: [],
    conditions: {
      refName: { include: ["~DEFAULT_BRANCH"], exclude: [] },
    },
    rules: [{
      type: "update" as const,
      updateAllowsFetchAndMerge: false,
    }],
  };
  const concurrentRuleset = {
    ...baseRuleset,
    rules: [
      ...baseRuleset.rules,
      {
        type: "required-linear-history" as const,
      },
    ],
  };
  const left = currentState({ rulesets: [baseRuleset] });
  const right = currentState({ rulesets: [concurrentRuleset] });
  const plan = buildPlan(left, desired);

  assertEquals(plan.operations[0]?.type, "update-ruleset");
  assertNotEquals(
    projectOwnedCurrentState(left, desired, plan.operations),
    projectOwnedCurrentState(right, desired, plan.operations),
  );
});

Deno.test("strict ruleset preconditions ignore contents of rules being removed", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    collections: "strict",
    rulesets: [{
      name: "main",
      rules: [{
        type: "update",
        updateAllowsFetchAndMerge: true,
      }],
    }],
  };
  const baseRuleset = {
    id: 7,
    name: "main",
    target: "branch" as const,
    enforcement: "active" as const,
    bypassActors: [],
    conditions: {
      refName: { include: ["~DEFAULT_BRANCH"], exclude: [] },
    },
    rules: [
      {
        type: "update" as const,
        updateAllowsFetchAndMerge: false,
      },
      {
        type: "required-status-checks" as const,
        doNotEnforceOnCreate: false,
        checks: [{ context: "build" }],
        strict: false,
      },
    ],
  };
  const changedRuleset = {
    ...baseRuleset,
    rules: [
      baseRuleset.rules[0],
      {
        ...baseRuleset.rules[1],
        strict: true,
      },
    ],
  };
  const left = currentState({ rulesets: [baseRuleset] });
  const right = currentState({ rulesets: [changedRuleset] });
  const plan = buildPlan(left, desired);

  assertEquals(
    projectOwnedCurrentState(left, desired, plan.operations),
    projectOwnedCurrentState(right, desired, plan.operations),
  );
});

for (const continueOnConflict of [false, true]) {
  Deno.test(
    `CLI persisted apply ${
      continueOnConflict ? "continues past" : "stops at"
    } a recheck conflict and exits 1`,
    async () => {
      const root = await Deno.makeTempDir();
      try {
        await Deno.mkdir(root + "/templates");
        await Deno.writeTextFile(
          root + "/octosmith.yml",
          stringify({
            version: 1,
            organization: "acme",
            repositories: { scope: { include: "all" } },
          }),
        );
        await Deno.writeTextFile(
          root + "/templates/code.yml",
          stringify({
            version: 1,
            kind: "repository",
            match: { include: { names: ["first", "second"] } },
            repository: { settings: { has_issues: false } },
          }),
        );
        const repositories = ["first", "second"].map((name) => ({
          name,
          teams: [],
          visibility: "private" as const,
          properties: {},
        }));
        const applied: string[] = [];
        const recheckSources: (string | undefined)[] = [];
        const runtime: ApplyRuntime = {
          resolveOwner: resolveTestOwner,
          discover: (_loaded, target) =>
            Promise.resolve({
              repositories: target === undefined
                ? repositories
                : repositories.filter((item) => item.name === target),
              failures: [],
            }),
          read: (desired) =>
            Promise.resolve(currentState({ repository: desired.repository })),
          prepare: () => {},
          recheck: (resource, options?: RecheckOptions) => {
            recheckSources.push(options?.planSource);
            if (resource.desired.repository === "first") {
              throw new ApplyConflictError("state_changed", {
                retryable: options?.planSource === "fresh",
              });
            }
          },
          apply: (resource) => {
            applied.push(resource.plan.repository);
            return applyPlan({ apply: () => Promise.resolve() }, resource.plan);
          },
        };
        const path = root + "/plan.json";
        const run = async (args: string[]) => {
          const output: string[] = [];
          const errors: string[] = [];
          const code = await main(
            [...args, "--path", root, "--format", "json"],
            {
              runtime,
              write: (value) => output.push(value),
              writeError: (value) => errors.push(value),
            },
          );
          return { code, output: output.join("\n"), errors: errors.join("\n") };
        };

        const planned = await run(["plan", "--out", path]);
        assertEquals(planned.code, 0, planned.errors);
        const result = await run([
          "apply",
          "--plan",
          path,
          ...(continueOnConflict ? ["--continue-on-conflict"] : []),
        ]);

        assertEquals(result.code, 1, result.errors);
        assertEquals(applied, continueOnConflict ? ["second"] : []);
        assertEquals(
          recheckSources,
          continueOnConflict ? [undefined, undefined] : [undefined],
        );
        const report = JSON.parse(result.output);
        assertEquals(
          report.repositories.map((
            item: {
              repository: string;
              status: string;
              errorCode?: string;
              retryable?: boolean;
            },
          ) => [item.repository, item.status, item.errorCode, item.retryable]),
          [
            ["first", "failed", "state_changed", false],
            ...(continueOnConflict
              ? [["second", "applied", undefined, undefined]]
              : []),
          ],
        );
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    },
  );
}

Deno.test("persisted apply rechecks state immediately before mutation", async () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    settings: { hasIssues: false },
  };
  const plannedCurrent = currentState();
  const plan = buildPlan(plannedCurrent, desired);
  const evaluations = buildApplyEvaluations(desired, plan.operations);
  const loaded: LoadedConfiguration = {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: { scope: { include: { names: ["sample"] } } },
    },
    templates: {
      "repository:sample": {
        version: 1,
        kind: "repository",
        match: { include: { names: ["sample"] } },
        repository: { settings: { hasIssues: false } },
      },
    },
  };
  const artifact = await createPersistedPlanArtifact(
    loaded,
    [{ desired, current: plannedCurrent, plan, evaluations }],
    new Date("2026-09-24T12:00:00Z"),
  );

  let reads = 0;
  let applies = 0;
  const runtime = {
    resolveOwner: resolveTestOwner,
    discover: () =>
      Promise.resolve({
        repositories: [{
          name: "sample",
          teams: [],
          visibility: "private" as const,
          properties: {},
        }],
        failures: [],
      }),
    read: () => Promise.resolve(plannedCurrent),
    prepare: () => {},
    recheck: () => {
      reads++;
      throw new Error("Resource state changed after apply preparation");
    },
    apply: () => {
      applies++;
      throw new Error("apply must not be called after recheck drift");
    },
  };

  await applyPersistedPlan(runtime, loaded, artifact, () => {});
  assertEquals(reads, 1);
  assertEquals(applies, 0);
});

for (const withEnvironmentUpdate of [false, true]) {
  Deno.test(`persisted apply replays saved exclusions (environment update: ${withEnvironmentUpdate})`, async () => {
    const loaded: LoadedConfiguration = {
      root: ".",
      configuration: {
        version: 1,
        organization: "acme",
        repositories: {
          scope: { include: { names: ["sample"] } },
          settings: { collectionManagement: "strict" },
        },
      },
      templates: {
        "repository:sample": {
          version: 1,
          kind: "repository",
          match: { include: { names: ["sample"] } },
          repository: {
            settings: { hasIssues: false },
            actions: {
              variables: ["VARIABLE"],
              secrets: ["SECRET"],
            },
            dependabot: { secrets: ["DEPENDABOT"] },
            environments: [{
              name: "production",
              variables: [
                "ENV_VARIABLE",
                ...(withEnvironmentUpdate
                  ? [{ name: "INLINE", value: "new" }]
                  : []),
              ],
              secrets: ["ENV_SECRET"],
            }],
          },
        },
      },
    };
    let current = currentState({
      actions: {
        variables: [{ name: "VARIABLE", value: "remote" }],
        secrets: ["SECRET", "REMOVE"],
      },
      dependabot: { secrets: ["DEPENDABOT"] },
      environments: [{
        name: "production",
        variables: [{ name: "ENV_VARIABLE", value: "remote" }],
        secrets: ["ENV_SECRET"],
      }],
    });
    const planned: ExecutableResourcePlan[] = [];
    const executed: ExecutableResourcePlan[] = [];
    const diagnostics: string[] = [];
    const runtime = {
      resolveOwner: resolveTestOwner,
      value: (name: string): string => {
        throw new MissingRuntimeValueError(name);
      },
      discover: () =>
        Promise.resolve({
          repositories: [{
            name: "sample",
            teams: [],
            visibility: "private" as const,
            properties: {},
          }],
          failures: [],
        }),
      read: () => Promise.resolve(current),
      prepare: () => {},
      recheck: () => {},
      apply: (resource: ExecutableResourcePlan) => {
        executed.push(resource);
        return Promise.resolve({ repository: "sample", operations: [] });
      },
    };
    await apply(runtime, loaded, {
      mode: "plan",
      skipMissingValues: true,
      onPlanBuilt: (resource) => {
        planned.push(resource);
      },
      onRepositoryApplied: () => {},
    });
    assertEquals(planned.length, 1);
    assertEquals(
      planned[0].plan.operations.some((operation) =>
        operation.type === "update-environment"
      ),
      withEnvironmentUpdate,
    );
    const artifact = parsePersistedPlanArtifact(
      JSON.parse(
        JSON.stringify(await createPersistedPlanArtifact(loaded, planned)),
      ),
    );
    current = {
      ...current,
      actions: { ...current.actions, variables: [], secrets: ["REMOVE"] },
      dependabot: { secrets: [] },
      environments: [{ name: "production", variables: [], secrets: [] }],
    };

    await applyPersistedPlan(runtime, loaded, artifact, (report) => {
      diagnostics.push(...(report.diagnostics ?? []).map(({ code }) => code));
    });

    assertEquals(executed.length, 1);
    assertEquals(executed[0].plan.operations, artifact.resources[0].operations);
    assertEquals(diagnostics.sort(), [
      "skipped_secret",
      "skipped_secret",
      "skipped_secret",
      "skipped_variable",
      "skipped_variable",
    ]);

    let replayLookups = 0;
    await applyPersistedPlan(
      {
        ...runtime,
        value: () => {
          replayLookups++;
          return "now available";
        },
      },
      loaded,
      artifact,
      () => {},
    );
    assertEquals(replayLookups, 0);
    assertEquals(executed[1].plan.operations, artifact.resources[0].operations);

    const unchanged = current;
    const changedStates = [
      {
        ...unchanged,
        actions: { ...unchanged.actions, secrets: ["REMOVE", "ADDED"] },
      },
      {
        ...unchanged,
        actions: {
          ...unchanged.actions,
          variables: [{ name: "ADDED", value: "new" }],
        },
      },
      { ...unchanged, dependabot: { secrets: ["ADDED"] } },
      {
        ...unchanged,
        environments: [{
          name: "production",
          variables: [],
          secrets: ["ADDED"],
        }],
      },
      {
        ...unchanged,
        environments: [{
          name: "production",
          variables: [{ name: "ADDED", value: "new" }],
          secrets: [],
        }],
      },
    ];
    for (const changed of changedStates) {
      current = changed;
      await assertRejects(
        () => applyPersistedPlan(runtime, loaded, artifact, () => {}),
        Error,
        "The saved plan is stale",
      );
    }
    assertEquals(executed.length, 2);
  });
}

Deno.test("persisted apply requires every secret used by reviewed operations before preparation", async () => {
  const loaded: LoadedConfiguration = {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: { scope: { include: "all" } },
    },
    templates: {
      "repository:sample": {
        version: 1,
        kind: "repository",
        match: { include: "all" },
        repository: {
          actions: { secrets: ["ACTIONS"] },
          dependabot: { secrets: ["DEPENDABOT"] },
          environments: [{ name: "production", secrets: ["ENVIRONMENT"] }],
        },
      },
    },
  };
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    actions: { secrets: [{ name: "ACTIONS", source: "ACTIONS" }] },
    dependabot: { secrets: [{ name: "DEPENDABOT", source: "DEPENDABOT" }] },
    environments: [{
      name: "production",
      secrets: [{ name: "ENVIRONMENT", source: "ENVIRONMENT" }],
    }],
  };
  const current = currentState();
  const plan = buildPlan(current, desired);
  const artifact = await createPersistedPlanArtifact(loaded, [{
    desired,
    current,
    plan,
    evaluations: buildApplyEvaluations(desired, plan.operations),
  }]);
  for (const missing of ["ACTIONS", "DEPENDABOT", "ENVIRONMENT"]) {
    await assertRejects(
      () =>
        applyPersistedPlan(
          {
            resolveOwner: resolveTestOwner,
            value: (name) => {
              if (name === missing) throw new MissingRuntimeValueError(name);
              return "available";
            },
            discover: () => {
              throw new Error("must fail before discovery");
            },
            read: () => {
              throw new Error("must fail before reads");
            },
            prepare: () => {
              throw new Error("must fail before preparation");
            },
            recheck: () => {
              throw new Error("must fail before recheck");
            },
            apply: () => {
              throw new Error("must fail before mutation");
            },
          },
          loaded,
          artifact,
          () => {},
        ),
      MissingRuntimeValueError,
      "Missing environment value: " + missing,
    );
  }
});

Deno.test("persisted apply retains reviewed values and rejects new skip requests", async () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    actions: { variables: [{ name: "TARGET", value: "runtime:SOURCE" }] },
  };
  const plannedCurrent = currentState();
  const plan = buildPlan(plannedCurrent, desired);
  const evaluations = buildApplyEvaluations(desired, plan.operations);
  const loaded: LoadedConfiguration = {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: { scope: { include: { names: ["sample"] } } },
    },
    templates: {
      "repository:sample": {
        version: 1,
        kind: "repository",
        match: { include: { names: ["sample"] } },
        repository: {
          actions: { variables: [{ from: "SOURCE", to: "TARGET" }] },
        },
      },
    },
  };
  const artifact = await createPersistedPlanArtifact(
    loaded,
    [{ desired, current: plannedCurrent, plan, evaluations }],
    new Date("2026-09-24T12:00:00Z"),
  );
  let prepared: ExecutableResourcePlan | undefined;
  const runtime = {
    resolveOwner: resolveTestOwner,
    value: () => {
      throw new MissingRuntimeValueError("SOURCE");
    },
    discover: () =>
      Promise.resolve({
        repositories: [{
          name: "sample",
          teams: [],
          visibility: "private" as const,
          properties: {},
        }],
        failures: [],
      }),
    read: () => Promise.resolve(plannedCurrent),
    prepare: (resource: ExecutableResourcePlan) => {
      prepared = resource;
    },
    recheck: () => {},
    apply: (resource: ExecutableResourcePlan) =>
      Promise.resolve({
        repository: resource.plan.repository,
        operations: [],
      }),
  };

  await assertRejects(
    () =>
      applyPersistedPlan(runtime, loaded, artifact, () => {}, {
        skipMissingValues: true,
      }),
    Error,
    "Create a new plan with --skip-missing-values instead",
  );
  assertEquals(prepared, undefined);

  await applyPersistedPlan(runtime, loaded, artifact, () => {});

  assertEquals(prepared?.plan.operations, plan.operations);
  assertEquals(prepared?.skippedRuntimeReferences, undefined);
});

Deno.test("configuration precondition normalizes execution defaults", async () => {
  const baseLoaded: LoadedConfiguration = {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: {
        scope: { include: { names: ["sample"] } },
      },
    },
    templates: {},
  };
  const explicitLoaded: LoadedConfiguration = {
    ...baseLoaded,
    configuration: {
      ...baseLoaded.configuration,
      repositories: {
        ...baseLoaded.configuration.repositories,
        settings: {
          collectionManagement: "explicit",
          unmatchedRepositories: "error",
        },
        fileChanges: {
          mode: "pull_request",
          commit: { message: "Octosmith: reconcile managed files" },
          pullRequest: {
            branchPrefix: "octosmith/",
            title: "Octosmith: reconcile managed files",
            labels: [],
          },
        },
      },
    },
  };

  const left = await createPersistedPlanArtifact(baseLoaded, []);
  const right = await createPersistedPlanArtifact(explicitLoaded, []);

  assertEquals(left.configuration, right.configuration);

  const fallbackLoaded: LoadedConfiguration = {
    ...baseLoaded,
    configuration: {
      ...baseLoaded.configuration,
      repositories: {
        ...baseLoaded.configuration.repositories,
        settings: {
          unmatchedRepositories: "fallback",
          fallbackTemplate: "repository:baseline",
        },
      },
    },
  };
  const changedFallbackLoaded: LoadedConfiguration = {
    ...fallbackLoaded,
    configuration: {
      ...fallbackLoaded.configuration,
      repositories: {
        ...fallbackLoaded.configuration.repositories,
        settings: {
          unmatchedRepositories: "fallback",
          fallbackTemplate: "repository:other",
        },
      },
    },
  };
  const fallback = await createPersistedPlanArtifact(fallbackLoaded, []);
  const changedFallback = await createPersistedPlanArtifact(
    changedFallbackLoaded,
    [],
  );
  assertNotEquals(left.configuration, fallback.configuration);
  assertNotEquals(fallback.configuration, changedFallback.configuration);
});

Deno.test("configuration precondition treats pull-request labels as an unordered set", async () => {
  const loaded: LoadedConfiguration = {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: {
        scope: { include: { names: ["sample"] } },
        fileChanges: {
          mode: "pull_request",
          pullRequest: { labels: ["automation", "managed"] },
        },
      },
    },
    templates: {},
  };
  const saved = await createPersistedPlanArtifact(loaded, []);
  for (
    const labels of [
      ["managed", "automation"],
      ["automation", "managed", "automation"],
      ["managed", "automation", "managed"],
      ["automation", "different"],
    ]
  ) {
    const candidate = await createPersistedPlanArtifact({
      ...loaded,
      configuration: {
        ...loaded.configuration,
        repositories: {
          ...loaded.configuration.repositories,
          fileChanges: { mode: "pull_request", pullRequest: { labels } },
        },
      },
    }, []);
    if (labels.includes("different")) {
      assertNotEquals(saved.configuration, candidate.configuration);
    } else {
      assertEquals(saved.configuration, candidate.configuration);
    }
  }
});

Deno.test("empty environment variable ownership tracks the whole collection", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    environments: [{
      name: "production",
      variables: [],
    }],
  };
  const left = currentState({
    environments: [{
      name: "production",
      secrets: [],
      variables: [],
    }],
  });
  const right = currentState({
    environments: [{
      name: "production",
      secrets: [],
      variables: [{ name: "CONCURRENT", value: "new" }],
    }],
  });

  assertNotEquals(
    projectOwnedCurrentState(left, desired),
    projectOwnedCurrentState(right, desired),
  );
});

Deno.test("configuration precondition normalizes set-valued selectors", async () => {
  const first: LoadedConfiguration = {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: {
        scope: {
          include: {
            names: ["b*", "a*"],
            teams: ["platform", "api"],
            visibility: ["private", "public"],
          },
        },
      },
    },
    templates: {},
  };
  const reordered: LoadedConfiguration = {
    ...first,
    configuration: {
      ...first.configuration,
      repositories: {
        ...first.configuration.repositories,
        scope: {
          include: {
            names: ["a*", "b*"],
            teams: ["api", "platform"],
            visibility: ["public", "private"],
          },
        },
      },
    },
  };
  const all: LoadedConfiguration = {
    ...first,
    configuration: {
      ...first.configuration,
      repositories: {
        ...first.configuration.repositories,
        scope: { include: "all" },
      },
    },
  };
  const empty: LoadedConfiguration = {
    ...all,
    configuration: {
      ...all.configuration,
      repositories: {
        ...all.configuration.repositories,
        scope: { include: {} },
      },
    },
  };

  assertEquals(
    (await createPersistedPlanArtifact(first, [])).configuration,
    (await createPersistedPlanArtifact(reordered, [])).configuration,
  );
  assertEquals(
    (await createPersistedPlanArtifact(all, [])).configuration,
    (await createPersistedPlanArtifact(empty, [])).configuration,
  );
});

Deno.test("configuration precondition normalizes scalar visibility like singleton arrays", async () => {
  const scalar: LoadedConfiguration = {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: {
        scope: { include: { visibility: "public" } },
      },
    },
    templates: {},
  };
  const array: LoadedConfiguration = {
    ...scalar,
    configuration: {
      ...scalar.configuration,
      repositories: {
        ...scalar.configuration.repositories,
        scope: { include: { visibility: ["public"] } },
      },
    },
  };

  assertEquals(
    (await createPersistedPlanArtifact(scalar, [])).configuration,
    (await createPersistedPlanArtifact(array, [])).configuration,
  );
});

Deno.test("personal saved-plan hashes bind account type and canonical login", async () => {
  const base: LoadedConfiguration = {
    root: ".",
    configuration: {
      version: 1,
      organization: "Alice",
      repositories: { scope: { include: "all" } },
    },
    templates: {},
  };
  const personal: LoadedConfiguration = {
    ...base,
    configuration: {
      ...base.configuration,
      organization: "Alice",
      owner: "Alice",
    },
  };
  const personalCaseVariant: LoadedConfiguration = {
    ...personal,
    configuration: {
      ...personal.configuration,
      organization: "alice",
      owner: "alice",
    },
  };
  const otherPersonal: LoadedConfiguration = {
    ...personal,
    configuration: {
      ...personal.configuration,
      organization: "bob",
      owner: "bob",
    },
  };
  const organization: LoadedConfiguration = {
    ...personal,
    configuration: {
      ...personal.configuration,
      owner: undefined,
    },
  };
  const personalHash =
    (await createPersistedPlanArtifact(personal, [])).configuration;
  assertEquals(
    personalHash,
    (await createPersistedPlanArtifact(personalCaseVariant, [])).configuration,
  );
  assertEquals(
    personalHash ===
      (await createPersistedPlanArtifact(otherPersonal, [])).configuration,
    false,
  );
  assertEquals(
    personalHash ===
      (await createPersistedPlanArtifact(organization, [])).configuration,
    false,
  );
});

Deno.test("effective template hash normalizes planner-unordered arrays", async () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
  };
  const left = {
    version: 1 as const,
    kind: "repository" as const,
    match: {
      include: {
        names: ["b*", "a*"],
        teams: ["platform", "api"],
        visibility: ["private", "public"] as const,
      },
    },
    repository: {
      settings: {
        topics: ["github", "deno"],
      },
      customProperties: {
        tags: ["two", "one"],
      },
      actions: {
        selectedActions: {
          patternsAllowed: ["acme/b-*", "acme/a-*"],
        },
      },
    },
  };
  const right = {
    ...left,
    match: {
      include: {
        names: ["a*", "b*"],
        teams: ["api", "platform"],
        visibility: ["public", "private"] as const,
      },
    },
    repository: {
      ...left.repository,
      settings: {
        topics: ["deno", "github"],
      },
      customProperties: {
        tags: ["one", "two"],
      },
      actions: {
        selectedActions: {
          patternsAllowed: ["acme/a-*", "acme/b-*"],
        },
      },
    },
  };

  assertEquals(
    await hashEffectiveTemplate(left, desired),
    await hashEffectiveTemplate(right, desired),
  );
});

Deno.test("persisted template hash uses the planning file snapshot", async () => {
  const template = {
    version: 1 as const,
    kind: "repository" as const,
    match: { include: { names: ["sample"] } },
    repository: {
      files: {
        "managed.txt": {
          ensure: "exact" as const,
          source: "files/managed.txt",
        },
      },
    },
  };
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    files: [{
      path: "managed.txt",
      ensure: "exact",
      content: "planned-content",
    }],
  };
  const current = currentState({
    files: [{ path: "managed.txt", content: "old", sha: "sha-1" }],
  });
  const plan = buildPlan(current, desired);
  const evaluations = buildApplyEvaluations(desired, plan.operations);
  const loaded: LoadedConfiguration = {
    root: "/unused",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: { scope: { include: { names: ["sample"] } } },
    },
    templates: {
      "repository:sample": template,
    },
  };

  const artifact = await createPersistedPlanArtifact(
    loaded,
    [{ desired, current, plan, evaluations }],
    new Date("2026-09-24T12:00:00Z"),
  );

  assertEquals(
    artifact.resources[0].template.hash,
    (await hashCanonical({
      template,
      sources: { "files/managed.txt": "planned-content" },
    })).hash,
  );
});

Deno.test("persisted artifact stores exact operations without secret material", async () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    actions: {
      variables: [{ name: "REGION", value: "eu-north-1" }],
      secrets: [{ name: "TOKEN", source: "DEPLOY_TOKEN" }],
    },
  };
  const current = currentState();
  const plan = buildPlan(current, desired);
  const evaluations = buildApplyEvaluations(desired, plan.operations);
  const loaded: LoadedConfiguration = {
    root: ".",
    configuration: {
      version: 1,
      organization: "acme",
      repositories: { scope: { include: { names: ["sample"] } } },
    },
    templates: {
      "repository:sample": {
        version: 1,
        kind: "repository",
        match: { include: { names: ["sample"] } },
        repository: {
          actions: {
            variables: ["REGION"],
            secrets: ["TOKEN"],
          },
        },
      },
    },
  };

  const artifact = await createPersistedPlanArtifact(
    loaded,
    [{ desired, current, plan, evaluations }],
    new Date("2026-09-24T12:00:00Z"),
  );

  assertEquals(artifact.format, "octosmith-plan");
  assertEquals(artifact.version, 2);
  assertEquals(artifact.resources[0].operations, plan.operations);
  assertEquals(
    JSON.stringify(artifact).includes("super-secret-value"),
    false,
  );
  assertEquals(
    artifact.resources[0].operations.some((operation) =>
      operation.type === "set-actions-variable" &&
      operation.variable.value === "eu-north-1"
    ),
    true,
  );
  assertEquals(
    artifact.resources[0].operations.some((operation) =>
      operation.type === "set-actions-secret" &&
      operation.secret.source === "DEPLOY_TOKEN"
    ),
    true,
  );
});

Deno.test("planner-preserved rule fields round-trip through create and update schemas", async () => {
  const cases = [
    { target: "branch", rule: { type: "required-linear-history" } },
    {
      target: "tag",
      rule: {
        type: "commit-message-pattern",
        operator: "contains",
        pattern: "expected",
        negate: true,
      },
    },
    {
      target: "branch",
      rule: {
        type: "pull-request",
        allowedMergeMethods: ["squash"],
        dismissalRestriction: {
          enabled: true,
          allowedActors: [{ id: 1, type: "team", extension: "actor" }],
          extension: "restriction",
        },
        requiredReviewers: [{
          reviewerTeamId: 1,
          filePatterns: ["*"],
          minimumApprovals: 1,
          extension: "reviewer",
        }],
      },
    },
    {
      target: "branch",
      rule: {
        type: "required-status-checks",
        doNotEnforceOnCreate: false,
        strict: true,
        checks: [{ context: "ci", integrationId: 1, extension: "check" }],
      },
    },
    {
      target: "branch",
      rule: {
        type: "workflows",
        doNotEnforceOnCreate: false,
        workflows: [{ path: "ci.yml", repositoryId: 1, extension: "workflow" }],
      },
    },
    {
      target: "branch",
      rule: {
        type: "code-scanning",
        tools: [{
          tool: "CodeQL",
          alertsThreshold: "errors",
          securityAlertsThreshold: "high-or-higher",
          extension: "tool",
        }],
      },
    },
    { target: "push", rule: { type: "max-file-size", maxFileSizeMb: 10 } },
  ];
  for (const { target, rule } of cases) {
    const definition = {
      name: "main",
      target,
      enforcement: "active",
      bypassActors: [],
      ...(target !== "push" &&
        { conditions: { refName: { include: [], exclude: [] } } }),
      rules: [{ ...rule, futureTopLevelField: { nested: ["preserved"] } }],
    } as unknown as import("../packages/octosmith/mod.ts").DesiredRuleset;
    const desired: DesiredState = {
      repository: "sample",
      template: "repository:sample",
      rulesets: [definition],
    };
    const loaded: LoadedConfiguration = {
      root: ".",
      configuration: {
        version: 1,
        organization: "acme",
        repositories: { scope: { include: "all" } },
      },
      templates: {
        "repository:sample": {
          version: 1,
          kind: "repository",
          match: { include: "all" },
          repository: {},
        },
      },
    };
    const empty = currentState();
    const create = buildPlan(empty, desired);
    const operation = create.operations[0];
    if (operation.type !== "create-ruleset") {
      throw new Error("Expected create-ruleset");
    }
    const existing = currentState({
      rulesets: [{ ...operation.ruleset, id: 7 }],
    });
    const updateDesired: DesiredState = {
      ...desired,
      rulesets: [{
        ...definition,
        rules: [
          ...definition.rules!,
          {
            type: target === "push"
              ? "file-path-restriction"
              : "required-signatures",
            ...(target === "push" && { restrictedFilePaths: ["private/**"] }),
          } as import("../packages/octosmith/mod.ts").DesiredRulesetRule,
        ],
      }],
    };
    const update = buildPlan(existing, updateDesired);
    for (
      const [current, resolved, plan] of [[empty, desired, create], [
        existing,
        updateDesired,
        update,
      ]] as const
    ) {
      const artifact = await createPersistedPlanArtifact(loaded, [{
        desired: resolved,
        current,
        plan,
        evaluations: buildApplyEvaluations(resolved, plan.operations),
      }]);
      const parsed = parsePersistedPlanArtifact(
        JSON.parse(JSON.stringify(artifact)),
      );
      assertEquals(parsed.resources[0].operations, plan.operations);
    }
  }
});

Deno.test("persisted artifact parsing rejects unsupported versions and invalid indexes", () => {
  const base = {
    format: "octosmith-plan",
    version: 1,
    createdAt: "2026-09-24T12:00:00Z",
    configuration: {
      algorithm: "sha256",
      hash: "0".repeat(64),
    },
    resources: [],
  };

  assertEquals(parsePersistedPlanArtifact(base).version, 1);

  const resource = {
    type: "repository" as const,
    name: "sample",
    template: {
      id: "repository:sample",
      algorithm: "sha256" as const,
      hash: "1".repeat(64),
    },
    state: {
      algorithm: "sha256" as const,
      hash: "2".repeat(64),
    },
    operations: [],
    evaluations: [],
  };
  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [resource, resource],
      }),
    Error,
    "duplicate resource identity repository:sample",
  );

  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [{
          type: "repository",
          name: "sample",
          template: {
            id: "repository:sample",
            algorithm: "sha256",
            hash: "1".repeat(64),
          },
          state: {
            algorithm: "sha256",
            hash: "2".repeat(64),
          },
          operations: [{
            type: "set-custom-property",
            name: "owner",
            value: { invalid: true },
          }],
          evaluations: [],
        }],
      }),
    Error,
    "Invalid persisted plan",
  );

  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [{
          type: "repository",
          name: "sample",
          template: {
            id: "repository:sample",
            algorithm: "sha256",
            hash: "1".repeat(64),
          },
          state: {
            algorithm: "sha256",
            hash: "2".repeat(64),
          },
          operations: [{
            type: "update-ruleset",
            id: 1,
            changes: {
              name: "main",
              target: "invalid",
            },
          }],
          evaluations: [],
        }],
      }),
    Error,
    "Invalid persisted plan",
  );

  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [{
          type: "repository",
          name: "sample",
          template: {
            id: "repository:sample",
            algorithm: "sha256",
            hash: "1".repeat(64),
          },
          state: {
            algorithm: "sha256",
            hash: "2".repeat(64),
          },
          operations: [{
            type: "update-repository-settings",
            settings: { archived: "yes" },
          }],
          evaluations: [],
        }],
      }),
    Error,
    "Invalid persisted plan",
  );

  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [{
          type: "repository",
          name: "sample",
          template: {
            id: "repository:sample",
            algorithm: "sha256",
            hash: "1".repeat(64),
          },
          state: {
            algorithm: "sha256",
            hash: "2".repeat(64),
          },
          operations: [{
            type: "update-ruleset",
            id: 1,
            changes: {
              name: "main",
              rules: [{
                type: "required-status-checks",
                checks: [],
                strict: false,
              }],
            },
          }],
          evaluations: [],
        }],
      }),
    Error,
    "Invalid persisted plan",
  );

  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [{
          type: "repository",
          name: "sample",
          template: {
            id: "repository:sample",
            algorithm: "sha256",
            hash: "1".repeat(64),
          },
          state: {
            algorithm: "sha256",
            hash: "2".repeat(64),
          },
          operations: [{
            type: "create-ruleset",
            ruleset: {
              name: "push-only-mismatch",
              target: "branch",
              enforcement: "active",
              bypassActors: [],
              conditions: {
                refName: { include: [], exclude: [] },
              },
              rules: [{
                type: "max-file-size",
                maxFileSizeMb: 10,
              }],
            },
          }],
          evaluations: [],
        }],
      }),
    Error,
    "Invalid persisted plan",
  );

  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [{
          type: "repository",
          name: "sample",
          template: {
            id: "repository:sample",
            algorithm: "sha256",
            hash: "1".repeat(64),
          },
          state: {
            algorithm: "sha256",
            hash: "2".repeat(64),
          },
          operations: [{
            type: "update-actions-settings",
            settings: {
              oidc: {
                immutableSubject: true,
              },
            },
          }],
          evaluations: [],
        }],
      }),
    Error,
    "Invalid persisted plan",
  );

  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [{
          type: "repository",
          name: "sample",
          template: {
            id: "repository:sample",
            algorithm: "sha256",
            hash: "1".repeat(64),
          },
          state: {
            algorithm: "sha256",
            hash: "2".repeat(64),
          },
          operations: [{
            type: "update-ruleset",
            id: 1,
            changes: {
              name: "main",
              target: "push",
              conditions: {
                refName: { include: [], exclude: [] },
              },
            },
          }],
          evaluations: [],
        }],
      }),
    Error,
    "Invalid persisted plan",
  );

  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [{
          type: "repository",
          name: "sample",
          template: {
            id: "repository:sample",
            algorithm: "sha256",
            hash: "1".repeat(64),
          },
          state: {
            algorithm: "sha256",
            hash: "2".repeat(64),
          },
          operations: [{
            type: "update-ruleset",
            id: 1,
            changes: {
              name: "main",
              target: "push",
              rules: [{
                type: "required-linear-history",
              }],
            },
          }],
          evaluations: [],
        }],
      }),
    Error,
    "Invalid persisted plan",
  );

  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [{
          type: "repository",
          name: "sample",
          template: {
            id: "repository:sample",
            algorithm: "sha256",
            hash: "1".repeat(64),
          },
          state: {
            algorithm: "sha256",
            hash: "2".repeat(64),
          },
          operations: [{
            type: "update-ruleset",
            id: 1,
            changes: {
              name: "main",
              rules: [{
                type: "required-linear-history",
              }],
            },
          }],
          evaluations: [],
        }],
      }),
    Error,
    "Invalid persisted plan",
  );

  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [{
          type: "repository",
          name: "sample",
          template: {
            id: "repository:sample",
            algorithm: "sha256",
            hash: "1".repeat(64),
          },
          state: {
            algorithm: "sha256",
            hash: "2".repeat(64),
          },
          operations: [{
            type: "update-ruleset",
            id: 1,
            changes: {
              name: "main",
              target: "branch",
              conditions: {},
            },
          }],
          evaluations: [],
        }],
      }),
    Error,
    "Invalid persisted plan",
  );

  for (
    const operation of [
      {
        type: "update-file",
        sha: "",
        file: {
          path: "managed.txt",
          ensure: "exact",
          content: "content",
        },
      },
      {
        type: "delete-file",
        path: "managed.txt",
        sha: "",
      },
    ]
  ) {
    assertThrows(
      () =>
        parsePersistedPlanArtifact({
          ...base,
          resources: [{
            type: "repository",
            name: "sample",
            template: {
              id: "repository:sample",
              algorithm: "sha256",
              hash: "1".repeat(64),
            },
            state: {
              algorithm: "sha256",
              hash: "2".repeat(64),
            },
            operations: [operation],
            evaluations: [],
          }],
        }),
      Error,
      "Invalid persisted plan",
    );
  }

  assertThrows(
    () => parsePersistedPlanArtifact({ ...base, version: 3 }),
    Error,
    "Unsupported persisted plan version: 3",
  );

  assertThrows(
    () => parsePersistedPlanArtifact({ ...base, createdAt: "not-a-date" }),
    Error,
    "createdAt must be an RFC 3339 date-time",
  );

  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [{
          type: "repository",
          name: "sample",
          template: {
            id: "repository:sample",
            algorithm: "sha256",
            hash: "1".repeat(64),
          },
          state: {
            algorithm: "sha256",
            hash: "2".repeat(64),
          },
          operations: [],
          evaluations: [{
            type: "repository-settings",
            details: {},
            operationIndex: 0,
          }],
        }],
      }),
    Error,
    "operationIndex is out of range",
  );

  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [{
          type: "repository",
          name: "sample",
          template: {
            id: "repository:sample",
            algorithm: "sha256",
            hash: "1".repeat(64),
          },
          state: {
            algorithm: "sha256",
            hash: "2".repeat(64),
          },
          operations: [{ type: "update-repository-settings" }],
          evaluations: [],
        }],
      }),
    Error,
    "Invalid persisted plan",
  );

  assertThrows(
    () =>
      parsePersistedPlanArtifact({
        ...base,
        resources: [{
          type: "repository",
          name: "sample",
          template: {
            id: "repository:sample",
            algorithm: "sha256",
            hash: "1".repeat(64),
          },
          state: {
            algorithm: "sha256",
            hash: "2".repeat(64),
          },
          operations: [{
            type: "create-ruleset",
            ruleset: { name: "incomplete" },
          }],
          evaluations: [],
        }],
      }),
    Error,
    "Invalid persisted plan",
  );
});

Deno.test("explicit Agents values ignore unrelated current names", () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:sample",
    agents: {
      secrets: [{ name: "TOKEN", source: "TOKEN" }],
      variables: [{ name: "REGION", value: "east" }],
    },
  };
  const left = currentState({
    agents: {
      secrets: ["TOKEN", "UNRELATED_A"],
      variables: [{ name: "REGION", value: "east" }, {
        name: "UNRELATED_A",
        value: "a",
      }],
    },
  });
  const right = currentState({
    agents: {
      secrets: ["TOKEN", "UNRELATED_B"],
      variables: [{ name: "REGION", value: "east" }, {
        name: "UNRELATED_B",
        value: "b",
      }],
    },
  });
  const plan = buildPlan(left, desired);

  assertEquals(
    projectOwnedCurrentState(left, desired, plan.operations),
    projectOwnedCurrentState(right, desired, plan.operations),
  );
  assertNotEquals(
    projectOwnedCurrentState(left, { ...desired, collections: "strict" }),
    projectOwnedCurrentState(right, { ...desired, collections: "strict" }),
  );
});

Deno.test("persisted plans carry Agents operations without secret values", async () => {
  const desired: DesiredState = {
    repository: "sample",
    template: "repository:legacy",
    collections: "strict",
    agents: {
      secrets: [{ name: "FEED_CLIENT_ID", source: "FEED_SOURCE" }],
      variables: [{ name: "FEED_URI_PREFIX", value: "https://feed" }],
    },
  };
  const current = currentState({
    agents: {
      secrets: ["OLD_SECRET"],
      variables: [{ name: "OLD_VARIABLE", value: "x" }],
    },
  });
  const plan = buildPlan(current, desired);
  assertEquals(plan.operations.map(({ type }) => type), [
    "remove-agents-secret",
    "set-agents-secret",
    "remove-agents-variable",
    "set-agents-variable",
  ]);
  assertEquals(
    persistedOperationContract(current, plan.operations).secretSources,
    ["FEED_SOURCE"],
  );

  const artifact = await createPersistedPlanArtifact(
    legacyFixtureConfiguration(),
    [{
      desired,
      current,
      plan,
      evaluations: buildApplyEvaluations(desired, plan.operations, current),
    }],
    new Date(0),
  );
  const serialized = JSON.stringify(artifact);
  const parsed = parsePersistedPlanArtifact(JSON.parse(serialized));

  assertEquals(parsed.resources[0].operations, plan.operations);
  assertEquals(
    parsed.resources[0].evaluations.map(({ type }) => type),
    ["agents-secret", "agents-secret", "agents-variable", "agents-variable"],
  );
  // A stored secret operation names its runtime source; the value is resolved
  // only at apply time. tests/secret_policy_test.ts checks the serialized plan
  // never contains a resolved value.
  assertEquals(
    parsed.resources[0].operations.flatMap((operation) =>
      operation.type === "set-agents-secret"
        ? [Object.keys(operation.secret).sort()]
        : []
    ),
    [["name", "source"]],
  );
});
