import { useState } from "react";
import { tariffProviders, type Comparison, type Selection, type TariffProvider } from "../lib/model-tariff";

const number = (v: number) => v.toLocaleString("fa-IR", { maximumSignificantDigits: 8 });
const price = (v: number | null, currency: string) => v === null ? "اعلام نشده" : number(v) + " " + (currency === "USD" ? "دلار" : currency);

export function TariffComparison({ view, busy, save }: {
  view: Comparison; busy: boolean; save: (model: string, provider: Selection, factor?: number) => Promise<void>;
}) {
  const [query, search] = useState("");
  const [picked, pick] = useState("");
  const ids = view.ids.filter(id => id.toLowerCase().includes(query.trim().toLowerCase()));
  const model = ids.includes(picked) ? picked : ids[0];
  const [provider, inspect] = useState<TariffProvider>("cvc");
  const selected = view.selections[model];
  const row = view.feeds[provider].models?.find(item => item.id === model);
  const state = (p: TariffProvider) => view.feeds[p].models?.some(item => item.id === model) ? "موجود" : view.feeds[p].models ? "عرضه نمی‌شود" : "دسترسی نامشخص";
  return <div className="routing-board">
    <section className="routing-index"><h3>مدل‌ها <small>{number(view.ids.length)}</small></h3>
      <input type="search" aria-label="جستجوی مدل" placeholder="جستجوی مدل…" value={query} onChange={e=>search(e.target.value)}/>
      <div className="routing-list">{ids.map(id=><button type="button" aria-pressed={model===id} disabled={busy} onClick={()=>pick(id)} key={id}><bdi>{id}</bdi></button>)}</div>
      {!model && <p>مدلی پیدا نشد.</p>}
    </section>
    {model && <><section className="routing-providers"><h3>تأمین‌کننده</h3><p><bdi>{model}</bdi></p>
      {tariffProviders.map(p=><button key={p} aria-pressed={p===provider}
        onPointerEnter={e=>{ if (e.pointerType === "mouse" || e.pointerType === "pen") inspect(p); }}
        onFocus={()=>inspect(p)} onClick={()=>inspect(p)}><b>{p.toUpperCase()}</b><small>{state(p)}</small></button>)}
      <button className="routing-off" disabled={busy || selected==="none"} onClick={()=>save(model,"none")}>هیچ‌کدام · غیرفعال کردن</button>
      <p aria-live="polite">انتخاب فعلی <strong>{selected==="none" ? "غیرفعال برای کاربران" : selected?.toUpperCase() ?? "پیش‌فرض سامانه"}</strong></p>
    </section>
    <section className="routing-price"><header><small>قیمت پایه پیش از ضریب پانا</small><h3>{provider.toUpperCase()}</h3></header>
      {row ? <>{provider==="cvc" ? <><small>معادل یک میلیون توکن</small><div className="routing-amount">{price(row.input,"USD")}</div><p>ضریب مصرف مدل <b>{row.units == null ? "—" : number(row.units)+"×"}</b></p></> :
        row.listings?.map((l,i)=><div key={i} className="routing-offer"><b>{l.channel}</b>{l.unit==="per_1m_tokens" ? <><small>هر یک میلیون توکن</small><p>ورودی <strong>{price(l.input,l.currency)}</strong></p><p>خروجی <strong>{price(l.output,l.currency)}</strong></p></> : l.unit==="per_request" ? <p>هر درخواست <strong>{price(l.request,l.currency)}</strong></p> : <p>واحد منبع <bdi>{l.unit}</bdi> · نرخ قابل مقایسه در دسترس نیست</p>}</div>)}
        <form key={[model,provider,view.factors[provider]].join("/")} onSubmit={e=>{e.preventDefault();void save(model,provider,Number(new FormData(e.currentTarget).get("factor")));}}>
          <label>ضریب پانا برای همه مدل‌های {provider.toUpperCase()}<input name="factor" type="number" dir="ltr" min="0.000001" max="1000" step="any" required defaultValue={view.factors[provider]}/></label>
          {provider==="a6" && <small>با انتخاب A6، مدل تا زمان اتصال سرویس برای کاربران غیرفعال می‌ماند.</small>}
          <button className="btn btn-primary" disabled={busy}>ذخیره انتخاب و ضریب</button></form></> : <p>{state(provider)}</p>}
      <small>آخرین بررسی {new Date(view.feeds[provider].checkedAt).toLocaleTimeString("fa-IR")}</small>
    </section></>}
  </div>;
}
