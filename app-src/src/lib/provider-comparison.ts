import "server-only";
import { db } from "@/db";
import { platformState } from "@/db/schema";
import { like } from "drizzle-orm";
import { cvcConfig, fetchCvcModels } from "./cvc";
import { cvcPrice, marketplaceRows, type Comparison, type PriceFeed, type Selection } from "./model-tariff";
import { isDemo } from "./server";
import { systemSettings } from "./rules";

export const comparisonPrefix = (userId: string) => `comparison:${isDemo ? userId : "platform"}:`;
export async function modelChoices(userId: string) {
  const prefix = comparisonPrefix(userId) + "model:";
  const rows = await db.select().from(platformState).where(like(platformState.key, prefix + "%"));
  return Object.fromEntries(rows.map(row => [row.key.slice(prefix.length), row.value.selected as Selection]));
}

async function a6Feed(): Promise<PriceFeed> {
  const checkedAt = new Date().toISOString();
  const token = process.env.A6_ACCESS_TOKEN;
  const user = process.env.A6_USER_ID;
  if (!token || !user) return { checkedAt, models: null };
  try {
    const response = await fetch("https://api.a6api.vip/api/marketplace/channels/search?exclude_unavailable=true&sort=id", {
      headers: { Authorization: token, "New-Api-User": user },
      cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000)
    });
    return { checkedAt, models: response.ok ? marketplaceRows(await response.json()) : null };
  } catch { return { checkedAt, models: null }; }
}

export async function comparison(user: { id: string; settings: Record<string, unknown> }, catalogIds: string[]): Promise<Comparison> {
  const prefix = comparisonPrefix(user.id) + "factor:";
  const [upstream, a6, selections, rows] = await Promise.all([
    fetchCvcModels(cvcConfig()), a6Feed(), modelChoices(user.id),
    db.select().from(platformState).where(like(platformState.key, prefix + "%")),
  ]);
  const conversion = systemSettings(user.settings).upstreamTokensPerUsd;
  const cvc = {
    checkedAt: new Date().toISOString(),
    models: upstream.ok ? upstream.data.map(m => cvcPrice(m.id, m.multiplier ?? m.base_multiplier ?? null, conversion)) : null,
  };
  const factors = { cvc: 1, a6: 1 };
  for (const p of ["cvc", "a6"] as const) factors[p] = Number(rows.find(row => row.key === prefix + p)?.value.factor ?? 1);
  return { feeds: { cvc, a6 }, factors, selections, ids: [...new Set([...catalogIds, ...Object.keys(selections), ...(cvc.models ?? []).map(m=>m.id), ...(a6.models ?? []).map(m=>m.id)])] };
}
