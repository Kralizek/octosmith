import {
  ApplyConflictError,
  buildApplyEvaluations,
  buildPlan,
  classifyResource,
  type DesiredState,
  diffOwnedCurrentState,
  type ExecutableResourcePlan,
  fileExecutionBranch,
  hashCanonical,
  inspectResource,
  type LoadedConfiguration,
  LocalGitBootstrap,
  MissingRuntimeValueError,
  type Operation,
  preflightRuntimeReferences,
  projectOwnedCurrentState,
  type PullRequestResult,
  reportFailedRepository,
  reportPlannedRepository,
  type RepositoryGitBootstrap,
  resolveDesiredState,
  type ResourceInspection,
  type RuntimeReference,
  type RuntimeReferenceDiagnostic,
  type RuntimeValueProvider,
  secretPolicyDiagnostics,
  shouldIncludeSecrets,
  withoutSkippedRuntimeValues,
} from "@octosmith/octosmith";
import {
  executeExecutableResources,
  type RecheckOptions,
} from "./execution.ts";
import {
  applyPlan,
  type ApplyPlanResult,
  discoverRepositories,
  FetchGitHubClient,
  getGitHubOwnerDeclaration,
  type GitHubClient,
  type GitHubOwner,
  GitHubRepositoryBootstrap,
  GitHubRepositoryMutationSink,
  GitHubRepositoryStateSource,
  type GitHubResponseTrace,
  readCurrentState,
  type RepositoryDiscoveryResult,
  resolveGitHubOwnerContext,
} from "@octosmith/octosmith";
import { resolveTemplateIdentity } from "./template.ts";

export type { RecheckOptions } from "./execution.ts";

/** Describes apply mode. */
export type ApplyMode = "plan" | "apply";

/** Describes apply runtime. */
export interface ApplyRuntime {
  /** Required for personal saved-plan replay; organization replay may use resolveOwner. */
  readonly client?: GitHubClient;
  readonly value?: RuntimeValueProvider;
  readonly bootstrap?: RepositoryGitBootstrap;

  /** Resolve online owner identity for organization saved-plan replay. */
  resolveOwner?(loaded: LoadedConfiguration): Promise<GitHubOwner>;

  discover(
    loaded: LoadedConfiguration,
    resource?: string,
  ): Promise<RepositoryDiscoveryResult>;

  read(
    desired: DesiredState,
    operations?: readonly Operation[],
  ): Promise<import("@octosmith/octosmith").CurrentState>;

  prepare(resource: ExecutableResourcePlan): void | Promise<void>;

  recheck(
    resource: ExecutableResourcePlan,
    options?: RecheckOptions,
  ): void | Promise<void>;

  apply(
    resource: ExecutableResourcePlan,
    onPullRequest?: (result: PullRequestResult) => void | Promise<void>,
  ): Promise<ApplyPlanResult>;
}

/** Describes GitHub runtime options. */
export interface GitHubRuntimeOptions {
  readonly token: string;
  readonly secretValue?: RuntimeValueProvider;
  readonly baseUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly trace?: (entry: GitHubResponseTrace) => void;
  readonly traceGroup?: (name: string) => void;
}

