import {
  ApplyConflictError,
  type ApplyOperationResult,
  type ApplyPlanResult,
  assertPersistedOperationsExecutable,
  type ExecutableResourcePlan,
  type PullRequestResult,
  reportAppliedRepository,
  reportFailedRepository,
  type RepositoryReport,
} from "@octosmith/octosmith";

/** Options for the pre-mutation recheck of one prepared resource. */
export interface RecheckOptions {
  /**
   * Where the executed plan came from.
   *
   * - `fresh`: planned from live state by this invocation. A pull-request
   *   target that advanced only through commits outside managed paths is
   *   accepted, and the prepared managed-file snapshot is rebased onto the
   *   verified target.
   * - `persisted` (default): replayed from a saved plan, which keeps its exact
   *   target snapshot.
   */
  readonly planSource?: "fresh" | "persisted";
}

/** Options for executing already-built resource plans. */
export interface ExecuteExecutableResourcesOptions extends RecheckOptions {
  /**
   * Report a repository that fails its pre-mutation recheck with an
   * {@link ApplyConflictError} and continue with the next repository, instead
   * of stopping the run. Nothing was written to that repository. Failures
   * during mutation always stop the run.
   */
  readonly continueOnConflict?: boolean;
}

/** Minimal runtime capability required to execute an already-built plan. */
export interface ExecutablePlanRuntime {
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

/** Execute already-built resource plans without rebuilding or reinterpreting them. */
export async function executeExecutableResources(
  runtime: ExecutablePlanRuntime,
  resources: readonly ExecutableResourcePlan[],
  onRepositoryApplied: (
    report: RepositoryReport,
  ) => void | Promise<void>,
  onPullRequest?: (result: PullRequestResult) => void | Promise<void>,
  options: ExecuteExecutableResourcesOptions = {},
): Promise<void> {
  for (const resource of resources) {
    assertPersistedOperationsExecutable(resource.plan.operations);
    await runtime.prepare(resource);
  }

  for (const resource of resources) {
    try {
      await runtime.recheck(resource, { planSource: options.planSource });
    } catch (error) {
      await onRepositoryApplied(failedReport(resource, error));
      // The recheck runs before any mutation of this repository, so a
      // conflict leaves it untouched and later repositories remain safe.
      if (options.continueOnConflict && error instanceof ApplyConflictError) {
        continue;
      }
      break;
    }

    try {
      const applied = await runtime.apply(resource, onPullRequest);
      await onRepositoryApplied(
        reportAppliedRepository(
          resource.desired.template,
          resource.desired.repository,
          resource.evaluations,
          applied.operations,
          resource.desired.templateName,
          resource.diagnostics,
          applied.pullRequests,
          applied.error,
        ),
      );

      if (applied.error !== undefined || containsFailure(applied.operations)) {
        break;
      }
    } catch (error) {
      // Anything thrown once mutation has started may follow partial writes,
      // so it is never reported as retryable, even if it is a typed conflict.
      const report = failedReport(resource, error);
      await onRepositoryApplied(
        report.retryable === true ? { ...report, retryable: false } : report,
      );
      break;
    }
  }
}

function failedReport(
  resource: ExecutableResourcePlan,
  error: unknown,
): RepositoryReport {
  return reportFailedRepository(
    resource.desired.repository,
    error,
    resource.desired.template,
    resource.desired.templateName,
    resource.diagnostics,
    resource.evaluations,
  );
}

function containsFailure(
  operations: readonly ApplyOperationResult[],
): boolean {
  return operations.some((operation) => operation.status === "failed");
}
