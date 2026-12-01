import type { GitHubClient } from "./client.ts";

/** Page size requested from GitHub list endpoints; some endpoints cap it lower. */
export const PAGE_SIZE = 100;

/** Listings restarted after a concurrent change before giving up. */
const MAX_LISTING_ATTEMPTS = 3;

/**
 * Read every page of a wrapped, named collection.
 *
 * When GitHub reports `total_count`, every page must report the same count and
 * the listing must end with exactly that many distinct names. A changed count
 * means the collection was modified between pages, which shifts offsets and
 * can skip existing items, so the listing restarts, up to
 * {@link MAX_LISTING_ATTEMPTS} times. A premature empty page or a repeated page
 * under a stable count fails at once. Either way, no partial snapshot reaches
 * strict reconciliation. Responses without `total_count` keep the page-size
 * rule.
 */
export async function getAllWrappedPages<T extends { readonly name: string }>(
  client: GitHubClient,
  path: string,
  field: string,
): Promise<readonly T[]> {
  for (let attempt = 1;; attempt++) {
    const listing = await readWrappedListing<T>(client, path, field);

    // A changed listing never returns, even when the count disappeared on a
    // later page, so only an unchanged pass may use the page-size fallback.
    if (listing.changed) {
      if (attempt >= MAX_LISTING_ATTEMPTS) {
        throw new Error(
          "Incomplete listing of " + path + ": the collection changed while " +
            "it was read in each of " + MAX_LISTING_ATTEMPTS + " attempts. " +
            "Run again once it is stable.",
        );
      }
      continue;
    }

    if (listing.total === undefined) {
      return listing.items;
    }

    const distinct = [
      ...new Map(listing.items.map((item) => [item.name, item])).values(),
    ];
    if (distinct.length !== listing.total) {
      throw new Error(
        "Incomplete listing of " + path + ": GitHub reported " +
          listing.total + " items but returned " + distinct.length +
          " distinct items. Run again to plan against a consistent snapshot.",
      );
    }
    return distinct;
  }
}

/** Read one pass over a wrapped listing, stopping early if its count changes. */
async function readWrappedListing<T>(
  client: GitHubClient,
  path: string,
  field: string,
): Promise<{
  readonly items: readonly T[];
  readonly total: number | undefined;
  readonly changed: boolean;
}> {
  const items: T[] = [];
  let firstTotal: number | undefined;

  for (let page = 1;; page++) {
    const response = await client.get<Record<string, unknown>>(path, {
      per_page: PAGE_SIZE,
      page,
    });
    const pageItems = Reflect.get(response, field) as readonly T[];
    const reported = Reflect.get(response, "total_count");
    const total = typeof reported === "number" ? reported : undefined;
    items.push(...pageItems);

    if (page === 1) {
      firstTotal = total;
    } else if (total !== firstTotal) {
      return { items, total, changed: true };
    }

    // Some endpoints cap per_page below PAGE_SIZE (variables allow 30), so a
    // short page only ends the listing when no total says otherwise. Each
    // non-empty page adds items, so this ends after at most `total` pages.
    if (
      pageItems.length === 0 ||
      (total !== undefined
        ? items.length >= total
        : pageItems.length < PAGE_SIZE)
    ) {
      return { items, total, changed: false };
    }
  }
}