/** Create the GitHub-backed runtime used by plan and apply commands. */
export function createGitHubRuntime(
  options: GitHubRuntimeOptions,
): ApplyRuntime {
  const client = new FetchGitHubClient({
    token: options.token,
    baseUrl: options.baseUrl,
    fetch: options.fetch,
    trace: options.trace,
  });
  const secretValue = options.secretValue ?? environmentValue;
  let source: GitHubRepositoryStateSource | undefined;
  let sink: GitHubRepositoryMutationSink | undefined;
  let loadedConfiguration: LoadedConfiguration | undefined;
  let fileChanges:
    LoadedConfiguration["configuration"]["repositories"]["fileChanges"];
  const preparedSinks = new Map<
    string,
    import("@octosmith/octosmith").RepositoryMutationSink
  >();
  const owners = new Map<string, Promise<GitHubOwner>>();
  const resolveOwner = async (loaded: LoadedConfiguration) => {
    const declaration = getGitHubOwnerDeclaration(loaded.configuration);
    const key = declaration.type + ":" + declaration.login.toLowerCase();
    let resolution = owners.get(key);
    if (!resolution) {
      resolution = resolveGitHubOwnerContext(client, declaration);
      owners.set(key, resolution);
    }
    return await resolution;
  };

  const prepareSink = async (
    resource: ExecutableResourcePlan,
    managedFiles: ExecutableResourcePlan["plan"]["managedFiles"],
  ) => {
    if (!sink) {
      throw new Error("GitHub runtime has not discovered repositories yet");
    }
    const prepared = sink.prepare
      ? await sink.prepare(
        resource.plan.repository,
        resource.plan.operations,
        resource.current.filesBranch ??
          resource.current.settings.defaultBranch,
        managedFiles,
        (resource.skippedRuntimeReferences?.length ?? 0) === 0,
      )
      : sink;
    preparedSinks.set(resource.plan.repository, prepared);
  };

  return {
    client,
    value: secretValue,
    resolveOwner,
    bootstrap: new LocalGitBootstrap({
      token: () => options.token,
      baseUrl: options.baseUrl,
    }),

    async discover(loaded, repository) {
      options.traceGroup?.(
        loaded.configuration.owner !== undefined
          ? "personal account"
          : "organization",
      );
      const owner = await resolveOwner(loaded);
      const resolvedConfiguration: LoadedConfiguration = {
        ...loaded,
        configuration: {
          ...loaded.configuration,
          organization: owner.login,
          ...(loaded.configuration.owner !== undefined && {
            owner: owner.login,
          }),
        },
      };
      loadedConfiguration = resolvedConfiguration;
      source = new GitHubRepositoryStateSource(
        client,
        owner.login,
        owner.type,
      );
      fileChanges = loaded.configuration.repositories.fileChanges ?? {
        mode: "pull_request",
      };
      sink = new GitHubRepositoryMutationSink({
        bootstrap: new GitHubRepositoryBootstrap(
          client,
          owner.login,
        ),
        client,
        owner: owner.login,
        ownerType: owner.type,
        secretValue,
        fileChanges,
      });
      preparedSinks.clear();

      return await discoverRepositories(
        client,
        resolvedConfiguration,
        repository,
      );
    },

    async read(desired, operations) {
      options.traceGroup?.("repository: " + desired.repository);

      if (!source) {
        throw new Error("GitHub runtime has not discovered repositories yet");
      }

      return await readCurrentState(source, desired, operations, {
        authoritativeFiles: fileChanges?.mode === "pull_request",
      });
    },

    async prepare(resource) {
      if (!sink) {
        throw new Error("GitHub runtime has not discovered repositories yet");
      }

      validateFileDeliveryPreconditions(resource, fileChanges);
      if (fileChanges?.mode === "pull_request") {
        const expected = {
          branch: resource.current.filesBranch ??
            resource.current.settings.defaultBranch,
          ...(resource.current.history?.initialized === false
            ? { uninitialized: true }
            : { baseSha: resource.current.filesBaseSha }),
          ...(resource.current.bootstrapFile
            ? { bootstrapCleanup: { sha: resource.current.bootstrapFile.sha } }
            : resource.current.history?.initialized === false
            ? { bootstrapCleanup: { afterInitialization: true } }
            : {}),
          files: [...(resource.desired.files ?? [])].sort((left, right) =>
            left.path < right.path ? -1 : left.path > right.path ? 1 : 0
          ),
        };
        if (
          (resource.current.filesBaseSha === undefined &&
            resource.current.history?.initialized !== false) ||
          resource.plan.managedFiles === undefined ||
          (await hashCanonical(expected)).hash !==
            (await hashCanonical(resource.plan.managedFiles)).hash
        ) {
          throw new Error(
            "Missing or incomplete managed-file desired-state snapshot",
          );
        }
      }
      await prepareSink(resource, resource.plan.managedFiles);
    },

    async recheck(resource, recheckOptions = {}) {
      if (!source || !loadedConfiguration) {
        throw new Error("GitHub runtime has not discovered repositories yet");
      }
      // A fresh apply replans from live state on rerun; a saved plan cannot.
      const retryable = recheckOptions.planSource === "fresh";

      const discovery = await discoverRepositories(
        client,
        loadedConfiguration,
        resource.desired.repository,
      );
      if (
        discovery.failures.length > 0 || discovery.repositories.length !== 1
      ) {
        // Only a definite selection result is a conflict. Authentication,
        // permission, transport and ownership errors keep their own message
        // and are never retryable conflicts.
        const failure = discovery.failures.find((item) =>
          item.reason === undefined
        );
        if (failure !== undefined) {
          throw failure.error;
        }
        throw new ApplyConflictError("selection_changed", { retryable });
      }
      const metadata = discovery.repositories[0];
      const classification = classifyResource(loadedConfiguration, metadata);
      if (
        (classification.status !== "matched" &&
          classification.status !== "fallback") ||
        classification.template !== resource.desired.template
      ) {
        throw new ApplyConflictError("template_changed", { retryable });
      }

      const current = await readCurrentState(
        source,
        resource.desired,
        resource.plan.operations,
        { authoritativeFiles: fileChanges?.mode === "pull_request" },
      );
      // A fresh PR-mode plan only depends on the managed paths at the target,
      // not on the target commit itself. Compare managed blobs instead of the
      // commit, then move the prepared snapshot to the verified commit so
      // delivery validates against the same target this recheck observed.
      const rebase = recheckOptions.planSource === "fresh" &&
        fileChanges?.mode === "pull_request" &&
        resource.plan.managedFiles?.baseSha !== undefined &&
        resource.current.filesBaseSha !== undefined &&
        current.filesBaseSha !== undefined;
      const project = (state: typeof current) =>
        projectOwnedCurrentState(
          state,
          resource.desired,
          resource.plan.operations,
          resource.skippedRuntimeReferences,
          { managedFileBase: rebase ? "paths" : "commit" },
        );
      const beforeState = project(resource.current);
      const afterState = project(current);
      const before = await hashCanonical(beforeState);
      const after = await hashCanonical(afterState);

      if (before.hash !== after.hash) {
        throw new ApplyConflictError("state_changed", {
          retryable,
          changed: diffOwnedCurrentState(beforeState, afterState),
        });
      }

      if (
        rebase && resource.plan.managedFiles !== undefined &&
        current.filesBaseSha !== resource.current.filesBaseSha
      ) {
        await prepareSink(resource, {
          ...resource.plan.managedFiles,
          baseSha: current.filesBaseSha!,
        });
      }
    },

    async apply(resource, onPullRequest) {
      const prepared = preparedSinks.get(resource.plan.repository);
      if (!prepared) {
        throw new Error(
          "Executable resource was not prepared before mutation: " +
            resource.plan.repository,
        );
      }

      preparedSinks.delete(resource.plan.repository);
      return await applyPlan(
        {
          prepare: () => prepared,
          apply: prepared.apply.bind(prepared),
        },
        resource.plan,
        { onPullRequest },
      );
    },
  };
}

