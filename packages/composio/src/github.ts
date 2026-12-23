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

// Keep the common reads available without fetching the entire remote tool catalog.
export const githubLookups = [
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
