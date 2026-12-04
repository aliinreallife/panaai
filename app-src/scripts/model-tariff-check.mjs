// Point at an isolated operator sandbox. No inference or vendor payment calls.
import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
import { elevateAdmin } from './admin-auth.mjs';
import { cvcPrice, marketplaceRows } from '../src/lib/model-tariff.ts';

assert.equal(cvcPrice('sample', 2, 25_000_000).input, .08);
assert.equal(cvcPrice('sample', null, 25_000_000).input, null);
const listing = { model_name: 'sample', channel_id: 2, pricing_unit: 'per_1m_tokens', pricing_currency: 'CNY', input_price_micros: 1500000, output_price_micros: 0 };
const [sample] = marketplaceRows({success:true,data:{total:1,items:[listing]}});
assert.deepEqual(sample.listings[0], {channel:'2', currency:'CNY', unit:'per_1m_tokens', input:1.5, output:0, request:null});
assert.equal(marketplaceRows({success:true,data:{total:2,items:[listing]}}), null);
assert.equal(marketplaceRows({success:false}), null);

const base = process.env.TEST_BASE_URL || 'http://localhost:3000';
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const context = await browser.newContext({baseURL:base});
  const call = async (client,path,body,method=body?'POST':'GET') => {
    const r=await client.request.fetch(path,{method,data:body});
    return {status:r.status(),data:await r.json()};
  };
  const boot=await call(context,'/api/v1/bootstrap',{});
  assert.equal(boot.data.mode,'sandbox');
  assert.equal(boot.data.account.operator,true);
  const model=boot.data.models[0].id;
  const route='/api/v1/admin/models/tariff';
  assert.equal((await call(context,route,{model,selected:'none'},'PUT')).data.code,'mfa_required');
  await elevateAdmin(context,call);
  const view=(await call(context,route)).data;
  assert.ok(view.ids.includes(model));
  if(view.feeds.cvc.models?.some(m=>m.id===model)){
    const save=await call(context,route,{model,selected:'cvc',factor:2},'PUT');
    assert.equal(save.status,200);
    assert.equal(save.data.factors.cvc,2);
    assert.deepEqual(save.data.feeds.cvc.models,view.feeds.cvc.models);
  }
  const key = await call(context, '/api/v1/keys', { name: 'Tariff check', budget: null, rateLimit: 60, allowedModels: [] });
  assert.equal(key.status, 201);
  const headers = { authorization: 'Bearer ' + key.data.secret };
  const page=await context.newPage();
  await page.goto('/admin');
  await page.getByRole('navigation',{name:'بخش‌های مدیریت'}).getByRole('button',{name:'مدل‌ها'}).click();
  await page.locator('.routing-list').getByRole('button',{name:model,exact:true}).click();
  await page.getByRole('button',{name:/هیچ‌کدام/}).click();
  await expect(page.getByText('غیرفعال برای کاربران',{exact:true})).toBeVisible();
  const saved=await call(context,route);
  assert.equal(saved.data.selections[model],'none');
  assert.ok(!(await call(context,'/api/v1/data')).data.models.some(m=>m.id===model));
  assert.ok(saved.data.ids.includes(model));
  const listed = await context.request.get('/v1/models', { headers });
  assert.equal(listed.status(), 200);
  assert.ok(!(await listed.json()).data.some(m => m.id === model));
  const blocked = await context.request.post('/v1/chat/completions', { headers, data: { model, messages: [{ role: 'user', content: 'test' }] } });
  assert.equal((await blocked.json()).error.code, 'model_unavailable');
  assert.equal((await call(context,route,{model,selected:'cvc',input:20},'PUT')).status,400);
  if(!view.feeds.a6.models?.some(m=>m.id===model))
    assert.equal((await call(context,route,{model,selected:'a6'},'PUT')).status,409);
  console.log('PASS source price conversion, base rate independence, admin controls, persistence, model disabling and unavailable sources');
} finally { await browser.close(); }
