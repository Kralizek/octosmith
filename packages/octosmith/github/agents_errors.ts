import { GitHubRequestError } from "./client.ts";

/** Identifies the Agents collection a request touches. */
export type AgentsCollection = "secrets" | "variables";

/**
 * Run a request against a repository's Agents secrets or variables, turning
 * GitHub's 403 and 404 answers into an error that names the setting, the
 * required permission and access level.
 *
 * Only the status and GitHub's own error message are included; request bodies,
 * which carry encrypted secret values, never are. Other failures, including
 * non-HTTP errors, are rethrown unchanged.
 */
export async function withAgentsDiagnostics<T>(
  repository: string,
  collection: AgentsCollection,
  action: string,
  request: () => Promise<T>,
): Promise<T> {
  try {
    return await request();
  } catch (error) {
    if (
      !(error instanceof GitHubRequestError) ||
      (error.status !== 403 && error.status !== 404)
    ) {
      throw error;
    }
    const permission = collection === "secrets"
      ? "Agent secrets"
      : "Agent variables";
    const access = action.startsWith("read ") ? "read" : "write";
    throw new Error(
      "Cannot " + action + " for repository " + repository +
        ": GitHub returned " + error.status +
        (error.details?.message ? " (" + error.details.message + ")" : "") +
        ". Agents settings may not be available to the repository's plan or " +
        "organization, or the token may lack " + access + " access to the " +
        permission + " repository permission." +
        (error.status === 404 && action.startsWith("remove ")
          ? " The item may also have been removed already."
          : ""),
      { cause: error },
    );
  }
}
