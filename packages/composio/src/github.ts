import type { ToolDefinition } from "@hyperbot/contracts";

const text = { type: "string", minLength: 1 };
const number = { type: "integer", minimum: 1 };
const pages = { page: number, per_page: { ...number, maximum: 100 } };
const list = { ...pages, state: { type: "string", enum: ["open", "closed", "all"] } };

function read(name: string, description: string, properties = {}, required: string[] = []): ToolDefinition {
  return { name, description, version: "1", effect: "read",
    parameters: { type: "object", properties: { owner: text, repo: text, ...properties },
      required: ["owner", "repo", ...required], additionalProperties: false } };
}

export const listRepositories = "GITHUB_LIST_REPOSITORIES_FOR_THE_AUTHENTICATED_USER";
const repositoryList: ToolDefinition = {
  name: listRepositories, version: "1", effect: "read",
  description: "List my GitHub repositories accessible to the connected account. Start with {}. No username, owner or repo is needed. Use type=owner for owned repositories only. Follow nextPage with the same filters and page size until an empty or short page.",
  parameters: { type: "object", properties: {
    ...pages,
    type: { type: "string", enum: ["all", "owner", "public", "private", "member"] },
    sort: { type: "string", enum: ["created", "updated", "pushed", "full_name"] },
    direction: { type: "string", enum: ["asc", "desc"] },
  }, required: [], additionalProperties: false },
};

// A single raw GitHub repository can exhaust the connector's 8k result limit.
// Keep identities for the whole page. Leave unfamiliar provider responses alone.
export function repositoryPage(data: unknown, input: Record<string, unknown>) {
  let rows = data;
  for (let depth = 0; depth < 4 && !Array.isArray(rows); depth++) {
    if (typeof rows === "string") {
      try { rows = JSON.parse(rows); } catch { return data; }
    } else if (rows && typeof rows === "object") {
      const result = rows as Record<string, unknown>;
      if (result.error || result.successful === false) return data;
      rows = result.repositories ?? result.items ?? result.data ?? result.details;
    } else return data;
  }
  if (!Array.isArray(rows) || !rows.every(row => typeof row?.full_name === "string")) return data;
  const repositories = rows.map(row => ({ full_name: row.full_name,
    ...(typeof row.private === "boolean" && { private: row.private }) }));
  const page = Number(input.page ?? 1);
  const perPage = Number(input.per_page ?? 30);
  const result = { repositories, page, ...(rows.length >= perPage && { nextPage: page + 1 }) };
  if (JSON.stringify(result).length > 8000) return { error: "Restart at page 1 with a smaller per_page." };
  return result;
}

// Keep the common reads available without fetching the entire remote tool catalog.
export const githubLookups = [
  repositoryList,
  read("GITHUB_GET_A_REPOSITORY", "Get a connected GitHub repository by owner and repo name."),
  read("GITHUB_GET_AN_ISSUE", "Get a GitHub issue by number.", { issue_number: number }, ["issue_number"]),
  read("GITHUB_LIST_ISSUE_COMMENTS", "List comments on a GitHub issue or pull request by issue number.",
    { ...pages, issue_number: number }, ["issue_number"]),
  read("GITHUB_LIST_REPOSITORY_ISSUES", "List GitHub issues and pull requests in a repository.", list),
  read("GITHUB_GET_A_PULL_REQUEST", "Get a GitHub pull request by number.", { pull_number: number }, ["pull_number"]),
  read("GITHUB_LIST_PULL_REQUESTS", "List GitHub pull requests in a repository.", { ...list, base: text, head: text }),
  read("GITHUB_LIST_PULL_REQUESTS_FILES", "List files changed in a GitHub pull request.",
    { ...pages, pull_number: number }, ["pull_number"]),
];
