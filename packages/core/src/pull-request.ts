/// Recovering pull-request URLs from what an agent actually did.
///
/// `gh pr create` prints the new pull request's URL, and that output lands in
/// evidence and in the run summary. Reading the URL back out of persisted
/// evidence keeps the usual rule intact: a fact about the world comes from
/// recorded evidence, never from model prose claiming a pull request exists.

/// Matches a pull/merge request URL on the common forges. Deliberately anchored
/// on the numeric id so a link to a *branch* or a diff is not mistaken for one.
const pullRequestUrlPattern =
  /https?:\/\/(?:[\w.-]+\.)?(?:github\.com|gitlab\.com|[\w.-]*git(?:hub|lab)[\w.-]*)\/[\w.\-~]+\/[\w.\-~]+\/(?:pull|pull-requests|merge_requests|-\/merge_requests)\/(\d+)\b/gi;

/// Every distinct pull-request URL mentioned in `text`, in first-seen order.
export function extractPullRequestUrls(text: string): string[] {
  if (!text) return [];
  const found: string[] = [];
  for (const match of text.matchAll(pullRequestUrlPattern)) {
    // Trailing punctuation is common when a URL ends a sentence.
    const url = match[0].replace(/[).,;:'"\]]+$/, "");
    if (!found.includes(url)) found.push(url);
  }
  return found;
}

/// Pulls URLs out of arbitrary recorded values — evidence payloads hold tool
/// input and output as unknown JSON, so strings can be nested anywhere.
export function extractPullRequestUrlsDeep(value: unknown, depth = 0): string[] {
  if (depth > 6) return [];
  if (typeof value === "string") return extractPullRequestUrls(value);
  if (Array.isArray(value)) {
    return dedupe(value.flatMap((item) => extractPullRequestUrlsDeep(item, depth + 1)));
  }
  if (value !== null && typeof value === "object") {
    return dedupe(
      Object.values(value as Record<string, unknown>).flatMap((item) =>
        extractPullRequestUrlsDeep(item, depth + 1),
      ),
    );
  }
  return [];
}

function dedupe(urls: readonly string[]): string[] {
  return urls.filter((url, index) => urls.indexOf(url) === index);
}

/// The comment body that ties one pull request to the rest of its change.
export function crossReferenceComment(linkGroupId: string, siblingUrls: readonly string[]): string {
  const list = siblingUrls.map((url) => `- ${url}`).join("\n");
  return [
    `Part of coordinated change \`${linkGroupId}\`.`,
    "",
    "Related pull requests:",
    list,
  ].join("\n");
}
