import type { RuntimeReferenceDiagnostic } from "../configuration/runtime_references.ts";
import type { ApplyItemType, Operation } from "../plan/types.ts";
import type { ResourceInspectionResult } from "../inspection.ts";
import type { RepositoryErrorCode } from "./errors.ts";

/** Describes repository report status. */
export type RepositoryReportStatus =
  | "unchanged"
  | "planned"
  | "applied"
  | "partially-applied"
  | "failed";

/** Describes apply item report status. */
export type ApplyItemReportStatus =
  | "unchanged"
  | "planned"
  | "applied"
  | "failed"
  | "skipped";

/** Describes report. */
export interface Report {
  readonly organization: string;
  readonly ownerType?: "organization" | "user";
  readonly startedAt: Date;
  readonly completedAt: Date;
  readonly repositories: readonly RepositoryReport[];
  readonly inspection?: ResourceInspectionResult;
  readonly mode?: "plan" | "apply";
  readonly unmatchedPolicy?: "error" | "ignore" | "fallback";
  readonly pullRequests?: readonly PullRequestResult[];
}

/** Successful apply-time lifecycle outcome for a managed-file pull request. */
export type PullRequestResult =
  & {
    readonly repository: string;
    readonly number: number;
    readonly url: string;
  }
  & (
    | { readonly action: "opened" | "updated" }
    | { readonly action: "closed"; readonly reason: "no_differences" }
  );

/** Describes repository report. */
export interface RepositoryReport {
  readonly repository: string;
  readonly template?: string;
  readonly templateName?: string;
  readonly status: RepositoryReportStatus;
  readonly items: readonly ApplyItemReport[];
  readonly error?: string;
  /** Stable machine-readable code for `error`, when one is defined. */
  readonly errorCode?: RepositoryErrorCode;
  /** `true` when the failure happened before mutation and apply may be retried. */
  readonly retryable?: boolean;
  /**
   * Owned-state paths that changed between preparation and the recheck, for
   * `state_changed`. Paths name keys and collection members, never values.
   */
  readonly changed?: readonly string[];
  /**
   * Apply attempts made for this repository when it was retried after a
   * retryable conflict; absent when it was attempted once.
   */
  readonly attempts?: number;
  readonly diagnostics?: readonly RuntimeReferenceDiagnostic[];
  readonly pullRequests?: readonly PullRequestResult[];
}

/** Describes apply item report. */
export interface ApplyItemReport {
  readonly type: ApplyItemType;
  readonly status: ApplyItemReportStatus;
  readonly details: Readonly<Record<string, unknown>>;
  readonly error?: string;
}

/** Describes applied operation result. */
export interface AppliedOperationLike {
  readonly operation: Operation;
  readonly status: "applied" | "failed" | "skipped";
  readonly error?: string;
}
