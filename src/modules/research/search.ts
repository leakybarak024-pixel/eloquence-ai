export type SearchHit = { url: string; title: string; snippet: string; providerRef: string };
export type SearchProvider = { name: string; search(query: string, count: number, signal?: AbortSignal): Promise<SearchHit[]> };

export function createBrave(apiKey: string): SearchProvider {
  return {
    name: "brave",
    async search(query, count, signal) {
      const url = new URL("https://api.search.brave.com/res/v1/web/search");
      url.searchParams.set("q", query);
      url.searchParams.set("count", String(Math.min(count, 20)));
      const response = await fetch(url, { headers: { accept: "application/json", "x-subscription-token": apiKey }, signal: signal ?? AbortSignal.timeout(15_000) });
      if (!response.ok) throw new Error(`search provider returned ${response.status}`);
      const json: any = await response.json();
      return (json.web?.results ?? []).map((r: any, i: number) => ({ url: String(r.url), title: String(r.title ?? ""), snippet: String(r.description ?? ""), providerRef: `${query}#${i}` }));
    },
  };
}
