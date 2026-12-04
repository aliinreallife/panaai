export const tariffProviders = ["cvc", "a6"] as const;
export type TariffProvider = typeof tariffProviders[number];
export type Selection = TariffProvider | "none";
export type Listing = { channel: string; currency: string; unit: string; input: number | null; output: number | null; request: number | null };
export type PriceRow = { id: string; input: number | null; output: number | null; units?: number | null; listings?: Listing[] };
export type PriceFeed = { models: PriceRow[] | null; checkedAt: string };
export type Comparison = {
  feeds: Record<TariffProvider, PriceFeed>;
  factors: Record<TariffProvider, number>;
  selections: Record<string, Selection>;
  ids: string[];
};

// A6 catalog selection can be saved before its inference integration is available.
export function canServeModel(selection: Selection | undefined) {
  return selection === undefined || selection === "cvc";
}

export function cvcPrice(id: string, units: number | null, unitsPerDollar: number): PriceRow {
  const price = units !== null && units >= 0 && unitsPerDollar > 0 ? units * 1_000_000 / unitsPerDollar : null;
  return { id, input: price, output: price, units };
}

export function marketplaceRows(body: unknown): PriceRow[] | null {
  if (!body || typeof body !== "object" || !("success" in body) || body.success !== true || !("data" in body)) return null;
  const data = body.data;
  if (!data || typeof data !== "object" || !("items" in data) || !Array.isArray(data.items) || !("total" in data) || data.total !== data.items.length) return null;
  const micros = (value: unknown) => {
    if (typeof value !== "number" && !(typeof value === "string" && /^\d+$/.test(value))) return null;
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 ? n / 1_000_000 : null;
  };
  const models = new Map<string, PriceRow>();
  for (const item of data.items) {
    if (!item || typeof item.model_name !== "string" || !item.model_name) return null;
    const id = item.model_name;
    const row: PriceRow = models.get(id) ?? { id, input: null, output: null, listings: [] };
    row.listings!.push({ channel: String(item.channel_name || item.channel_id || "—"), currency: String(item.pricing_currency || "؟").toUpperCase(),
      unit: String(item.pricing_unit || "؟"), input: micros(item.input_price_micros), output: micros(item.output_price_micros), request: micros(item.per_request_price_micros) });
    models.set(id, row);
  }
  return Array.from(models.values());
}
