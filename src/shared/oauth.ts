/** Scopes an MCP client can ask for, and the sentence the consent page and Settings show for each. */
export const OAUTH_SCOPES = {
  "mail:read": "Read and search your mail",
  "mail:write": "Write drafts, and move, label or mark conversations",
} as const;
export type MailScope = keyof typeof OAUTH_SCOPES;
