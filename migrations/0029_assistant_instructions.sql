-- What the owner tells a domain's assistant: product facts, tone, rules. Its files are in AI Search.
ALTER TABLE domains ADD COLUMN assistant_instructions TEXT NOT NULL DEFAULT '';
