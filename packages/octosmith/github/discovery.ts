import type {
  LoadedConfiguration,
  PropertyValue,
  RepositoryMetadata,
  RepositorySelector,
  RepositoryVisibility,
} from "../mod.ts";
import { matchesScope, validateOwnerCapabilities } from "../mod.ts";
import {
  type GitHubClient,
  type GitHubQueryValue,
  GitHubRequestError,
} from "./client.ts";

interface RepositoryResponse {
  readonly name: string;
  readonly visibility: RepositoryVisibility;
  readonly owner?: { readonly login?: string };
}

interface RepositoryPropertiesResponse {
  readonly repository_name: string;
  readonly properties: readonly {
    readonly property_name: string;
    readonly value: PropertyValue;
  }[];
}

/**
 * A targeted repository exists but falls outside the configured repository
 * scope. Unlike transport, authentication or permission errors, this is a
 * definite selection result.
 */
export class RepositoryOutOfScopeError extends Error {
  /** Create the error for a repository and its observed metadata. */
  constructor(
    repository: string,
    name: string,
    visibility: string | undefined,
  ) {
    super(
      "Repository " + repository +
        " is outside the configured scope (actual name: " +
        JSON.stringify(name) + ", visibility: " + JSON.stringify(visibility) +
        ")",
    );
    this.name = "RepositoryOutOfScopeError";
  }
}

/** Describes repository discovery failure. */
export interface RepositoryDiscoveryFailure {
  readonly repository: string;
  readonly error: unknown;
  /**
   * Set only when the failure is a definite selection result for a targeted
   * repository: `not_found` when the repository lookup itself returned 404,
   * `out_of_scope` when it exists outside the configured scope. Absent for
   * transport, authentication, permission and selector-metadata errors.
   */
  readonly reason?: "not_found" | "out_of_scope";
}

/** Describes repository discovery result. */
export interface RepositoryDiscoveryResult {
  readonly repositories: readonly RepositoryMetadata[];
  readonly failures: readonly RepositoryDiscoveryFailure[];
}

interface CandidateDiscoveryResult {
  readonly repositories: readonly RepositoryResponse[];
  readonly failures: readonly RepositoryDiscoveryFailure[];
}

const PAGE_SIZE = 100;

/** Discover repositories in configured scope, optionally targeting one repository. */
export async function discoverRepositories(
  client: GitHubClient,
  loaded: LoadedConfiguration,
  repository?: string,
): Promise<RepositoryDiscoveryResult> {
  validateOwnerCapabilities(loaded);
  if (repository !== undefined && repository.length === 0) {
    throw new Error("Repository target must not be empty");
  }

  const organization = loaded.configuration.organization;
  const personalOwner = loaded.configuration.owner !== undefined;
  const targetRepository = repository === undefined
    ? undefined
    : normalizeRepositoryTarget(
      repository,
      organization,
      personalOwner ? "owner" : "organization",
    );
  const scopes = [
    loaded.configuration.repositories.scope,
    ...Object.values(loaded.templates).flatMap((template) =>
      template.match === undefined ? [] : [template.match]
    ),
  ];
  const selectors = scopes.flatMap((scope) => [
    ...(scope.include === "all" ? [] : [scope.include]),
    ...(scope.exclude === undefined ? [] : [scope.exclude]),
  ]);
  const referencedTeams = collectReferencedTeams(selectors);
  const referencedProperties = collectReferencedProperties(selectors);
  const teamRepositories = new Map<string, ReadonlySet<string>>();

  if (targetRepository) {
    return await discoverTargetRepository(
      client,
      loaded,
      targetRepository,
      referencedTeams,
      referencedProperties,
    );
  }

  const discovery = await discoverCandidates(
    client,
    organization,
    personalOwner,
    loaded.configuration.repositories.scope.include === "all"
      ? {}
      : loaded.configuration.repositories.scope.include,
    teamRepositories,
  );

  for (const team of referencedTeams) {
    if (!teamRepositories.has(team)) {
      teamRepositories.set(
        team,
        new Set(
          (await listTeamRepositories(client, organization, team))
            .map((repository) => repository.name),
        ),
      );
    }
  }

  const properties = referencedProperties.size > 0
    ? await loadRepositoryProperties(client, organization, referencedProperties)
    : new Map<string, Readonly<Record<string, PropertyValue>>>();

  const repositories = discovery.repositories.map((
    repository,
  ): RepositoryMetadata => ({
    name: repository.name,
    visibility: repository.visibility,
    teams: [...referencedTeams].filter((team) =>
      teamRepositories.get(team)?.has(repository.name)
    ),
    properties: properties.get(repository.name) ?? {},
  }));

  return {
    repositories: repositories
      .filter((repository) =>
        matchesScope(loaded.configuration.repositories.scope, repository)
      )
      .sort((left, right) => left.name.localeCompare(right.name)),
    failures: discovery.failures,
  };
}

