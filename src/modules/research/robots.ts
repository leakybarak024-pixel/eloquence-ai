import { DEFAULT_LIMITS, FetchBlocked, safeFetch } from "./ssrf";

/** The name site owners can use in robots.txt to address the research fetcher. */
export const ROBOTS_AGENT = "eloquenceresearchbot";

type Rule = { allow: boolean; pattern: string };

/** Returns the rules that apply to us: our own groups if the file has any, otherwise the "*" groups. */
export function parseRobots(text: string, agent = ROBOTS_AGENT): Rule[] {
  const own: Rule[] = [], any: Rule[] = [];
  let agents: string[] = [], inRules = false, named = false;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z-]+)\s*:\s*([^#]*)/.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase(), value = match[2]!.trim();
    if (key === "user-agent") {
      if (inRules) { agents = []; inRules = false; }
      agents.push(value.toLowerCase());
      if (value.toLowerCase() === agent) named = true;
    } else if (key === "allow" || key === "disallow") {
      inRules = true;
      if (!value) continue; // "Disallow:" with no value blocks nothing
      const rule = { allow: key === "allow", pattern: value };
      if (agents.includes(agent)) own.push(rule);
      if (agents.includes("*")) any.push(rule);
    }
  }
  return named ? own : any;
}

// "*" matches any run of characters and a trailing "$" anchors the end. Written without regular
// expressions so a hostile pattern cannot cause catastrophic backtracking.
function matches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split("*");
  if (!path.startsWith(parts[0]!)) return false;
  if (parts.length === 1) return !anchored || path === parts[0];
  let at = parts[0]!.length;
  const last = anchored ? parts.pop()! : "";
  for (const part of parts.slice(1)) {
    const found = path.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return !anchored || (path.length - last.length >= at && path.endsWith(last));
}

/** The longest matching rule wins; on a tie, "allow" wins. No matching rule means allowed. */
export function isAllowed(rules: Rule[], path: string): boolean {
  let best: Rule | undefined;
  for (const rule of rules) {
    if (!matches(rule.pattern, path)) continue;
    if (!best || rule.pattern.length > best.pattern.length || (rule.pattern.length === best.pattern.length && rule.allow)) best = rule;
  }
  return best?.allow ?? true;
}

type Load = (robotsUrl: string) => Promise<string>;
const load: Load = async (url) => (await safeFetch(url, { ...DEFAULT_LIMITS, maxBytes: 500_000, allowedTypes: /^text\/plain/i })).text;

/**
 * Creates a permission check that reads each site's robots.txt once. A missing file allows everything;
 * a server error or network failure disallows the site (RFC 9309).
 */
export function createRobotsCheck(fetchText: Load = load) {
  const cache = new Map<string, Promise<Rule[]>>();
  const blockAll: Rule[] = [{ allow: false, pattern: "/" }];
  return async (url: URL): Promise<boolean> => {
    let rules = cache.get(url.origin);
    if (!rules) {
      rules = fetchText(`${url.origin}/robots.txt`).then(
        (text) => parseRobots(text),
        (error: Error) => (error instanceof FetchBlocked && !/^HTTP 5/.test(error.message) ? [] : blockAll),
      );
      cache.set(url.origin, rules);
    }
    return isAllowed(await rules, url.pathname + url.search);
  };
}