/** Describes apply options. */
export interface ApplyOptions {
  readonly onPullRequest?: (result: PullRequestResult) => void | Promise<void>;
  readonly mode: ApplyMode;
  readonly resource?: string;
  readonly template?: string;
  /** Override runtime values for variables; secrets use the runtime provider. */
  readonly values?: RuntimeValueProvider;
  readonly skipMissingValues?: boolean;
  readonly includeSecrets?: boolean;
  readonly onResourceInspected?: (resource: ResourceInspection) => void;
  readonly onRepositoryApplied: (
    report: import("@octosmith/octosmith").RepositoryReport,
  ) => void | Promise<void>;
  readonly onPlanBuilt?: (
    resource: ExecutableResourcePlan,
  ) => void | Promise<void>;
  /** Continue with later repositories after a pre-mutation recheck conflict. */
  readonly continueOnConflict?: boolean;
  /**
   * Re-plan and re-apply repositories that fail with a retryable recheck
   * conflict, up to this many extra attempts (apply mode only). Implies
   * {@link ApplyOptions.continueOnConflict} for the first pass.
   */
  readonly retryConflicts?: number;
  /** Delay before each retry pass, in milliseconds (default `0`). */
  readonly retryDelayMs?: number;
  /** Wait implementation for retry delays; defaults to a timer. */
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

/** Plan or apply configuration for the targeted resource set. */
export async function apply(
  runtime: ApplyRuntime,
  loaded: LoadedConfiguration,
  options: ApplyOptions,
): Promise<void> {
  if (options.resource !== undefined && options.resource.length === 0) {
    throw new Error("Resource target must not be empty");
  }
  if (options.resource !== undefined && options.template !== undefined) {
    throw new Error(
      "Cannot combine a template filter with a repository target",
    );
  }
  const retries = options.retryConflicts ?? 0;
  if (!Number.isInteger(retries) || retries < 0) {
    throw new Error("Conflict retry count must be a non-negative integer");
  }
  const template = options.template === undefined
    ? undefined
    : resolveTemplateIdentity(loaded, options.template);

  if (options.mode === "plan" || retries === 0) {
    await applyPass(runtime, loaded, options, template, options.resource);
    return;
  }

  await applyWithConflictRetries(runtime, loaded, options, template, retries);
}

type RepositoryReport = import("@octosmith/octosmith").RepositoryReport;

function isRetryableConflict(report: RepositoryReport): boolean {
  return report.status === "failed" && report.errorCode !== undefined &&
    report.retryable === true;
}

function isFailure(report: RepositoryReport): boolean {
  return report.status === "failed" || report.status === "partially-applied";
}

/**
 * Apply once, then re-plan only repositories that failed with a retryable
 * recheck conflict. Each such repository is reported once, with its final
 * outcome and attempt count. Retrying stops as soon as any repository fails
 * for another reason, so the run never continues past a mutation failure.
 */
async function applyWithConflictRetries(
  runtime: ApplyRuntime,
  loaded: LoadedConfiguration,
  options: ApplyOptions,
  template: string | undefined,
  retries: number,
): Promise<void> {
  const sleep = options.sleep ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));
  let stopped = false;
  const settle = async (report: RepositoryReport, attempts: number) => {
    if (isFailure(report) && !isRetryableConflict(report)) {
      stopped = true;
    }
    await options.onRepositoryApplied(
      attempts > 1 ? { ...report, attempts } : report,
    );
  };

  let held: { report: RepositoryReport; attempts: number }[] = [];
  await applyPass(
    runtime,
    loaded,
    {
      ...options,
      continueOnConflict: true,
      onRepositoryApplied: async (report) => {
        if (isRetryableConflict(report)) {
          held.push({ report, attempts: 1 });
        } else {
          await settle(report, 1);
        }
      },
    },
    template,
    options.resource,
  );

  for (
    let attempt = 2;
    attempt <= retries + 1 && held.length > 0 && !stopped;
    attempt++
  ) {
    await sleep(options.retryDelayMs ?? 0);
    const pending = held;
    held = [];

    for (const conflict of pending) {
      if (stopped) {
        held.push(conflict);
        continue;
      }

      const produced: RepositoryReport[] = [];
      await applyPass(
        runtime,
        loaded,
        {
          ...options,
          continueOnConflict: true,
          onResourceInspected: undefined,
          onRepositoryApplied: (report) => {
            produced.push(report);
          },
        },
        template,
        conflict.report.repository,
        { omitSelectionFailures: true },
      );
      const repository = conflict.report.repository;
      const report = produced.find((item) => item.repository === repository);
      // Surface every other report the attempt produced, such as a discovery
      // failure recorded under another identifier. Any such failure stops
      // further retries and replaces the stale conflict.
      const others = produced.filter((item) => item !== report);
      for (const other of others) {
        await settle(other, attempt);
      }

      if (report === undefined) {
        if (others.length === 0) {
          // Discovery succeeded but the repository is no longer in the target
          // set; keep its last conflict, counting this replan as an attempt.
          await settle(conflict.report, attempt);
        }
      } else if (isRetryableConflict(report) && attempt <= retries) {
        held.push({ report, attempts: attempt });
      } else {
        await settle(report, attempt);
      }
    }
  }

  for (const conflict of held) {
    await settle(conflict.report, conflict.attempts);
  }
}