async function discoverTargetRepository(
  client: GitHubClient,
  loaded: LoadedConfiguration,
  repository: string,
  referencedTeams: ReadonlySet<string>,
  referencedProperties: ReadonlySet<string>,
): Promise<RepositoryDiscoveryResult> {
  const organization = loaded.configuration.organization;
  const personalOwner = loaded.configuration.owner !== undefined;
  const path = "/repos/" + encodeURIComponent(organization) + "/" +
    encodeURIComponent(repository);

  try {
    let response: RepositoryResponse;
    try {
      response = await client.get<RepositoryResponse>(path);
    } catch (error) {
      // Only a 404 from the repository lookup itself means it is gone; 404s
      // from later selector-metadata reads fall through as plain failures.
      if (error instanceof GitHubRequestError && error.status === 404) {
        return {
          repositories: [],
          failures: [{ repository, error, reason: "not_found" }],
        };
      }
      throw error;
    }
    if (
      personalOwner &&
      response.owner?.login?.toLowerCase() !== organization.toLowerCase()
    ) {
      throw new Error(
        `Repository "${repository}" is not owned by configured personal account "${organization}"; no changes were applied.`,
      );
    }
    const teams = referencedTeams.size > 0
      ? await getAllPages<{ readonly slug: string }>(client, path + "/teams")
      : [];
    // GitHub returns all repository property values in one unpaginated response.
    const propertyValues = referencedProperties.size > 0
      ? await client.get<
        readonly {
          readonly property_name: string;
          readonly value: PropertyValue;
        }[]
      >(path + "/properties/values")
      : [];

    const metadata: RepositoryMetadata = {
      name: response.name,
      visibility: response.visibility,
      teams: teams
        .map((team) => team.slug)
        .filter((team) => referencedTeams.has(team)),
      properties: Object.fromEntries(
        propertyValues
          .filter((property) =>
            referencedProperties.has(property.property_name)
          )
          .map((property) => [property.property_name, property.value]),
      ),
    };

    if (!matchesScope(loaded.configuration.repositories.scope, metadata)) {
      return {
        repositories: [],
        failures: [{
          repository,
          error: new RepositoryOutOfScopeError(
            repository,
            metadata.name,
            metadata.visibility,
          ),
          reason: "out_of_scope",
        }],
      };
    }

    return { repositories: [metadata], failures: [] };
  } catch (error) {
    return {
      repositories: [],
      failures: [{ repository, error }],
    };
  }
}

async function discoverCandidates(
  client: GitHubClient,
  organization: string,
  personalOwner: boolean,
  scope: RepositorySelector,
  teamRepositories: Map<string, ReadonlySet<string>>,
): Promise<CandidateDiscoveryResult> {
  if (scope.names?.length && scope.names.every(isExactRepositoryName)) {
    const results: readonly (
      | { readonly repository: RepositoryResponse }
      | { readonly name: string; readonly error: unknown }
    )[] = await Promise.all(
      [...new Set(scope.names)].map(async (name) => {
        try {
          return {
            repository: await client.get<RepositoryResponse>(
              "/repos/" + encodeURIComponent(organization) + "/" +
                encodeURIComponent(name),
            ),
          };
        } catch (error) {
          return { name, error };
        }
      }),
    );

    return {
      repositories: results.flatMap((result) =>
        "repository" in result &&
          (!personalOwner ||
            result.repository.owner?.login?.toLowerCase() ===
              organization.toLowerCase())
          ? [result.repository]
          : []
      ),
      failures: results.flatMap((result) =>
        "error" in result
          ? [{ repository: result.name, error: result.error }]
          : []
      ),
    };
  }

  if (scope.teams?.length) {
    const team = scope.teams[0];
    const repositories = await listTeamRepositories(
      client,
      organization,
      team,
    );
    teamRepositories.set(
      team,
      new Set(repositories.map((repository) => repository.name)),
    );
    return { repositories, failures: [] };
  }

  const visibility = singleVisibility(scope.visibility);

  return {
    repositories: await getAllPages<RepositoryResponse>(
      client,
      personalOwner
        ? "/user/repos"
        : "/orgs/" + encodeURIComponent(organization) + "/repos",
      {
        ...(personalOwner && { affiliation: "owner" }),
        ...(visibility && personalOwner && { visibility }),
        ...(visibility && !personalOwner && { type: visibility }),
      },
    ).then((repositories) =>
      personalOwner
        ? repositories.filter((repository) =>
          repository.owner?.login?.toLowerCase() ===
            organization.toLowerCase()
        )
        : repositories
    ),
    failures: [],
  };
}

