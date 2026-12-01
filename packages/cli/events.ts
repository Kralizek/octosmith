import type { EventDocument } from "@hooksmith/core";
import type {
  ApplyItemReport,
  PullRequestResult,
  RepositoryErrorCode,
  RepositoryReport,
} from "@octosmith/octosmith";
import type { ApplyMode } from "./apply.ts";

/** Describes repository event data. */
export interface RepositoryEventData {
  readonly items: readonly ApplyItemReport[];
  readonly error?: string;
  /** Stable machine-readable code for `error`, when one is defined. */
  readonly errorCode?: RepositoryErrorCode;
  /** `true` when the failure happened before mutation and apply may be retried. */
  readonly retryable?: boolean;
  /** Owned-state paths that changed, for `state_changed`; never values. */
  readonly changed?: readonly string[];
  /** Apply attempts made for a repository retried after conflicts. */
  readonly attempts?: number;
}

/** Convert a repository report into a resource event. */
export function toRepositoryEvent(
  organization: string,
  mode: ApplyMode,
  report: RepositoryReport,
  timestamp: Date = new Date(),
  ownerType: "organization" | "user" = "organization",
): EventDocument<RepositoryEventData> {
  return {
    type: mode === "plan" ? "resource.planned" : "resource.applied",
    timestamp: timestamp.toISOString(),
    source: {
      kind: ownerType === "user" ? "github.user" : "github.organization",
      id: organization,
    },
    subject: {
      kind: "github.repository",
      id: report.repository,
    },
    metadata: {
      producer: "octosmith",
      status: report.status,
      ...(report.template !== undefined && { template: report.template }),
    },
    data: {
      items: report.items,
      ...(report.error !== undefined && { error: report.error }),
      ...(report.errorCode !== undefined && { errorCode: report.errorCode }),
      ...(report.retryable !== undefined && { retryable: report.retryable }),
      ...(report.changed !== undefined && { changed: report.changed }),
      ...(report.attempts !== undefined && { attempts: report.attempts }),
    },
  };
}

/** Convert a successful apply-time PR outcome into a lifecycle event. */
export function toPullRequestEvent(
  organization: string,
  result: PullRequestResult,
  timestamp: Date = new Date(),
  ownerType: "organization" | "user" = "organization",
): EventDocument<PullRequestResult> {
  return {
    type: "pull_request." + result.action,
    timestamp: timestamp.toISOString(),
    source: {
      kind: ownerType === "user" ? "github.user" : "github.organization",
      id: organization,
    },
    subject: {
      kind: "github.pull_request",
      id: result.repository + "#" + result.number,
    },
    metadata: { producer: "octosmith" },
    data: result,
  };
}

/** Describes event output. */
export interface EventOutput {
  write(event: EventDocument): Promise<void>;
  close(): void;
}

/** Open a writable destination for NDJSON resource events. */
export async function openEventOutput(path: string): Promise<EventOutput> {
  const file = await Deno.open(path, {
    write: true,
    create: true,
    truncate: true,
  });
  const encoder = new TextEncoder();

  return {
    async write(event) {
      const bytes = encoder.encode(JSON.stringify(event) + "\n");
      let offset = 0;

      while (offset < bytes.length) {
        offset += await file.write(bytes.subarray(offset));
      }
    },

    close() {
      file.close();
    },
  };
}
