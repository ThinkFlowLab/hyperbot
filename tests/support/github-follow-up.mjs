import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { toolServices } from "../../packages/core/dist/index.js";

export const checkNames = [
  "Headless base", "Python sandbox system tests", "Hyperbot required checks",
  "reference-chat / Reference application browser flows", "desktops / Isolation, persistence and group delivery",
];
const repo = "ThinkFlowLab/hyperbot";
const head = "2e3ba74f12a07c56fa04e69843ebdd31c04791bd";

export function verified(pr, checks) {
  const linked = pr.closingIssuesReferences.nodes.some(issue =>
    issue.number === 255 && issue.state === "CLOSED" && issue.repository.nameWithOwner === repo);
  return linked && pr.number === 256 && pr.headRefOid === head && pr.baseRefName === "main"
    && checks.total_count === checkNames.length && checks.check_runs.length === checkNames.length
    && checkNames.every(name => checks.check_runs.some(check => check.name === name && check.app.id === 15368
      && check.head_sha === head && check.conclusion === "success" && Date.parse(check.completed_at) <= Date.parse(pr.mergedAt)));
}

const query = `query { repository(owner:"ThinkFlowLab", name:"hyperbot") {
  pullRequest(number:256) { number headRefOid baseRefName mergedAt
    closingIssuesReferences(first:10) { nodes { number state repository { nameWithOwner } } }
  }
} }`;
export const lookup = "read_hyperbot_delivery";
export default {
  apiVersion: 1, id: "github-follow-up", version: "1",
  plugins: [{
    id: "github-delivery", version: "1", contributes: [toolServices.registered],
    activate(host) {
      host.contribute(toolServices.registered, {
        definitions: () => [{
          name: lookup, version: "1", effect: "read",
          description: "Read the GitHub delivery and CI evidence for Hyperbot issue 255.",
          parameters: { type: "object", properties: {}, additionalProperties: false },
        }],
        async execute(_name, _args, { signal }) {
          async function api(...args) {
            const { stdout } = await promisify(execFile)("gh", ["api", "--hostname", "github.com", ...args],
              { signal, timeout: 10_000 });
            return JSON.parse(stdout);
          }
          try {
            const pr = await api("graphql", "-f", "query=" + query);
            const checks = await api(`repos/${repo}/commits/${head}/check-runs?filter=latest`);
            if (verified(pr.data.repository.pullRequest, checks)) {
              return { content: `#255 closed by #256 with five passing checks on ${head} before merge.` };
            }
          } catch {
            signal.throwIfAborted();
          }
          return { content: "GitHub delivery could not be verified." };
        },
      });
    },
  }],
};
