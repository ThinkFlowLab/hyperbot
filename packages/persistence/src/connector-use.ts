import type { ConnectorUse } from "@hyperbot/contracts";

// Resolve the original binding, including disabled grants and disconnected
// accounts. Never attribute old calls to today's default for the same toolkit.
export const connectorJoins = `
  LEFT JOIN connector_grants g ON g.id = c.binding
  LEFT JOIN connector_accounts account ON account.id = COALESCE(g.connection_id,
    CASE WHEN c.binding GLOB 'connected:*' THEN substr(c.binding, 11) END)`;

const privateAccount = "r.group_id IS NULL AND r.owner_id = account.owner_id AND g.group_id IS NULL";
export const connectorFields = `
  c.connector_source AS source, account.toolkit AS toolkit,
  CASE WHEN ${privateAccount} THEN COALESCE(account.account_label, 'Account #' || substr(account.id, 1, 8)) END AS accountLabel,
  CASE WHEN ${privateAccount} THEN account.status = 'revoked' OR g.enabled = 0 END AS revoked`;

export type ConnectorRow = {
  source: ConnectorUse["source"] | null;
  toolkit: string | null;
  accountLabel: string | null;
  revoked: number | null;
};

export function connectorUse({ source, toolkit, accountLabel, revoked }: ConnectorRow): { connector?: ConnectorUse } {
  if (!source) return {};
  if (source === "hyperbot_mcp") return { connector: { source } };
  return { connector: { source, ...(toolkit && { toolkit }), ...(accountLabel && { accountLabel }), ...(revoked && { revoked: true }) } };
}
