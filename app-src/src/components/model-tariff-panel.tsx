"use client";
import "../app/routing-board.css";
import { useEffect, useState } from "react";
import { api } from "@/components/ui";
import { useAdminSecurity } from "@/components/admin-ops";
import { TariffComparison } from "./tariff-comparison";
import type { Comparison, Selection } from "@/lib/model-tariff";

export function ModelTariffPanel() {
  const [view, setView] = useState<Comparison | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { act } = useAdminSecurity();
  const route = "admin/models/tariff";
  useEffect(() => {
    const ctl = new AbortController();
    api<Comparison>(route, { signal: ctl.signal }).then(setView).catch(e => { if (!ctl.signal.aborted) setError(e.message); });
    return () => ctl.abort();
  }, []);
  async function refresh() {
    setBusy(true); setError("");
    try { setView(await api<Comparison>(route)); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function save(model: string, selected: Selection, factor?: number) {
    setError(""); setBusy(true);
    try {
      await act(async () => setView(await api<Comparison>(route, { method: "PUT", body: { model, selected, factor } })), setError);
    } finally { setBusy(false); }
  }
  return <section className="panel padded form-stack">
    <header className="section-title"><h2>مقایسهٔ تأمین‌کنندگان مدل</h2><button className="btn btn-secondary" disabled={busy} onClick={refresh}>بررسی دوبارهٔ منابع</button></header>
    {error && <p role="alert" className="form-error">{error}</p>}
    {view ? <TariffComparison view={view} busy={busy} save={save} /> : !error && <p>در حال بررسی منابع قیمت…</p>}
  </section>;
}