async function applyPass(
  runtime: ApplyRuntime,
  loaded: LoadedConfiguration,
  options: ApplyOptions,
  template: string | undefined,
  target: string | undefined,
  pass: {
    /**
     * Drop discovery failures that are definite selection results (the target
     * is gone or out of scope), as if it had not been selected. Retry passes
     * use this so such a repository keeps its last conflict; other discovery
     * failures are always reported.
     */
    readonly omitSelectionFailures?: boolean;
  } = {},
): Promise<void> {
  const discovery = await runtime.discover(loaded, target);
  const repositories = template === undefined
    ? discovery.repositories
    : discovery.repositories.filter((repository) => {
      const classification = classifyResource(loaded, repository);
      return (classification.status === "matched" ||
        classification.status === "fallback") &&
        classification.template === template;
    });
  const values = options.values ?? runtime.value ?? environmentValue;
  const secretValues = runtime.value ?? environmentValue;
  const includeSecrets = shouldIncludeSecrets(
    loaded.configuration,
    options.includeSecrets,
  );
  const failures: import("@octosmith/octosmith").RepositoryReport[] = [];
  const prepared: ExecutableResourcePlan[] = [];

  for (const failure of discovery.failures) {
    if (pass.omitSelectionFailures && failure.reason !== undefined) {
      continue;
    }
    failures.push(
      reportFailedRepository(failure.repository, failure.error),
    );
  }

  for (const repository of repositories) {
    let template: string | undefined;
    let templateName: string | undefined;
    const skippedRuntimeReferences: RuntimeReference[] = [];
    const diagnostics: RuntimeReferenceDiagnostic[] = [];

    try {
      const inspection = inspectResource(loaded, repository);
      options.onResourceInspected?.(inspection);
      if (
        inspection.status === "unmatched" &&
        loaded.configuration.repositories.settings?.unmatchedRepositories ===
          "ignore"
      ) {
        continue;
      }
      let runtimeValues = values;

      if (
        inspection.status === "matched" || inspection.status === "fallback"
      ) {
        template = inspection.template;
        runtimeValues = preflightRuntimeReferences(
          template,
          loaded.templates[template],
          repository,
          values,
          {
            secretValues,
            includeSecrets,
            skipMissingValues: options.skipMissingValues,
            onSkipped: (reference, diagnostic) => {
              skippedRuntimeReferences.push(reference);
              diagnostics.push(diagnostic);
            },
          },
        );
      }

      const resolvedDesired = await resolveDesiredState(
        loaded,
        repository,
        runtimeValues,
        { skippedRuntimeReferences, includeSecrets },
      );
      diagnostics.push(...secretPolicyDiagnostics(resolvedDesired));
      template = resolvedDesired.template;
      templateName = resolvedDesired.templateName;

      const current = await runtime.read(resolvedDesired);
      const plan = buildPlan(current, resolvedDesired, {
        skippedRuntimeReferences,
      });
      const desired = withoutSkippedRuntimeValues(
        resolvedDesired,
        skippedRuntimeReferences,
      );
      const evaluations = buildApplyEvaluations(
        desired,
        plan.operations,
        current,
      );
      const executable = {
        desired,
        current,
        plan,
        evaluations,
        ...(diagnostics.length > 0 && { diagnostics }),
        ...(skippedRuntimeReferences.length > 0 && {
          skippedRuntimeReferences,
        }),
      };

      prepared.push(executable);
      await options.onPlanBuilt?.(executable);
    } catch (error) {
      failures.push(
        reportFailedRepository(
          repository.name,
          error,
          template,
          templateName,
          diagnostics,
        ),
      );
    }
  }

  if (options.mode === "plan") {
    for (const failure of failures) {
      await options.onRepositoryApplied(failure);
    }
    for (const resource of prepared) {
      await options.onRepositoryApplied(
        reportPlannedRepository(
          resource.desired.template,
          resource.plan,
          resource.evaluations,
          resource.desired.templateName,
          resource.diagnostics,
        ),
      );
    }
    return;
  }

  if (failures.length > 0) {
    for (const failure of failures) {
      await options.onRepositoryApplied(failure);
    }
    for (const resource of prepared) {
      await options.onRepositoryApplied(
        reportFailedRepository(
          resource.desired.repository,
          new Error(
            "Apply aborted before mutation because another resource failed during preparation",
          ),
          resource.desired.template,
          resource.desired.templateName,
          resource.diagnostics,
          resource.evaluations,
        ),
      );
    }
    return;
  }

  await executeExecutableResources(
    runtime,
    prepared,
    options.onRepositoryApplied,
    options.onPullRequest,
    {
      planSource: "fresh",
      continueOnConflict: options.continueOnConflict,
    },
  );
}

