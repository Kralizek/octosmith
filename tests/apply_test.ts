import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import {
  ApplyConflictError,
  type CurrentState,
  type ExecutableResourcePlan,
  loadConfigurationDirectory,
  type LoadedConfiguration,
  MissingRuntimeValueError,
  type Plan,
  type PullRequestResult,
  type RepositoryMetadata,
  type RepositoryReport,
} from "@octosmith/octosmith";
import type {
  ApplyPlanResult,
  RepositoryDiscoveryFailure,
} from "@octosmith/octosmith";
import {
  apply,
  type ApplyRuntime,
  type RecheckOptions,
} from "../packages/cli/apply.ts";
import { main } from "../packages/cli/mod.ts";
import { currentRepositorySettings } from "./plan/fixtures.ts";

class FakeRuntime implements ApplyRuntime {
  value?: (name: string) => string;
  readonly applied: Plan[] = [];
  readonly discoveredTargets: (string | undefined)[] = [];
  readonly readRepositories: string[] = [];
  readonly recheckOptions: (RecheckOptions | undefined)[] = [];
  /** Repositories whose recheck fails with a non-conflict error. */
  readonly brokenOnRecheck = new Set<string>();
  /** Repositories whose operations fail during mutation. */
  readonly failOnApply = new Set<string>();
  /** Repositories whose mutation phase throws a typed retryable conflict. */
  readonly conflictOnApply = new Set<string>();
  /** Remaining recheck conflicts per repository before it rechecks cleanly. */
  readonly conflictsRemaining = new Map<string, number>();
  /** Failures returned only when discovery targets the named repository. */
  readonly targetDiscoveryFailures = new Map<
    string,
    RepositoryDiscoveryFailure[]
  >();
  /** Repositories that targeted discovery no longer selects. */
  readonly hiddenOnTarget = new Set<string>();

  constructor(
    readonly repositories: readonly RepositoryMetadata[],
    readonly failRead = new Set<string>(),
    readonly discoveryFailures: readonly RepositoryDiscoveryFailure[] = [],
    readonly staleOnRecheck = new Set<string>(),
  ) {}

  discover(_loaded: LoadedConfiguration, repository?: string) {
    this.discoveredTargets.push(repository);
    if (repository !== undefined) {
      const failures = this.targetDiscoveryFailures.get(repository);
      if (failures !== undefined) {
        return Promise.resolve({ repositories: [], failures });
      }
      return Promise.resolve({
        repositories: this.hiddenOnTarget.has(repository)
          ? []
          : this.repositories.filter((item) => item.name === repository),
        failures: this.discoveryFailures,
      });
    }
    return Promise.resolve({
      repositories: this.repositories,
      failures: this.discoveryFailures,
    });
  }

  read(
    desired: import("@octosmith/octosmith").DesiredState,
  ): Promise<CurrentState> {
    this.readRepositories.push(desired.repository);
    if (this.failRead.has(desired.repository)) {
      return Promise.reject(new Error("read failed"));
    }

    return Promise.resolve({
      repository: desired.repository,
      settings: currentRepositorySettings(),
      customProperties: {},
      actions: {
        enabled: true,
        allowedActions: "all",
        shaPinningRequired: false,
        oidc: {
          subjectClaimTemplate: { source: "default" },
          immutableSubject: false,
        },
        secrets: [],
        variables: [],
      },
      dependabot: { secrets: [] },
      teams: [],
      rulesets: [],
      environments: [],
      files: [],
    });
  }

  prepare(_resource: import("@octosmith/octosmith").ExecutableResourcePlan) {}

  async recheck(
    resource: import("@octosmith/octosmith").ExecutableResourcePlan,
    options?: RecheckOptions,
  ) {
    this.recheckOptions.push(options);
    await this.read(resource.desired);
    if (this.brokenOnRecheck.has(resource.desired.repository)) {
      throw new Error("recheck read failed");
    }
    const remaining = this.conflictsRemaining.get(resource.desired.repository);
    if (remaining !== undefined && remaining > 0) {
      this.conflictsRemaining.set(resource.desired.repository, remaining - 1);
      throw new ApplyConflictError("state_changed", {
        retryable: options?.planSource === "fresh",
        changed: ["settings.hasIssues"],
      });
    }
    if (this.staleOnRecheck.has(resource.desired.repository)) {
      throw new ApplyConflictError("state_changed", {
        retryable: options?.planSource === "fresh",
      });
    }
  }

  apply(
    resource: import("@octosmith/octosmith").ExecutableResourcePlan,
  ): Promise<ApplyPlanResult> {
    const plan = resource.plan;
    this.applied.push(plan);
    if (this.conflictOnApply.has(plan.repository)) {
      return Promise.reject(
        new ApplyConflictError("state_changed", { retryable: true }),
      );
    }
    const failed = this.failOnApply.has(plan.repository);

    return Promise.resolve({
      repository: plan.repository,
      operations: plan.operations.map((operation) => ({
        operation,
        status: failed ? "failed" as const : "applied" as const,
      })),
      ...(failed && plan.operations.length === 0 && {
        error: "finish failed",
      }),
    });
  }
}