async function listTeamRepositories(
  client: GitHubClient,
  organization: string,
  team: string,
): Promise<readonly RepositoryResponse[]> {
  return await getAllPages<RepositoryResponse>(
    client,
    "/orgs/" + encodeURIComponent(organization) + "/teams/" +
      encodeURIComponent(team) + "/repos",
  );
}

async function loadRepositoryProperties(
  client: GitHubClient,
  organization: string,
  referenced: ReadonlySet<string>,
): Promise<Map<string, Readonly<Record<string, PropertyValue>>>> {
  const responses = await getAllPages<RepositoryPropertiesResponse>(
    client,
    "/orgs/" + encodeURIComponent(organization) + "/properties/values",
  );
  const result = new Map<string, Readonly<Record<string, PropertyValue>>>();

  for (const repository of responses) {
    const properties = Object.fromEntries(
      repository.properties
        .filter((property) => referenced.has(property.property_name))
        .map((property) => [property.property_name, property.value]),
    ) as Readonly<Record<string, PropertyValue>>;

    result.set(repository.repository_name, properties);
  }

  return result;
}

async function getAllPages<T>(
  client: GitHubClient,
  path: string,
  query: Readonly<Record<string, GitHubQueryValue>> = {},
): Promise<readonly T[]> {
  const result: T[] = [];

  for (let page = 1;; page++) {
    const items = await client.get<readonly T[]>(path, {
      ...query,
      per_page: PAGE_SIZE,
      page,
    });
    result.push(...items);

    if (items.length < PAGE_SIZE) {
      return result;
    }
  }
}

function collectReferencedTeams(
  selectors: readonly RepositorySelector[],
): ReadonlySet<string> {
  return new Set(selectors.flatMap((selector) => selector.teams ?? []));
}

function collectReferencedProperties(
  selectors: readonly RepositorySelector[],
): ReadonlySet<string> {
  return new Set(
    selectors.flatMap((selector) => Object.keys(selector.properties ?? {})),
  );
}

function singleVisibility(
  visibility: RepositorySelector["visibility"],
): "public" | "private" | undefined {
  if (!visibility) {
    return undefined;
  }

  const value = Array.isArray(visibility)
    ? visibility.length === 1 ? visibility[0] : undefined
    : visibility;

  return value === "public" || value === "private" ? value : undefined;
}

function normalizeRepositoryTarget(
  target: string,
  configuredOwner: string,
  ownerLabel: "owner" | "organization",
): string {
  const parts = target.split("/");

  if (parts.length === 1) {
    return target;
  }

  if (parts.length !== 2 || parts.some((part) => part.length === 0)) {
    throw new Error(
      `Repository target must be a repository name or "${ownerLabel}/repository"`,
    );
  }

  const [targetOwner, repository] = parts;
  if (targetOwner.toLowerCase() !== configuredOwner.toLowerCase()) {
    throw new Error(
      `Repository target ${ownerLabel} "${targetOwner}" does not match configured ${ownerLabel} "${configuredOwner}"`,
    );
  }

  return repository;
}

function isExactRepositoryName(pattern: string): boolean {
  return !pattern.includes("*") && !pattern.includes("?");
}