function validateFileDeliveryPreconditions(
  resource: ExecutableResourcePlan,
  fileChanges:
    LoadedConfiguration["configuration"]["repositories"]["fileChanges"],
): void {
  const hasFileOperations = resource.plan.operations.some((operation) =>
    operation.type === "create-file" ||
    operation.type === "update-file" ||
    operation.type === "delete-file" ||
    operation.type === "cleanup-repository-bootstrap"
  );
  if (!hasFileOperations) {
    return;
  }

  const files = new Map(
    resource.current.files.map((file) => [file.path, file]),
  );
  for (const operation of resource.plan.operations) {
    if (operation.type === "create-file") {
      if (files.has(operation.file.path)) {
        throw new Error(
          "Managed file already exists before execution: " +
            operation.file.path,
        );
      }
    } else if (
      operation.type === "update-file" || operation.type === "delete-file"
    ) {
      const path = operation.type === "update-file"
        ? operation.file.path
        : operation.path;
      if (files.get(path)?.sha !== operation.sha) {
        throw new Error(
          "Managed file SHA does not match the reviewed operation: " + path,
        );
      }
    }
  }

  const effective = fileChanges ?? { mode: "pull_request" as const };
  const effectiveDefaultBranch = fileExecutionBranch(
    resource.current.settings.defaultBranch,
    resource.plan.operations,
  );
  if (
    effectiveDefaultBranch !==
      (resource.current.filesBranch ?? resource.current.settings.defaultBranch)
  ) {
    throw new Error(
      "Managed file snapshot does not match the execution branch",
    );
  }
  if (effective.mode !== "pull_request") {
    return;
  }

  const branch = (effective.pullRequest?.branchPrefix ?? "octosmith/") +
    "reconcile";
  if (branch === effectiveDefaultBranch) {
    throw new Error(
      "Managed file pull-request branch must not match default branch: " +
        branch,
    );
  }
}

/** Resolve runtime values consistently for CLI plan, apply and creation. */
export function environmentValue(name: string): string {
  const value = Deno.env.get(name);

  if (value === undefined) {
    throw new MissingRuntimeValueError(name);
  }

  return value;
}
