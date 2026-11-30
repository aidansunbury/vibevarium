/**
 * Protocol-level `read-only` enforcement for the credential-holding proxy.
 *
 * Instead of guessing provider-specific endpoint-to-scope matrices, `read-only`
 * enforces only what is mechanically provable at the HTTP / GraphQL layer:
 * - REST: allow `GET`, `HEAD`, and `QUERY` only.
 * - GraphQL (`POST` to `graphql` / `.../graphql`): allow documents whose
 *   top-level definitions are strictly `query` (explicit or shorthand `{ ... }`)
 *   and `fragment`. Reject `mutation`, `subscription`, or unparseable bodies.
 */

const isGraphqlPath = (path: string): boolean => {
  const normalized = path.replace(/^\/+|\/+$/g, "").toLowerCase();
  return normalized === "graphql" || normalized.endsWith("/graphql");
};

/**
 * Strip GraphQL comments (`#...`), block strings (`"""..."""`), and string
 * literals (`"..."`) while preserving whitespace so identifiers never merge.
 */
const stripGraphqlStringsAndComments = (source: string): string => {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    if (ch === "#") {
      while (i < len && source[i] !== "\n" && source[i] !== "\r") i++;
      out += " ";
      continue;
    }
    if (ch === '"') {
      if (source.startsWith('"""', i)) {
        i += 3;
        while (i < len) {
          if (source.startsWith('\\"""', i)) {
            i += 4;
          } else if (source.startsWith('"""', i)) {
            i += 3;
            break;
          } else {
            i++;
          }
        }
        out += " ";
        continue;
      }
      i++;
      while (i < len) {
        if (source[i] === "\\") {
          i += 2;
        } else if (source[i] === '"') {
          i++;
          break;
        } else {
          i++;
        }
      }
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
};

/**
 * Verify that a GraphQL document contains only `query` and `fragment`
 * definitions at top level (no `mutation` or `subscription`).
 */
export const isReadOnlyGraphqlDocument = (source: string): boolean => {
  const cleaned = stripGraphqlStringsAndComments(source);
  let i = 0;
  const len = cleaned.length;
  let depth = 0;
  let parenDepth = 0;
  let expectingDefinition = true;
  let sawQuery = false;

  const isWsOrComma = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "," || c === "\ufeff";
  const isIdentStart = (c: string) => (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || c === "_";
  const isIdentChar = (c: string) => isIdentStart(c) || (c >= "0" && c <= "9");

  while (i < len) {
    const ch = cleaned[i]!;
    if (isWsOrComma(ch)) {
      i++;
      continue;
    }
    if (depth === 0 && parenDepth === 0 && expectingDefinition) {
      if (ch === "{") {
        // Shorthand anonymous query `{ viewer { id } }`
        sawQuery = true;
        depth = 1;
        expectingDefinition = false;
        i++;
        continue;
      }
      if (!isIdentStart(ch)) return false;
      const start = i;
      while (i < len && isIdentChar(cleaned[i]!)) i++;
      const keyword = cleaned.slice(start, i);
      if (keyword === "query") {
        sawQuery = true;
        expectingDefinition = false;
        continue;
      }
      if (keyword === "fragment") {
        expectingDefinition = false;
        continue;
      }
      // Reject `mutation`, `subscription`, or any other top-level definition.
      return false;
    }

    if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth < 0) return false;
      if (depth === 0 && parenDepth === 0) {
        expectingDefinition = true;
      }
    } else if (ch === "(") {
      parenDepth++;
    } else if (ch === ")") {
      parenDepth--;
      if (parenDepth < 0) return false;
    }
    i++;
  }

  return sawQuery && depth === 0 && parenDepth === 0 && expectingDefinition;
};

export interface ReadOnlyCheckResult {
  readonly allowed: boolean;
  readonly reason?: string;
}

export const checkReadOnlyProxyRequest = (
  method: string,
  path: string,
  body: Uint8Array,
): ReadOnlyCheckResult => {
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "HEAD" || upper === "QUERY") {
    return { allowed: true };
  }
  if (upper === "POST" && isGraphqlPath(path)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return { allowed: false, reason: "Read-only GraphQL requests must send a valid JSON body with a query" };
    }
    if (typeof parsed !== "object" || parsed === null || typeof (parsed as Record<string, unknown>).query !== "string") {
      return { allowed: false, reason: "Read-only GraphQL requests require a string query field" };
    }
    const query = (parsed as { query: string }).query;
    if (!isReadOnlyGraphqlDocument(query)) {
      return { allowed: false, reason: "Grant only allows read-only GraphQL queries (mutations and subscriptions are blocked)" };
    }
    return { allowed: true };
  }
  return {
    allowed: false,
    reason: `Grant only allows read-only access (${upper} is not permitted)`,
  };
};
