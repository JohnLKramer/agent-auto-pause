// Adapted from handoff-now's redaction list (Apache-2.0, see NOTICE) plus common provider prefixes.
export const SECRETS: RegExp[] = [
  /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/, // through the body, so redaction takes it all
  /sk-ant-[A-Za-z0-9_-]{20,}/,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{35}\b/,
  /authorization\s*[:=]\s*(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/i,
  /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/]+:[^\s@/]+@/i, // any scheme://user:pass@
  // NAME=value, NAME: value, "NAME": "value", env["NAME"] = value anywhere on a line (env, YAML, .mcp.json, code).
  // The keyword (or SECRET_KEY, TOKEN_VALUE, PASSWORD_HASH) must end the name, so TOKEN_PATH=... passes. A `:` value must be quoted or hold a digit, so prose like
  // "GITHUB_TOKEN: expired" passes. The name is read once and the lookahead checks it, which keeps it linear. `_PASS` does not match BYPASS.
  /(?<![\w$])(?=[A-Z0-9_]*?(?:TOKEN|SECRET|PASSWORD|PASSWD|_PASS|API_KEY|PRIVATE_KEY)(?:_KEY|_VALUE|_HASH)?['"]?\]?[ \t]*[=:])[A-Z0-9_]+['"]?\]?[ \t]*(?:=[ \t]*['"]?(?!process\.env|os\.environ)(?![^\s'"]{0,200}\()|:[ \t]*['"]|:[ \t]*(?=[^\s'"]{0,200}\d)(?=[^\s'"]{0,200}[A-Za-z])(?![^\s'"]{0,200}\())[^\s'"$<{*]{8,}/,
  /glpat-[A-Za-z0-9_-]{20,}/,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/,
  /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/,
  /_authToken\s*=\s*[^\s'"]{8,}/,
  // Any case, name ending in the word: notion_token: "...", notionSecret = '...', "x-api-key": "...", ?api_key=...
  // A value must be quoted, or (when the name has more than the bare word, or follows ? or & in a URL) hold a letter and
  // a digit and no call, so prose like "token: expired" and code like `token = getToken2()` pass.
  /(?<![\w$-])(?:[\w-]+?(?:token|secret|password|passwd|_pass|api[_-]?key|secret_access_key|private_key)['"]?\]?[ \t]*[:=][ \t]*(?:['"](?![<${*])[^\s'"]{8,}|(?=[^\s'"]{0,200}\d)(?=[^\s'"]{0,200}[A-Za-z])(?![^\s'"]{0,200}\()(?!process\.env|os\.environ)[^\s'"$<{]{8,})|(?:token|secret|password|passwd|api[_-]?key|secret_access_key|private_key)['"]?\]?[ \t]*[:=][ \t]*['"](?![<${*])[^\s'"]{8,}|(?<=[?&])(?:token|secret|password|api[_-]?key)=(?=[^\s&'"]{0,200}\d)[^\s&'"$<{]{8,})/i,
]

export const redact = (s: string) => SECRETS.reduce((t, re) => t.replace(new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g'), '[redacted]'), s)
