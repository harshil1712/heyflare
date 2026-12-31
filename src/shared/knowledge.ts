/**
 * Extensions AI Search can index
 * (https://developers.cloudflare.com/ai-search/configuration/data-source/ — plain text and
 * markdown-converted formats). Checked on upload and used for the file input's `accept`.
 */
export const KNOWLEDGE_EXTENSIONS = [
  "txt", "md", "markdown", "html", "htm", "pdf",
  "docx", "odt", "csv", "xlsx", "xls", "ods", "json", "yaml", "yml", "xml",
] as const;

export const KNOWLEDGE_ACCEPT = KNOWLEDGE_EXTENSIONS.map((e) => `.${e}`).join(",");

export function knowledgeFileOk(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return (KNOWLEDGE_EXTENSIONS as readonly string[]).includes(ext);
}
