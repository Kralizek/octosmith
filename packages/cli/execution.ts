import {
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
   * Accept a pull-request target that advanced only through commits outside
   * managed paths, and rebase the prepared managed-file snapshot onto the
   * verified target. Fresh apply enables this; persisted plans keep their
   * exact target snapshot.
   */
  readonly rebaseManagedFiles?: boolean;
}

/** Options for executing already-built resource plans. */
export interface ExecuteExecutableResourcesOptions extends RecheckOptions {}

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
      await runtime.recheck(resource, {
        rebaseManagedFiles: options.rebaseManagedFiles,
      });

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
      await onRepositoryApplied(
        reportFailedRepository(
          resource.desired.repository,
          error,
          resource.desired.template,
          resource.desired.templateName,
          resource.diagnostics,
          resource.evaluations,
        ),
      );
      break;
    }
  }
}

function containsFailure(
  operations: readonly ApplyOperationResult[],
): boolean {
  return operations.some((operation) => operation.status === "failed");
}
