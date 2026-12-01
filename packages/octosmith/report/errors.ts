/**
 * Stable machine-readable codes for apply-time conflicts detected before a
 * repository is mutated.
 *
 * - `selection_changed`: the repository left, or became ambiguous in, the
 *   configured scope.
 * - `template_changed`: the repository now classifies to another template, or
 *   to none.
 * - `state_changed`: state Octosmith owns changed after the plan was prepared.
 */
export type ApplyConflictCode =
  | "selection_changed"
  | "template_changed"
  | "state_changed";

/** Machine-readable repository error codes carried by reports and events. */
export type RepositoryErrorCode = ApplyConflictCode;

const conflictMessages: Readonly<Record<ApplyConflictCode, string>> = {
  selection_changed: "Resource selection changed after apply preparation",
  template_changed: "Resource template changed after apply preparation",
  state_changed: "Resource state changed after apply preparation",
};

/**
 * A pre-mutation apply conflict: the repository changed between preparation
 * and its own mutations, so nothing was written to it.
 *
 * The message text is fixed per code and kept stable for consumers that still
 * match on it.
 */
export class ApplyConflictError extends Error {
  /** Stable machine-readable conflict code. */
  readonly code: ApplyConflictCode;
  /**
   * Whether rerunning the same command can succeed. A fresh apply rebuilds its
   * plan from live state, so its conflicts are retryable; a persisted plan no
   * longer matches the changed state and must be recreated instead.
   */
  readonly retryable: boolean;
  /**
   * Owned-state paths that differed at the recheck, for `state_changed`.
   * Paths name keys and collection members, never values.
   */
  readonly changed?: readonly string[];

  /** Create a conflict error with the canonical message for its code. */
  constructor(
    code: ApplyConflictCode,
    options: {
      readonly retryable: boolean;
      readonly changed?: readonly string[];
    },
  ) {
    super(conflictMessages[code]);
    this.name = "ApplyConflictError";
    this.code = code;
    this.retryable = options.retryable;
    if (options.changed !== undefined && options.changed.length > 0) {
      this.changed = [...options.changed];
    }
  }
}
