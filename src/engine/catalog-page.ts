// A successful empty page means “no rows”; an interrupted request, a
// non-2xx response, or an invalid response body must never mean that.
export interface CatalogPage {
  results: any[];
  total_pages: number;
}

export async function fetchCatalogPage(url: string): Promise<CatalogPage | null> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    if (!Array.isArray(data?.results)) return null;
    const pages = Number(data.total_pages);
    return { results: data.results, total_pages: Number.isSafeInteger(pages) && pages >= 0 ? pages : 0 };
  } catch {
    return null;
  }
}