Deno.test("apply rejects an empty resource target before discovery", async () => {
  const runtime = new FakeRuntime([]);

  await assertRejects(
    () =>
      apply(
        runtime,
        {} as LoadedConfiguration,
        {
          mode: "apply",
          resource: "",
          onRepositoryApplied: () => {},
        },
      ),
    Error,
    "Resource target must not be empty",
  );

  assertEquals(runtime.discoveredTargets, []);
  assertEquals(runtime.applied, []);
});

Deno.test("apply streams successful PR outcomes before a later repository fails", async () => {
  const root = await configurationDirectory();
  const lifecycle: PullRequestResult = {
    repository: "sample",
    number: 42,
    url: "https://github.com/acme/sample/pull/42",
    action: "opened",
  };
  const order: string[] = [];
  class LifecycleRuntime extends FakeRuntime {
    override async apply(
      resource: ExecutableResourcePlan,
      onPullRequest?: (result: PullRequestResult) => void | Promise<void>,
    ): Promise<ApplyPlanResult> {
      if (resource.plan.repository === "broken") {
        throw new Error("later repository failed");
      }
      await onPullRequest?.(lifecycle);
      order.push("operation completed");
      return { ...await super.apply(resource), pullRequests: [lifecycle] };
    }
  }
  try {
    const reports: RepositoryReport[] = [];
    await apply(
      new LifecycleRuntime([metadata("sample"), metadata("broken")]),
      await loadConfigurationDirectory(root),
      {
        mode: "apply",
        onPullRequest: (result) => {
          assertEquals(result, lifecycle);
          order.push("pull_request.opened");
        },
        onRepositoryApplied: (report) => {
          reports.push(report);
          order.push("resource.applied:" + report.repository);
        },
      },
    );
    assertEquals(order, [
      "pull_request.opened",
      "operation completed",
      "resource.applied:sample",
      "resource.applied:broken",
    ]);
    assertEquals(reports[0].pullRequests, [lifecycle]);
    assertEquals(reports[1].status, "failed");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("apply aborts all repositories when a later effective squash pair is invalid", async () => {
  const root = await configurationDirectory();
  try {
    const templatePath = root + "/templates/code.yml";
    await Deno.writeTextFile(
      templatePath,
      await Deno.readTextFile(templatePath) +
        "    merge:\n      squash_commit_message: blank\n",
    );
    class SquashRuntime extends FakeRuntime {
      override async read(
        desired: import("@octosmith/octosmith").DesiredState,
      ): Promise<CurrentState> {
        const current = await super.read(desired);
        return desired.repository === "broken"
          ? {
            ...current,
            settings: {
              ...current.settings,
              name: desired.repository,
              merge: {
                ...current.settings.merge,
                squashMergeCommitTitle: "commit-or-pull-request-title",
                squashMergeCommitMessage: "commit-messages",
              },
            },
          }
          : current;
      }
    }
    const runtime = new SquashRuntime([metadata("sample"), metadata("broken")]);
    const results = await applyResults(runtime, root, "apply");

    assertEquals(runtime.readRepositories, ["sample", "broken"]);
    assertEquals(runtime.applied, []);
    assertEquals(
      results.map((report) => [report.repository, report.status]),
      [["broken", "failed"], ["sample", "failed"]],
    );
    assertStringIncludes(results[0].error!, "Repository broken");
    assertStringIncludes(
      results[0].error!,
      "effective: commit-or-pull-request-title / blank",
    );
    assertStringIncludes(results[1].error!, "Apply aborted before mutation");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("apply rejects resource and template targets before discovery", async () => {
  const runtime = new FakeRuntime([]);
  const root = await configurationDirectory();
  try {
    const loaded = await loadConfigurationDirectory(root);
    await assertRejects(
      () =>
        apply(runtime, loaded, {
          mode: "plan",
          resource: "sample",
          template: "repository:code",
          onRepositoryApplied: () => {},
        }),
      Error,
      "Cannot combine a template filter with a repository target",
    );

    assertEquals(runtime.discoveredTargets, []);
    assertEquals(runtime.applied, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("apply rejects an unknown template before discovery", async () => {
  const runtime = new FakeRuntime([]);
  const root = await configurationDirectory();
  try {
    const loaded = await loadConfigurationDirectory(root);
    await assertRejects(
      () =>
        apply(runtime, loaded, {
          mode: "plan",
          template: "repository:missing",
          onRepositoryApplied: () => {},
        }),
      Error,
      "Unknown template: repository:missing",
    );

    assertEquals(runtime.discoveredTargets, []);
    assertEquals(runtime.applied, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("apply plan builds reports without applying", async () => {
  const root = await configurationDirectory();
  try {
    const runtime = new FakeRuntime([metadata("sample")]);
    const results = await applyResults(runtime, root, "plan");

    assertEquals(results[0].status, "planned");
    assertEquals(runtime.applied, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("normal plan reports every missing prerequisite without reading state", async () => {
  const root = await runtimeValuesConfigurationDirectory();
  try {
    const runtime = new FakeRuntime([metadata("sample")]);
    const results = await applyResults(runtime, root, "plan", {
      values: (name) => {
        throw new MissingRuntimeValueError(name);
      },
    });

    assertEquals(results[0].status, "failed");
    assertEquals(
      results[0].diagnostics?.map((diagnostic) => diagnostic.name),
      [
        "AVAILABLE",
        "MISSING_VARIABLE",
        "MISSING_ACTIONS_SECRET",
        "MISSING_DEPENDABOT_SECRET",
        "MISSING_AGENTS_VARIABLE",
        "MISSING_AGENTS_SECRET",
        "MISSING_ENVIRONMENT_VARIABLE",
        "MISSING_ENVIRONMENT_SECRET",
      ],
    );
    assertEquals(runtime.readRepositories, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("apply apply executes the fresh plan", async () => {
  const root = await configurationDirectory();
  try {
    const runtime = new FakeRuntime([metadata("sample")]);
    const results = await applyResults(runtime, root, "apply");

    assertEquals(results[0].status, "applied");
    assertEquals(runtime.applied.length, 1);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  "skip-missing-values preserves unavailable runtime values in plan and apply",
  async () => {
    const root = await runtimeValuesConfigurationDirectory();
    try {
      for (const mode of ["plan", "apply"] as const) {
        const runtime = new FakeRuntime([metadata("sample")]);
        const loaded = await loadConfigurationDirectory(root);
        const results: RepositoryReport[] = [];
        const planned: Plan[] = [];
        const executableResources: ExecutableResourcePlan[] = [];

        await apply(runtime, loaded, {
          mode,
          skipMissingValues: true,
          values: (name) => {
            if (name === "AVAILABLE") return "";
            throw new MissingRuntimeValueError(name);
          },
          onRepositoryApplied: (report) => {
            results.push(report);
          },
          onPlanBuilt: (resource) => {
            planned.push(resource.plan);
            executableResources.push(resource);
          },
        });

        const report = results[0];
        assertEquals(report.diagnostics?.length, 7);
        assertEquals(
          report.diagnostics?.every((diagnostic) =>
            diagnostic.severity === "warning" &&
            diagnostic.code.startsWith("skipped_")
          ),
          true,
        );
        assertEquals(report.diagnostics?.[0].name, "MISSING_VARIABLE");
        assertEquals(planned.length, 1);
        assertEquals(planned[0].operations, [{
          type: "set-actions-variable",
          variable: { name: "AVAILABLE", value: "" },
        }]);
        assertEquals(executableResources[0].desired.actions?.secrets, []);
        assertEquals(executableResources[0].desired.dependabot?.secrets, []);
        assertEquals(executableResources[0].desired.agents, {
          secrets: [],
          variables: [],
        });
        assertEquals(
          executableResources[0].desired.environments?.[0].secrets,
          [],
        );
        assertEquals(
          executableResources[0].desired.environments?.[0].variables,
          [],
        );
        if (mode === "apply") {
          assertEquals(runtime.applied[0].operations, [{
            type: "set-actions-variable",
            variable: { name: "AVAILABLE", value: "" },
          }]);
        }
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test("apply keeps variable overrides separate from the secret provider", async () => {
  const root = await runtimeValuesConfigurationDirectory();
  try {
    const runtime = new FakeRuntime([metadata("sample")]);
    const variableLookups: string[] = [];
    const secretLookups: string[] = [];
    runtime.value = (name) => {
      secretLookups.push(name);
      return "mutation-provider:" + name;
    };
    const loaded = await loadConfigurationDirectory(root);
    const planned: ExecutableResourcePlan[] = [];

    await apply(runtime, loaded, {
      mode: "plan",
      values: (name) => {
        variableLookups.push(name);
        return "variable-override:" + name;
      },
      onPlanBuilt: (resource) => {
        planned.push(resource);
      },
      onRepositoryApplied: () => {},
    });

    assertEquals(variableLookups, [
      "AVAILABLE",
      "MISSING_VARIABLE",
      "MISSING_AGENTS_VARIABLE",
      "MISSING_ENVIRONMENT_VARIABLE",
    ]);
    assertEquals(secretLookups, [
      "MISSING_ACTIONS_SECRET",
      "MISSING_DEPENDABOT_SECRET",
      "MISSING_AGENTS_SECRET",
      "MISSING_ENVIRONMENT_SECRET",
    ]);
    assertEquals(planned[0].desired.actions?.variables, [
      { name: "AVAILABLE", value: "variable-override:AVAILABLE" },
      {
        name: "MISSING_VARIABLE",
        value: "variable-override:MISSING_VARIABLE",
      },
    ]);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test(
  "failed apply reports skipped runtime value diagnostics",
  async () => {
    const root = await runtimeValuesConfigurationDirectory();
    try {
      const runtime = new FakeRuntime(
        [metadata("sample")],
        new Set(),
        [],
        new Set(["sample"]),
      );
      const loaded = await loadConfigurationDirectory(root);
      const results: RepositoryReport[] = [];

      await apply(runtime, loaded, {
        mode: "apply",
        skipMissingValues: true,
        values: (name) => {
          if (name === "AVAILABLE") return "";
          throw new MissingRuntimeValueError(name);
        },
        onRepositoryApplied: (report) => {
          results.push(report);
        },
      });

      assertEquals(results[0].status, "failed");
      assertEquals(results[0].diagnostics?.length, 7);
      assertEquals(
        results[0].diagnostics?.every((diagnostic) =>
          diagnostic.severity === "warning" &&
          diagnostic.code.startsWith("skipped_")
        ),
        true,
      );
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test(
  "skip-missing-values does not swallow other runtime failures",
  async () => {
    const root = await runtimeValuesConfigurationDirectory();
    try {
      const runtime = new FakeRuntime([metadata("sample")]);
      const loaded = await loadConfigurationDirectory(root);
      const results: RepositoryReport[] = [];

      await apply(runtime, loaded, {
        mode: "plan",
        skipMissingValues: true,
        values: () => {
          throw new Error("provider outage");
        },
        onRepositoryApplied: (report) => {
          results.push(report);
        },
      });

      assertEquals(results[0].status, "failed");
      assertEquals(results[0].error, "provider outage");
      assertEquals(results[0].diagnostics, undefined);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);

Deno.test("template-scoped plan resolves only classified repositories", async () => {
  const root = await configurationDirectory();
  try {
    const runtime = new FakeRuntime([
      metadata("broken"),
      metadata("sample"),
      metadata("unmatched"),
    ]);
    const loaded = await loadConfigurationDirectory(root);
    const results: RepositoryReport[] = [];

    await apply(runtime, loaded, {
      mode: "plan",
      template: "repository:code",
      onRepositoryApplied: (report) => {
        results.push(report);
      },
    });

    assertEquals(runtime.readRepositories, ["broken", "sample"]);
    assertEquals(results.map((result) => result.repository), [
      "broken",
      "sample",
    ]);
    assertEquals(results.every((result) => result.status === "planned"), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("template-scoped plan is a successful no-op without matches", async () => {
  const root = await configurationDirectory();
  try {
    const runtime = new FakeRuntime([metadata("other")]);
    const loaded = await loadConfigurationDirectory(root);
    const results: RepositoryReport[] = [];

    await apply(runtime, loaded, {
      mode: "plan",
      template: "repository:code",
      onRepositoryApplied: (report) => {
        results.push(report);
      },
    });

    assertEquals(runtime.readRepositories, []);
    assertEquals(results, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("fresh apply rechecks the first resource after all resources are prepared", async () => {
  const root = await configurationDirectory();
  try {
    const runtime = new FakeRuntime(
      [metadata("sample"), metadata("broken")],
      new Set(),
      [],
      new Set(["sample"]),
    );
    const results = await applyResults(runtime, root, "apply");

    assertEquals(runtime.applied, []);
    assertEquals(results[0].status, "failed");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("fresh apply stops at a recheck conflict by default", async () => {
  const root = await configurationDirectory(undefined, [
    "first",
    "second",
    "third",
  ]);
  try {
    const runtime = new FakeRuntime(
      [metadata("first"), metadata("second")],
      new Set(),
      [],
      new Set(["first"]),
    );
    const results = await applyResults(runtime, root, "apply");

    assertEquals(runtime.applied, []);
    assertEquals(
      results.map((item) => [item.repository, item.status, item.errorCode]),
      [["first", "failed", "state_changed"]],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("fresh apply continues past recheck conflicts when opted in", async () => {
  const root = await configurationDirectory(undefined, [
    "first",
    "second",
    "third",
  ]);
  try {
    const runtime = new FakeRuntime(
      [metadata("first"), metadata("second"), metadata("third")],
      new Set(),
      [],
      new Set(["first", "third"]),
    );
    const results = await applyResults(runtime, root, "apply", {
      continueOnConflict: true,
    });

    assertEquals(runtime.applied.map((plan) => plan.repository), ["second"]);
    assertEquals(
      results.map((item) => [
        item.repository,
        item.status,
        item.errorCode,
        item.retryable,
      ]),
      [
        ["first", "failed", "state_changed", true],
        [
          "second",
          runtime.applied[0].operations.length === 0 ? "unchanged" : "applied",
          undefined,
          undefined,
        ],
        ["third", "failed", "state_changed", true],
      ],
    );
    assertEquals(
      runtime.recheckOptions.map((options) => options?.planSource),
      ["fresh", "fresh", "fresh"],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (
  const failure of [
    { name: "a failed mutation", configure: "failOnApply" },
    { name: "a non-conflict recheck error", configure: "brokenOnRecheck" },
  ] as const
) {
  Deno.test(
    "continue-on-conflict still stops the run after " + failure.name,
    async () => {
      const root = await configurationDirectory(undefined, [
        "first",
        "second",
        "third",
      ]);
      try {
        const runtime = new FakeRuntime(
          [metadata("first"), metadata("second"), metadata("third")],
          new Set(),
          [],
          new Set(["first"]),
        );
        runtime[failure.configure].add("second");
        const results = await applyResults(runtime, root, "apply", {
          continueOnConflict: true,
        });

        assertEquals(
          runtime.applied.map((plan) => plan.repository),
          failure.configure === "failOnApply" ? ["second"] : [],
        );
        assertEquals(
          results.map((item) => [item.repository, item.status]),
          [
            ["first", "failed"],
            ["second", "failed"],
          ],
        );
        assertEquals(results[1].retryable, undefined);
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    },
  );
}

Deno.test("a typed conflict thrown during mutation is never retryable", async () => {
  const root = await configurationDirectory(undefined, [
    "first",
    "second",
    "third",
  ]);
  try {
    const runtime = new FakeRuntime([
      metadata("first"),
      metadata("second"),
      metadata("third"),
    ]);
    runtime.conflictOnApply.add("first");
    const output: string[] = [];
    const code = await main(
      ["apply", "--path", root, "--format", "json", "--continue-on-conflict"],
      {
        runtime,
        write: (value) => output.push(value),
        writeError: () => {},
      },
    );

    assertEquals(code, 1);
    assertEquals(runtime.applied.map((plan) => plan.repository), ["first"]);
    const report = JSON.parse(output.join("\n"));
    assertEquals(
      report.repositories.map((item: RepositoryReport) => [
        item.repository,
        item.status,
        item.errorCode,
        item.retryable,
      ]),
      [["first", "failed", "state_changed", false]],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (
  const scenario of [
    { name: "only retryable conflicts", failOnApply: [], code: 3 },
    {
      name: "a conflict and a mutation failure",
      failOnApply: ["second"],
      code: 1,
    },
  ]
) {
  Deno.test(
    "CLI continue-on-conflict exits " + scenario.code + " for " +
      scenario.name,
    async () => {
      const root = await configurationDirectory(undefined, [
        "first",
        "second",
        "third",
      ]);
      try {
        const runtime = new FakeRuntime(
          [metadata("first"), metadata("second")],
          new Set(),
          [],
          new Set(["first"]),
        );
        for (const name of scenario.failOnApply) runtime.failOnApply.add(name);
        const output: string[] = [];
        const code = await main(
          [
            "apply",
            "--path",
            root,
            "--format",
            "json",
            "--continue-on-conflict",
          ],
          {
            runtime,
            write: (value) => output.push(value),
            writeError: () => {},
          },
        );

        assertEquals(code, scenario.code);
        assertEquals(runtime.applied.map((plan) => plan.repository), [
          "second",
        ]);
        const report = JSON.parse(output.join("\n"));
        assertEquals(
          report.repositories.map((item: RepositoryReport) => item.repository),
          ["first", "second"],
        );
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    },
  );
}

async function retryResults(
  runtime: FakeRuntime,
  retryConflicts: number,
): Promise<{ results: RepositoryReport[]; delays: number[] }> {
  const root = await configurationDirectory(undefined, [
    "first",
    "second",
    "third",
  ]);
  try {
    const loaded = await loadConfigurationDirectory(root);
    const results: RepositoryReport[] = [];
    const delays: number[] = [];
    await apply(runtime, loaded, {
      mode: "apply",
      retryConflicts,
      retryDelayMs: 1500,
      sleep: (milliseconds) => {
        delays.push(milliseconds);
        return Promise.resolve();
      },
      onRepositoryApplied: (report) => {
        results.push(report);
      },
    });
    return { results, delays };
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("conflict retries re-plan only the conflicting repository and report it once", async () => {
  const runtime = new FakeRuntime([metadata("first"), metadata("second")]);
  runtime.conflictsRemaining.set("first", 1);
  const { results, delays } = await retryResults(runtime, 2);

  assertEquals(delays, [1500]);
  assertEquals(runtime.discoveredTargets, [undefined, "first"]);
  assertEquals(runtime.applied.map((plan) => plan.repository), [
    "second",
    "first",
  ]);
  assertEquals(
    results.map((item) => [
      item.repository,
      item.status,
      item.errorCode,
      item.attempts,
    ]),
    [
      ["second", "applied", undefined, undefined],
      ["first", "applied", undefined, 2],
    ],
  );
});

Deno.test("conflict retries report the last conflict after the final attempt", async () => {
  const runtime = new FakeRuntime([metadata("first"), metadata("second")]);
  runtime.conflictsRemaining.set("first", 10);
  const { results, delays } = await retryResults(runtime, 2);

  assertEquals(delays, [1500, 1500]);
  assertEquals(runtime.discoveredTargets, [undefined, "first", "first"]);
  assertEquals(runtime.applied.map((plan) => plan.repository), ["second"]);
  assertEquals(
    results.map((item) => [
      item.repository,
      item.status,
      item.errorCode,
      item.retryable,
      item.attempts,
    ]),
    [
      ["second", "applied", undefined, undefined, undefined],
      ["first", "failed", "state_changed", true, 3],
    ],
  );
  assertEquals(results[1].changed, ["settings.hasIssues"]);
});

Deno.test("conflict retries never run after a mutation failure", async () => {
  const runtime = new FakeRuntime([
    metadata("first"),
    metadata("second"),
    metadata("third"),
  ]);
  runtime.conflictsRemaining.set("first", 1);
  runtime.failOnApply.add("second");
  const { results, delays } = await retryResults(runtime, 3);

  assertEquals(delays, []);
  assertEquals(runtime.discoveredTargets, [undefined]);
  assertEquals(runtime.applied.map((plan) => plan.repository), ["second"]);
  assertEquals(
    results.map((item) => [
      item.repository,
      item.status,
      item.errorCode,
      item.attempts,
    ]),
    [
      ["second", "failed", undefined, undefined],
      ["first", "failed", "state_changed", undefined],
    ],
  );
});

Deno.test("conflict retries stop when a retried repository fails during mutation", async () => {
  const runtime = new FakeRuntime([
    metadata("first"),
    metadata("second"),
    metadata("third"),
  ]);
  runtime.conflictsRemaining.set("first", 1);
  runtime.conflictsRemaining.set("third", 1);
  runtime.failOnApply.add("first");
  const { results, delays } = await retryResults(runtime, 3);

  assertEquals(delays, [1500]);
  assertEquals(runtime.discoveredTargets, [undefined, "first"]);
  assertEquals(
    results.map((item) => [item.repository, item.status, item.attempts]),
    [
      ["second", "applied", undefined],
      ["first", "failed", 2],
      ["third", "failed", undefined],
    ],
  );
  assertEquals(results[2].errorCode, "state_changed");
});

for (
  const identifier of ["first", "example-org/first"]
) {
  Deno.test(
    "conflict retries surface discovery failures and stop (" + identifier +
      ")",
    async () => {
      const runtime = new FakeRuntime([
        metadata("first"),
        metadata("second"),
        metadata("third"),
      ]);
      runtime.conflictsRemaining.set("first", 1);
      runtime.conflictsRemaining.set("third", 1);
      runtime.targetDiscoveryFailures.set("first", [{
        repository: identifier,
        error: new Error("permission denied"),
      }]);
      const { results, delays } = await retryResults(runtime, 3);

      assertEquals(delays, [1500]);
      assertEquals(runtime.discoveredTargets, [undefined, "first"]);
      assertEquals(
        results.map((item) => [
          item.repository,
          item.status,
          item.error,
          item.errorCode,
          item.attempts,
        ]),
        [
          ["second", "applied", undefined, undefined, undefined],
          [identifier, "failed", "permission denied", undefined, 2],
          [
            "third",
            "failed",
            "Resource state changed after apply preparation",
            "state_changed",
            undefined,
          ],
        ],
      );
    },
  );
}

for (const reason of ["not_found", "out_of_scope"] as const) {
  Deno.test(
    "conflict retries keep the conflict when retry discovery reports " +
      reason,
    async () => {
      const runtime = new FakeRuntime([
        metadata("first"),
        metadata("second"),
        metadata("third"),
      ]);
      runtime.conflictsRemaining.set("first", 1);
      runtime.conflictsRemaining.set("third", 1);
      runtime.targetDiscoveryFailures.set("first", [{
        repository: "first",
        error: new Error("selection result"),
        reason,
      }]);
      const { results, delays } = await retryResults(runtime, 3);

      assertEquals(delays, [1500]);
      assertEquals(runtime.discoveredTargets, [undefined, "first", "third"]);
      assertEquals(
        results.map((item) => [
          item.repository,
          item.status,
          item.errorCode,
          item.retryable,
          item.attempts,
        ]),
        [
          ["second", "applied", undefined, undefined, undefined],
          ["first", "failed", "state_changed", true, 2],
          ["third", "applied", undefined, undefined, 2],
        ],
      );
    },
  );
}

Deno.test("conflict retries keep the conflict of a repository that left the target set", async () => {
  const runtime = new FakeRuntime([metadata("first"), metadata("second")]);
  runtime.conflictsRemaining.set("first", 1);
  runtime.hiddenOnTarget.add("first");
  const { results, delays } = await retryResults(runtime, 3);

  assertEquals(delays, [1500]);
  assertEquals(runtime.discoveredTargets, [undefined, "first"]);
  assertEquals(
    results.map((item) => [
      item.repository,
      item.status,
      item.errorCode,
      item.retryable,
      item.attempts,
    ]),
    [
      ["second", "applied", undefined, undefined, undefined],
      ["first", "failed", "state_changed", true, 2],
    ],
  );
});

Deno.test("CLI retries conflicts, records attempts and exits 0 once they succeed", async () => {
  const root = await configurationDirectory(undefined, ["first", "second"]);
  try {
    const runtime = new FakeRuntime([metadata("first"), metadata("second")]);
    runtime.conflictsRemaining.set("first", 1);
    const output: string[] = [];
    const events = root + "/events.ndjson";
    const code = await main(
      [
        "apply",
        "--path",
        root,
        "--format",
        "json",
        "--retry-conflicts",
        "1",
        "--retry-delay",
        "0ms",
        "--events-output",
        events,
      ],
      {
        runtime,
        write: (value) => output.push(value),
        writeError: () => {},
      },
    );

    assertEquals(code, 0);
    const report = JSON.parse(output.join("\n"));
    assertEquals(
      report.repositories.map((item: RepositoryReport) => [
        item.repository,
        item.attempts,
      ]),
      [["second", undefined], ["first", 2]],
    );
    assertEquals(report.inspection.resources.length, 2);
    const applied = (await Deno.readTextFile(events)).trim().split("\n")
      .map((line) => JSON.parse(line))
      .filter((event) => event.type === "resource.applied");
    assertEquals(
      applied.map((event) => [event.subject.id, event.data.attempts]),
      [["second", undefined], ["first", 2]],
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (
  const invalid of [
    {
      args: ["--retry-conflicts", "1", "--plan", "plan.json"],
      message: "Cannot combine --retry-conflicts with --plan",
    },
    {
      args: ["--retry-delay", "5s"],
      message: "--retry-delay requires --retry-conflicts",
    },
    {
      args: ["--retry-conflicts", "1", "--retry-delay", "soon"],
      message: "--retry-delay must be a duration",
    },
    {
      args: ["--retry-conflicts", "1", "--retry-delay", "61m"],
      message: "--retry-delay must not exceed 60m",
    },
    {
      args: ["--retry-conflicts", "11"],
      message: "--retry-conflicts must be an integer from 0 to 10",
    },
  ]
) {
  Deno.test(
    "CLI rejects invalid conflict retry options: " + invalid.message,
    async () => {
      const root = await configurationDirectory();
      try {
        const runtime = new FakeRuntime([metadata("sample")]);
        const errors: string[] = [];
        const code = await main(
          ["apply", "--path", root, ...invalid.args],
          {
            runtime,
            write: () => {},
            writeError: (value) => errors.push(value),
          },
        );

        assertEquals(code, 1);
        assertStringIncludes(errors.join("\n"), invalid.message);
        assertEquals(runtime.discoveredTargets, []);
      } finally {
        await Deno.remove(root, { recursive: true });
      }
    },
  );
}

Deno.test("fresh apply prepares all resources before the first mutation", async () => {
  const root = await configurationDirectory();
  try {
    const runtime = new FakeRuntime(
      [metadata("sample"), metadata("broken")],
      new Set(["broken"]),
    );
    const results = await applyResults(runtime, root, "apply");

    assertEquals(runtime.applied, []);
    assertEquals(
      results.map((item) => [item.repository, item.status]),
      [
        ["broken", "failed"],
        ["sample", "failed"],
      ],
    );
    assertEquals(
      results.find((item) => item.repository === "sample")?.error,
      "Apply aborted before mutation because another resource failed during preparation",
    );
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("apply returns a structured report without runtime values or file contents", async () => {
  const root = await sensitiveConfigurationDirectory();
  try {
    const runtime = new FakeRuntime([metadata("sample")]);
    const loaded = await loadConfigurationDirectory(root);
    const results: RepositoryReport[] = [];
    await apply(runtime, loaded, {
      mode: "plan",
      values: () => "runtime-private-value",
      onRepositoryApplied: (report) => {
        results.push(report);
      },
    });

    const serialized = JSON.stringify(results);

    assertEquals(serialized.includes("runtime-private-value"), false);
    assertEquals(serialized.includes("file-private-content"), false);
    assertEquals(serialized.includes("[redacted]"), false);
    assertEquals(serialized.includes("managed.txt"), true);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("apply reports discovery failures without stopping other repositories", async () => {
  const root = await configurationDirectory();
  try {
    const runtime = new FakeRuntime(
      [metadata("sample")],
      new Set(),
      [{ repository: "missing", error: new Error("not found") }],
    );
    const results = await applyResults(runtime, root, "plan");

    assertEquals(
      results.map((item) => [item.repository, item.status]),
      [
        ["missing", "failed"],
        ["sample", "planned"],
      ],
    );
    assertEquals(results[0].error, "not found");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("apply ignores unmatched repositories when configured", async () => {
  const root = await configurationDirectory({
    unmatchedRepositories: "ignore",
  });
  try {
    const runtime = new FakeRuntime([
      metadata("unmatched"),
      metadata("sample"),
    ]);
    const results = await applyResults(runtime, root, "plan");

    assertEquals(
      results.map((item) => [item.repository, item.status]),
      [["sample", "planned"]],
    );
    assertEquals(runtime.applied, []);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("apply invokes completion callback exactly once when callback fails", async () => {
  const root = await configurationDirectory();
  try {
    const runtime = new FakeRuntime([metadata("sample")]);
    const loaded = await loadConfigurationDirectory(root);
    let calls = 0;

    await assertRejects(
      () =>
        apply(runtime, loaded, {
          mode: "plan",
          onRepositoryApplied: () => {
            calls++;
            throw new Error("event write failed");
          },
        }),
      Error,
      "event write failed",
    );

    assertEquals(calls, 1);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("apply isolates repository failures", async () => {
  const root = await configurationDirectory();
  try {
    const runtime = new FakeRuntime(
      [metadata("broken"), metadata("sample")],
      new Set(["broken"]),
    );
    const results = await applyResults(runtime, root, "plan");

    assertEquals(
      results.map((item) => item.status),
      ["failed", "planned"],
    );
    assertEquals(results[0].error, "read failed");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

async function configurationDirectory(
  settings?: { readonly unmatchedRepositories?: "error" | "ignore" },
  names: readonly string[] = ["sample", "broken"],
): Promise<string> {
  const root = await Deno.makeTempDir();
  await Deno.mkdir(root + "/templates");

  await Deno.writeTextFile(
    root + "/octosmith.yml",
    [
      "version: 1",
      "organization: acme",
      "repositories:",
      '  scope: { include: { names: ["*"] } }',
      ...(settings?.unmatchedRepositories !== undefined
        ? [
          "  settings:",
          "    unmatched_repositories: " + settings.unmatchedRepositories,
        ]
        : []),
      "",
    ].join("\n"),
  );

  await Deno.writeTextFile(
    root + "/templates/code.yml",
    [
      "version: 1",
      "kind: repository",
      "match:",
      "  include:",
      "    names:",
      ...names.map((name) => "      - " + name),
      "repository:",
      "  settings:",
      "    has_issues: false",
      "",
    ].join("\n"),
  );

  return root;
}

async function sensitiveConfigurationDirectory(): Promise<string> {
  const root = await Deno.makeTempDir();
  await Deno.mkdir(root + "/templates");
  await Deno.mkdir(root + "/files");

  await Deno.writeTextFile(
    root + "/octosmith.yml",
    [
      "version: 1",
      "organization: acme",
      'repositories: { scope: { include: { names: ["sample"] } } }',
      "",
    ].join("\n"),
  );
  await Deno.writeTextFile(root + "/files/managed.txt", "file-private-content");
  await Deno.writeTextFile(
    root + "/templates/code.yml",
    [
      "version: 1",
      "kind: repository",
      "match:",
      "  include:",
      "    names:",
      "      - sample",
      "repository:",
      "  actions:",
      "    variables:",
      "      - REGION",
      "  files:",
      "    managed.txt:",
      "      ensure: exact",
      "      source: files/managed.txt",
      "",
    ].join("\n"),
  );

  return root;
}

async function runtimeValuesConfigurationDirectory(): Promise<string> {
  const root = await Deno.makeTempDir();
  await Deno.mkdir(root + "/templates");
  await Deno.writeTextFile(
    root + "/octosmith.yml",
    [
      "version: 1",
      "organization: acme",
      "repositories:",
      '  scope: { include: { names: ["sample"] } }',
      "  settings:",
      "    collection_management: strict",
      "",
    ].join("\n"),
  );
  await Deno.writeTextFile(
    root + "/templates/code.yml",
    [
      "version: 1",
      "kind: repository",
      "match:",
      '  include: { names: ["sample"] }',
      "repository:",
      "  actions:",
      "    variables: [AVAILABLE, MISSING_VARIABLE]",
      "    secrets: [MISSING_ACTIONS_SECRET]",
      "  dependabot:",
      "    secrets: [MISSING_DEPENDABOT_SECRET]",
      "  agents:",
      "    variables: [MISSING_AGENTS_VARIABLE]",
      "    secrets: [MISSING_AGENTS_SECRET]",
      "  environments:",
      "    - name: production",
      "      variables: [MISSING_ENVIRONMENT_VARIABLE]",
      "      secrets: [MISSING_ENVIRONMENT_SECRET]",
      "",
    ].join("\n"),
  );
  return root;
}

function metadata(name: string): RepositoryMetadata {
  return {
    name,
    teams: [],
    visibility: "private",
    properties: {},
  };
}

async function applyResults(
  runtime: ApplyRuntime,
  root: string,
  mode: "plan" | "apply",
  options: {
    readonly values?: (name: string) => string;
    readonly continueOnConflict?: boolean;
  } = {},
): Promise<RepositoryReport[]> {
  const loaded = await loadConfigurationDirectory(root);
  const results: RepositoryReport[] = [];

  await apply(runtime, loaded, {
    mode,
    ...options,
    onRepositoryApplied: (report) => {
      results.push(report);
    },
  });

  return results;
}
