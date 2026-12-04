import { canServeModel } from "./model-tariff";
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import * as s from "@/db/schema";
import { and, desc, eq, gt } from "drizzle-orm";
import { randomBytes, randomInt } from "node:crypto";
import sharp from "sharp";
import { z } from "zod";
import { cookies } from "next/headers";
import { getUsageReport, exportUsage, reportOptions } from "@/lib/analytics";
import { ApiError, PRICING, createSandbox, dataFor, isDemo, decryptImage, encryptImage, getUser, limit, requireUser, sha, verifier, pricingFor } from "@/lib/server";
import { isOperator, sumKeyAllocations, systemSettings, unallocatedCredits } from "@/lib/rules";
import { ascii } from "@/lib/shared";
import { logger } from "@/lib/logger";
import { walletAllocation } from "@/lib/wallet";

type Context = { params: Promise<{ path: string[] }> };
const uuid = z.string().uuid();
const success = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store" } });
function originCheck(req: NextRequest) {
  const origin = req.headers.get("origin");
  if (origin && new URL(origin).host !== req.headers.get("host") && new URL(origin).host !== req.nextUrl.host) throw new ApiError("invalid_origin", "مبدأ درخواست معتبر نیست.", 403);
  if (req.headers.get("sec-fetch-site") === "cross-site") throw new ApiError("invalid_origin", "درخواست بین‌سایتی مجاز نیست.", 403);
}
async function bytes(req: NextRequest, max = 65536) {
  if (Number(req.headers.get("content-length") || 0) > max) throw new ApiError("payload_too_large", "اندازه فایل یا درخواست بیش از حد مجاز است.", 413);
  const reader = req.body?.getReader();
  if (!reader) return Buffer.from("{}");
  let length = 0; const chunks: Buffer[] = [];
  try { while (true) { const { value, done } = await reader.read(); if (done) break; length += value.byteLength; if (length > max) { await reader.cancel(); throw new ApiError("payload_too_large", "اندازه درخواست بیش از حد مجاز است.", 413); } chunks.push(Buffer.from(value)); } }
  finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}
async function json(req: NextRequest) { try { return JSON.parse((await bytes(req)).toString()); } catch (e) { if (e instanceof ApiError) throw e; throw new ApiError("invalid_json", "ساختار درخواست معتبر نیست."); } }
function errorResponse(error: unknown) {
  if (error instanceof ApiError) {
    const res = success({ code: error.code, message: error.message, retryAfter: error.retryAfter, request_id: randomBytes(8).toString("hex") }, error.status);
    if (error.retryAfter) res.headers.set("Retry-After", String(error.retryAfter));
    return res;
  }
  if (error instanceof z.ZodError) return success({ code: "validation_error", message: "اطلاعات واردشده کامل یا معتبر نیست. فیلدها را دوباره بررسی کنید.", fields: error.issues.map(i => i.path.join(".")) }, 400);
  const cause = error as { cause?: { code?: string }; code?: string };
  if (cause.code === "23505" || cause.cause?.code === "23505") return success({ code: "bank_reference_duplicate", message: "این مرجع قبلاً ثبت شده است. برای جلوگیری از ثبت دوباره، اطلاعات را بررسی کنید." }, 409);
  logger.error("platform.request_failed", { error });
  return success({ code: "internal_error", message: "ارتباط با سرور برقرار نشد. لطفاً دوباره تلاش کنید.", request_id: randomBytes(8).toString("hex") }, 500);
}
export async function handler(req: NextRequest, context: Context) {
  try {
    const segments = (await context.params).path;
    const route = segments.join("/");
    if (req.method !== "GET") originCheck(req);
    if (route === "bootstrap" && req.method === "POST") {
      let user = await getUser();
      if (user) return success(await dataFor(user));
      // Live: no anonymous guest accounts — client must sign in with phone OTP.
      if (!isDemo) return success({ needsAuth: true, mode: "live" as const });
      await limit(`bootstrap:${req.headers.get("x-forwarded-for")?.split(",")[0] || "local"}`, 30, 3600000);
      const sandbox = await createSandbox(); user = sandbox.user;
      const res = success(await dataFor(user));
      const secureCookie = process.env.NODE_ENV === "production" || req.nextUrl.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
      // Partition sandbox sessions by top-level site so embedded previews work
      // without sharing credentials with another embedding site. Mutations also
      // require same-origin Origin/Sec-Fetch-Site validation above.
      res.cookies.set("platform_session", sandbox.token, { httpOnly: true, sameSite: secureCookie ? "none" : "lax", secure: secureCookie, partitioned: secureCookie, maxAge: 604800, path: "/" });
      return res;
    }
    // Phone-first login (live): no prior session required.
    if (route === "auth/login/otp/request" && req.method === "POST") {
      const ip = req.headers.get("x-forwarded-for")?.split(",")[0] || "local";
      await limit(`login-otp:${ip}`, 8, 3600000);
      const { phone } = z.object({ phone: z.string().regex(/^09\d{9}$/) }).parse(await json(req));
      await limit(`login-otp-phone:${phone}`, 1, 60000);
      const code = String(randomInt(100000, 1000000));
      const { kavenegarConfigured, sendLookupOtp } = await import("@/lib/kavenegar");
      const { recordSmsSend } = await import("@/lib/sms-metrics");
      const { isAdminPhone } = await import("@/lib/staff");
      const liveSms = kavenegarConfigured();
      let delivery: { messageId?: string; costRial: number } = { costRial: 0 };
      if (liveSms) {
        try {
          const sent = await sendLookupOtp(phone, code);
          delivery = { messageId: sent.messageId, costRial: sent.costRial };
          await recordSmsSend({ ok: true, costRial: sent.costRial });
        } catch (error) {
          await recordSmsSend({ ok: false, error: error instanceof ApiError ? error.message : "ارسال ناموفق" });
          throw error;
        }
      } else {
        await recordSmsSend({ ok: true, costRial: 0 });
      }
      let [account] = await db.select().from(s.users).where(eq(s.users.phone, phone)).limit(1);
      if (!account) {
        const staff = isAdminPhone(phone);
        [account] = await db.insert(s.users).values({
          name: staff ? "مدیر" : "کاربر",
          phone,
          demo: false,
          role: staff ? "owner" : "customer",
        }).returning();
      }
      const [challenge] = await db.insert(s.otpChallenges).values({ userId: account.id, phone, codeHash: await verifier(code), expiresAt: new Date(Date.now() + 120000) }).returning({ id: s.otpChallenges.id });
      await db.insert(s.audit).values({
        userId: account.id,
        action: liveSms ? "auth.otp_sent" : "auth.otp_demo_issued",
        targetId: challenge.id,
        details: { provider: liveSms ? "kavenegar" : "demo", flow: "login", messageId: delivery.messageId || null, costRial: delivery.costRial },
      });
      return success({
        challengeId: challenge.id,
        demo: !liveSms,
        demoCode: liveSms ? undefined : code,
        expiresIn: 120,
        message: liveSms ? "کد تأیید به شماره شما ارسال شد." : "پیامکی ارسال نشده است؛ این کد فقط برای ورود آزمایشی است.",
      });
    }
    if (route === "auth/login/otp/verify" && req.method === "POST") {
      const input = z.object({ challengeId: uuid, code: z.string().regex(/^\d{6}$/) }).parse(await json(req));
      const { kavenegarConfigured } = await import("@/lib/kavenegar");
      const liveSms = kavenegarConfigured();
      const { isAdminPhone } = await import("@/lib/staff");
      const verified = await db.transaction(async tx => {
        const [challenge] = await tx.select().from(s.otpChallenges).where(eq(s.otpChallenges.id, input.challengeId)).for("update");
        if (!challenge || challenge.usedAt || challenge.expiresAt < new Date() || challenge.attempts >= 5) return null;
        await tx.update(s.otpChallenges).set({ attempts: challenge.attempts + 1 }).where(eq(s.otpChallenges.id, challenge.id));
        if (challenge.codeHash !== await verifier(input.code)) return null;
        await tx.update(s.otpChallenges).set({ usedAt: new Date() }).where(eq(s.otpChallenges.id, challenge.id));
        const staff = isAdminPhone(challenge.phone);
        const [account] = await tx.update(s.users).set({
          phone: challenge.phone,
          demo: false,
          ...(staff ? { role: "owner" as const } : {}),
        }).where(eq(s.users.id, challenge.userId)).returning();
        if (!account) return null;
        const token = randomBytes(32).toString("hex");
        await tx.insert(s.sessions).values({ tokenHash: sha(token), userId: account.id, expiresAt: new Date(Date.now() + 7 * 86400000) });
        await tx.insert(s.audit).values({
          userId: account.id,
          action: liveSms ? "auth.otp_verified" : "auth.demo_verified",
          details: { realSms: liveSms, staff, flow: "login", mode: isDemo ? "sandbox" : "live" },
        });
        return { account, token };
      });
      if (!verified) throw new ApiError("invalid_otp", "کد نادرست، استفاده‌شده یا منقضی است.");
      const { recordSmsVerified } = await import("@/lib/sms-metrics");
      await recordSmsVerified();
      const res = success({ ok: true, demo: isDemo && !liveSms, data: await dataFor(verified.account) });
      const secureCookie = process.env.NODE_ENV === "production" || req.nextUrl.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
      res.cookies.set("platform_session", verified.token, { httpOnly: true, sameSite: secureCookie ? "none" : "lax", secure: secureCookie, partitioned: secureCookie, maxAge: 604800, path: "/" });
      return res;
    }
    // Panacode desktop exchange: no browser session; one-time code from loopback callback.
    if (route === "connect/panacode/exchange" && req.method === "POST") {
      const ip = req.headers.get("x-forwarded-for")?.split(",")[0] || "local";
      await limit(`connect-exchange:${ip}`, 30, 3600000);
      const input = z.object({
        code: z.string().min(8).max(200),
        state: z.string().min(8).max(128),
      }).parse(await json(req));
      const { exchangeConnectCode } = await import("@/lib/connect-panacode");
      const result = await exchangeConnectCode(input);
      const origin = req.nextUrl.origin;
      return success({
        ...result,
        baseURL: `${origin}/v1`,
      });
    }
    if (route === "connect/panacode/session" && req.method === "POST") {
      // Allow anonymous start so the connect page can bind state before login.
      const input = z.object({
        state: z.string().min(8).max(128),
        redirectUri: z.string().url().max(300),
        product: z.string().trim().min(2).max(40).optional(),
        keyName: z.string().trim().min(2).max(50).optional(),
        budget: z.number().int().positive().max(1000000000000).nullable().optional(),
        rateLimit: z.number().int().min(1).max(300).optional(),
      }).parse(await json(req));
      const ip = req.headers.get("x-forwarded-for")?.split(",")[0] || "local";
      await limit(`connect-session:${ip}`, 40, 3600000);
      const user = await getUser();
      const { upsertConnectSession } = await import("@/lib/connect-panacode");
      const row = await upsertConnectSession({
        clientState: input.state,
        redirectUri: input.redirectUri,
        product: input.product,
        keyName: input.keyName,
        budget: input.budget,
        rateLimit: input.rateLimit,
        userId: user?.id ?? null,
      });
      return success({
        id: row.id,
        status: row.status,
        expiresAt: row.expiresAt.toISOString(),
        authenticated: !!user,
      });
    }
    const user = await requireUser();
    const PRICING = await pricingFor(user);
    await limit(`requests:${user.id}`, 180);
    if (req.method !== "GET" && user.state === "suspended" && ["quotes", "orders", "keys", "refunds", "connect"].includes(segments[0])) throw new ApiError("account_suspended", "حساب شما معلق است؛ ثبت سفارش، کلید یا درخواست جدید ممکن نیست. با پشتیبانی تماس بگیرید.", 403);
    if (route === "connect/panacode/attach" && req.method === "POST") {
      const input = z.object({ state: z.string().min(8).max(128) }).parse(await json(req));
      const { attachConnectUser, connectStatusForUser } = await import("@/lib/connect-panacode");
      await attachConnectUser(input.state, user.id);
      return success(await connectStatusForUser(input.state, user.id));
    }
    if (route === "connect/panacode/status" && req.method === "GET") {
      const state = z.string().min(8).max(128).parse(req.nextUrl.searchParams.get("state"));
      const { connectStatusForUser } = await import("@/lib/connect-panacode");
      return success(await connectStatusForUser(state, user.id));
    }
    if (route === "connect/panacode/complete" && req.method === "POST") {
      const input = z.object({
        state: z.string().min(8).max(128),
        keyName: z.string().trim().min(2).max(50).optional(),
        budget: z.number().int().positive().max(1000000000000).nullable().optional(),
        rateLimit: z.number().int().min(1).max(300).optional(),
      }).parse(await json(req));
      const { completeConnectSession } = await import("@/lib/connect-panacode");
      return success(await completeConnectSession({
        clientState: input.state,
        user,
        keyName: input.keyName,
        budget: input.budget,
        rateLimit: input.rateLimit,
      }));
    }
    if (segments[0] === "admin") {
      const { adminOps } = await import("@/lib/ops-api");
      const handled = await adminOps(req, user, route, () => json(req));
      if (handled) return handled;
      const { adminAction } = await import("@/lib/admin-api");
      const result = await adminAction(req, user, route, () => json(req));
      if (result) return result;
    }
    if (req.method === "GET") {
      if (route === "admin/audit") {
        if (!isOperator(user.role)) throw new ApiError("not_found", "مسیر یافت نشد.", 404);
        const rows = isDemo
          ? await db.select().from(s.audit).where(eq(s.audit.userId, user.id)).orderBy(desc(s.audit.createdAt)).limit(100)
          : await db.select().from(s.audit).orderBy(desc(s.audit.createdAt)).limit(200);
        return success(rows);
      }
      if (route === "analytics" || route === "analytics/export") {
        const options = reportOptions.parse(Object.fromEntries(req.nextUrl.searchParams));
        if (route === "analytics/export") {
          await limit(`usage-export:${user.id}`, 10, 60000);
          return new NextResponse(await exportUsage(user.id, options), { headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": 'attachment; filename="usage.csv"', "Cache-Control": "private, no-store" } });
        }
        return success(await getUsageReport(user.id, options));
      }
      if (["data", "me", "wallet", "wallet/lots", "keys", "orders", "usage", "admin/orders", "admin/audit", "admin/finance/summary"].includes(route)) {
        const data = await dataFor(user);
        const result: Record<string, unknown> = { data, me: data.user, wallet: data.wallet, "wallet/lots": data.lots, keys: data.keys, orders: data.orders, usage: data.usage, "admin/orders": data.orders, "admin/audit": data.audit, "admin/finance/summary": { approvedCashIrr: data.orders.filter(o => o.state === "approved_and_credited").reduce((a,o) => a+o.amountIrr,0), outstandingCredits: data.wallet.available + data.wallet.reserved, coverage: null, demo: true } };
        return success(result[route]);
      }
      if (segments[0] === "orders" && segments[2] === "receipt") {
        const orderId = uuid.parse(segments[1]);
        const asAdmin = req.nextUrl.searchParams.has("admin");
        if (asAdmin && !isOperator(user.role)) throw new ApiError("not_found", "رسیدی برای این سفارش یافت نشد.", 404);
        const [receipt] = asAdmin
          ? await db.select().from(s.receipts).where(eq(s.receipts.orderId, orderId)).orderBy(desc(s.receipts.createdAt)).limit(1)
          : await db.select().from(s.receipts).where(and(eq(s.receipts.orderId, orderId), eq(s.receipts.userId, user.id))).orderBy(desc(s.receipts.createdAt)).limit(1);
        if (!receipt) throw new ApiError("not_found", "رسیدی برای این سفارش یافت نشد.", 404);
        await db.insert(s.audit).values({ userId: user.id, action: asAdmin ? "receipt.admin_viewed" : "receipt.viewed", targetId: orderId, details: { mode: isDemo ? "sandbox" : "live" } });
        return new NextResponse(new Uint8Array(await decryptImage(receipt.encryptedData)), { headers: { "Content-Type": "image/webp", "Cache-Control": "private, no-store, max-age=0", "X-Content-Type-Options": "nosniff", "Content-Disposition": "inline; filename=receipt.webp" } });
      }
    }
    if (req.method === "POST" && route === "quotes") {
      const input = z.object({ amountToman: z.number().int().min(PRICING.minToman).max(PRICING.maxToman) }).parse(await json(req));
      const amountIrr = input.amountToman * 10;
      const credits = Number(BigInt(amountIrr) * BigInt(PRICING.creditsPerUsd) / BigInt(PRICING.rateIrr));
      const [quote] = await db.insert(s.quotes).values({ userId: user.id, amountIrr, credits, rateIrr: PRICING.rateIrr, version: PRICING.version, expiresAt: new Date(Date.now() + 900000) }).returning();
      return success(quote, 201);
    }
    if (req.method === "POST" && route === "orders") {
      const { quoteId } = z.object({ quoteId: uuid }).parse(await json(req));
      const order = await db.transaction(async tx => {
        const [quote] = await tx.select().from(s.quotes).where(and(eq(s.quotes.id, quoteId), eq(s.quotes.userId, user.id))).for("update");
        if (!quote) throw new ApiError("not_found", "پیش‌فاکتور یافت نشد.", 404);
        const [prior] = await tx.select().from(s.orders).where(eq(s.orders.quoteId, quoteId));
        if (prior) return prior;
        if (quote.expiresAt < new Date()) throw new ApiError("quote_expired", "اعتبار ۱۵ دقیقه‌ای پیش‌فاکتور تمام شده است. قیمت را دوباره دریافت کنید.", 409);
        const [created] = await tx.insert(s.orders).values({ userId: user.id, quoteId: quote.id, reference: `CR-${randomBytes(4).toString("hex").toUpperCase()}`, amountIrr: quote.amountIrr, credits: quote.credits, rateIrr: quote.rateIrr, transferDeadline: new Date(Date.now() + systemSettings(user.settings).transferHours * 3600000) }).returning();
        await tx.insert(s.audit).values({ userId: user.id, action: "order.created", targetId: created.id, details: { version: quote.version, amountIrr: quote.amountIrr, credits: quote.credits, transferHours: systemSettings(user.settings).transferHours, demo: true } });
        return created;
      });
      return success(order, 201);
    }
    if (req.method === "POST" && segments[0] === "orders" && segments[2] === "receipt") {
      await limit(`receipt:${user.id}`, 6);
      const orderId = uuid.parse(segments[1]);
      const [owned] = await db.select().from(s.orders).where(and(eq(s.orders.id, orderId), eq(s.orders.userId, user.id)));
      if (!owned) throw new ApiError("not_found", "سفارش یافت نشد.", 404);
      const raw = await bytes(req, 8 * 1024 * 1024 + 65536);
      const form = await new Response(new Uint8Array(raw), { headers: { "Content-Type": req.headers.get("content-type") || "" } }).formData();
      const file = form.get("file");
      if (!(file instanceof File) || !/\.(jpg|jpeg|png|webp)$/i.test(file.name) || !["image/jpeg", "image/png", "image/webp"].includes(file.type)) throw new ApiError("receipt_invalid", "فقط تصویر JPEG، PNG یا WebP معتبر پذیرفته می‌شود.");
      if (file.size > 8 * 1024 * 1024) throw new ApiError("receipt_too_large", "حجم تصویر باید کمتر از ۸ مگابایت باشد.", 413);
      const amountToman = z.number().int().positive().max(100000000).parse(Number(ascii(String(form.get("amountToman") || ""))));
      const transferredAt = z.coerce.date().parse(form.get("transferredAt"));
      if (transferredAt.getTime() > Date.now() + 900000) throw new ApiError("invalid_transfer_time", "زمان واریز نمی‌تواند در آینده باشد.");
      const bankReference = z.string().max(100).parse(String(form.get("bankReference") || ""));
      const note = z.string().max(1000).parse(String(form.get("note") || ""));
      let image: Buffer;
      try {
        const source = Buffer.from(await file.arrayBuffer());
        const processor = sharp(source, { limitInputPixels: 16000000, failOn: "warning", animated: false });
        const meta = await processor.metadata();
        const expected = { "image/jpeg": "jpeg", "image/png": "png", "image/webp": "webp" }[file.type];
        if (meta.format !== expected || !meta.width || !meta.height || meta.width > 6000 || meta.height > 6000 || (meta.pages || 1) > 1) throw new Error("Invalid image");
        image = await processor.rotate().resize({ width: 2400, height: 2400, fit: "inside", withoutEnlargement: true }).webp({ quality: 85 }).toBuffer();
      } catch { throw new ApiError("receipt_invalid", "تصویر معتبر نیست یا ابعاد آن بیش از حد مجاز است."); }
      const encrypted = await encryptImage(image);
      const hash = sha(image);
      const result = await db.transaction(async tx => {
        const [order] = await tx.select().from(s.orders).where(and(eq(s.orders.id, orderId), eq(s.orders.userId, user.id))).for("update");
        if (!order || !["awaiting_transfer", "needs_more_information", "needs_manual_resolution"].includes(order.state)) throw new ApiError("invalid_transition", "در وضعیت فعلی نمی‌توان رسید جدید بارگذاری کرد.", 409);
        const duplicates = await tx.select({ id: s.receipts.id }).from(s.receipts).where(eq(s.receipts.sha256, hash)).limit(1);
        const mismatch = amountToman * 10 !== order.amountIrr || transferredAt > order.transferDeadline || duplicates.length > 0;
        const [updated] = await tx.update(s.orders).set({ state: mismatch ? "needs_manual_resolution" : "receipt_submitted", claimedIrr: amountToman * 10, transferredAt, bankReference, customerNote: note, reviewNote: mismatch ? "مبلغ، مهلت واریز یا تکرار تصویر نیاز به تطبیق مستقل دارد." : null }).where(eq(s.orders.id, orderId)).returning();
        await tx.insert(s.receipts).values({ orderId, userId: user.id, encryptedData: encrypted, sha256: hash, byteSize: image.length });
        await tx.insert(s.audit).values({ userId: user.id, action: "receipt.submitted", targetId: orderId, details: { from: order.state, to: updated.state, duplicateSignal: duplicates.length > 0 } });
        return updated;
      });
      return success(result);
    }
    if (req.method === "POST" && route === "keys") {
      const input = z.object({
        name: z.string().trim().min(2).max(50),
        budget: z.number().int().positive().max(1000000000000).nullable().optional(),
        rateLimit: z.number().int().min(1).max(300),
        allowedModels: z.array(z.string().trim().min(1).max(120).regex(/^[\w./:-]+$/)).max(50),
      }).parse(await json(req));
      const { resolveModelCatalog } = await import("@/lib/models");
      const catalog = await resolveModelCatalog(user.settings);
      const { modelChoices } = await import("./provider-comparison");
      const choices = await modelChoices(user.id);
      const allowedIds = new Set(catalog.filter(m => canServeModel(choices[m.id])).map(m => m.id));
      if (input.allowedModels.some(id => !allowedIds.has(id))) throw new ApiError("model_disabled", "یکی از مدل‌های انتخاب‌شده در فهرست فعال نیست.");
      // Soft allocation: key budgets earmark wallet credits without debiting lots.
      const secret = `pana-${randomBytes(30).toString("hex")}`;
      const hash = await verifier(secret);
      const created = await db.transaction(async tx => {
        await tx.select().from(s.users).where(eq(s.users.id, user.id)).for("update");
        const lots = await tx.select({ remaining: s.lots.remaining, reserved: s.lots.reserved }).from(s.lots)
          .where(and(eq(s.lots.userId, user.id), gt(s.lots.expiresAt, new Date())));
        const activeKeys = await tx.select({ id: s.keys.id, budget: s.keys.budget, spent: s.keys.spent, enabled: s.keys.enabled })
          .from(s.keys).where(and(eq(s.keys.userId, user.id), eq(s.keys.enabled, true)));
        const available = lots.reduce((sum, lot) => sum + Math.max(0, lot.remaining - lot.reserved), 0);
        const allocated = sumKeyAllocations(activeKeys);
        const unallocated = unallocatedCredits(available, allocated);
        if (input.budget != null && input.budget > unallocated) {
          throw new ApiError(
            "allocation_exceeded",
            `سقف بودجه نمی‌تواند از اعتبار تخصیص‌نیافته (${unallocated.toLocaleString("fa-IR")}) بیشتر باشد.`,
            409,
          );
        }
        const maxKeys = systemSettings(user.settings).maxKeys;
        if (activeKeys.length >= maxKeys) throw new ApiError("key_limit", `حداکثر ${maxKeys.toLocaleString("fa-IR")} کلید فعال مجاز است.`);
        const [key] = await tx.insert(s.keys).values({ ...input, userId: user.id, prefix: secret.slice(0, 16), verifier: hash }).returning({ id: s.keys.id, name: s.keys.name, prefix: s.keys.prefix });
        await tx.insert(s.audit).values({ userId: user.id, action: "key.created", targetId: key.id, details: { name: input.name, allocated, unallocated } });
        return key;
      });
      // Capped key → own CVC key. Uncapped keys → one shared CVC per user.
      let upstreamProvisioned = false;
      let upstreamPrefix: string | null = null;
      let upstreamTokenLimit: number | null = null;
      let upstreamKind: string | null = null;
      if (!isDemo) {
        const { cvcConfig } = await import("@/lib/cvc");
        if (cvcConfig().primaryKey) {
          const { ensureUpstreamForPlatformKey, syncUpstreamTokenLimitSafe } = await import("@/lib/upstream-keys");
          const provisioned = await ensureUpstreamForPlatformKey(user, {
            platformKeyId: created.id,
            budget: input.budget ?? null,
            reason: "create",
          });
          upstreamProvisioned = true;
          upstreamPrefix = provisioned.prefix;
          upstreamTokenLimit = provisioned.tokenLimit;
          upstreamKind = provisioned.kind;
          logger.info("upstream_key.ready_on_platform_key_create", {
            userId: user.id,
            platformKeyId: created.id,
            created: provisioned.created,
            prefix: provisioned.prefix,
            tokenLimit: provisioned.tokenLimit,
            kind: provisioned.kind,
            budget: input.budget ?? null,
          });
          // Always rebalance shared pool — capped creates shrink unallocated and must shrink shared CVC too.
          await syncUpstreamTokenLimitSafe(user, "key_budget");
        } else {
          logger.warn("upstream_key.skipped_no_primary", { userId: user.id, reason: "CVC_PRIMARY_API_KEY unset" });
        }
      }
      return success({ ...created, secret, upstreamProvisioned, upstreamPrefix, upstreamTokenLimit, upstreamKind }, 201);
    }
    if (req.method === "POST" && segments[0] === "keys" && segments[2] === "rotate") {
      const id = uuid.parse(segments[1]);
      // Rotate PanaAI secret only; relink capped CVC row to the new key id (no new CVC mint).
      const secret = `pana-${randomBytes(30).toString("hex")}`;
      const hash = await verifier(secret);
      const result = await db.transaction(async tx => {
        const [old] = await tx.select().from(s.keys).where(and(eq(s.keys.id, id), eq(s.keys.userId, user.id))).for("update");
        if (!old || !old.enabled) throw new ApiError("key_revoked", "کلید لغو شده یا وجود ندارد.", 409);
        const [key] = await tx.insert(s.keys).values({ userId: user.id, name: old.name, prefix: secret.slice(0, 16), verifier: hash, budget: old.budget, rateLimit: old.rateLimit, allowedModels: old.allowedModels, spent: old.spent }).returning({ id: s.keys.id, name: s.keys.name, budget: s.keys.budget });
        await tx.update(s.keys).set({ enabled: false, revokedAt: new Date() }).where(eq(s.keys.id, old.id));
        await tx.insert(s.audit).values({ userId: user.id, action: "key.rotated", targetId: key.id, details: { previousId: old.id, upstreamReminted: false } });
        return { key, previousId: old.id, budget: old.budget };
      });
      if (!isDemo && result.budget != null) {
        const { relinkCappedUpstream } = await import("@/lib/upstream-keys");
        await relinkCappedUpstream(result.previousId, result.key.id, user.id);
      }
      return success({ ...result.key, secret, upstreamProvisioned: false }, 201);
    }
    if (req.method === "POST" && segments[0] === "keys" && segments[2] === "revoke") {
      const id = uuid.parse(segments[1]);
      const [revoked] = await db.update(s.keys).set({ enabled: false, revokedAt: new Date() }).where(and(eq(s.keys.id, id), eq(s.keys.userId, user.id), eq(s.keys.enabled, true))).returning({ id: s.keys.id, budget: s.keys.budget });
      if (revoked) await db.insert(s.audit).values({ userId: user.id, action: "key.revoked", targetId: id });
      if (!isDemo && revoked) {
        const { remoteRevokeFreesUpstreamPool, revokeCappedUpstream, syncUpstreamTokenLimitSafe } = await import("@/lib/upstream-keys");
        let allowGrow = true;
        if (revoked.budget != null) {
          const { remote } = await revokeCappedUpstream(revoked.id, user.id);
          allowGrow = remoteRevokeFreesUpstreamPool(remote);
        }
        await syncUpstreamTokenLimitSafe(user, "key_revoke", { allowGrow });
      }
      return success({ ok: true });
    }
    if (req.method === "POST" && segments[0] === "keys" && segments[2] === "update") {
      const id = uuid.parse(segments[1]);
      const input = z.object({
        budget: z.number().int().positive().max(1000000000000).nullable().optional(),
        rateLimit: z.number().int().min(1).max(300).optional(),
        allowedModels: z.array(z.string().trim().min(1).max(120).regex(/^[\w./:-]+$/)).max(50).optional(),
      }).parse(await json(req));
      if (input.allowedModels) {
        const { resolveModelCatalog } = await import("@/lib/models");
        const catalog = await resolveModelCatalog(user.settings);
        const { modelChoices } = await import("./provider-comparison");
        const choices = await modelChoices(user.id);
        const allowedIds = new Set(catalog.filter(m => canServeModel(choices[m.id])).map(m => m.id));
        if (input.allowedModels.some(modelId => !allowedIds.has(modelId))) throw new ApiError("model_disabled", "یکی از مدل‌های انتخاب‌شده در فهرست فعال نیست.");
      }
      const updated = await db.transaction(async tx => {
        const [key] = await tx.select().from(s.keys).where(and(eq(s.keys.id, id), eq(s.keys.userId, user.id))).for("update");
        if (!key || !key.enabled) throw new ApiError("key_revoked", "کلید لغو شده یا وجود ندارد.", 409);
        if (input.budget !== undefined && input.budget !== null && input.budget < key.spent) {
          throw new ApiError("budget_below_spent", "سقف بودجه نمی‌تواند از مصرف فعلی کلید کمتر باشد.");
        }
        if (input.budget !== undefined && input.budget !== null) {
          const lots = await tx.select({ remaining: s.lots.remaining, reserved: s.lots.reserved }).from(s.lots)
            .where(and(eq(s.lots.userId, user.id), gt(s.lots.expiresAt, new Date())));
          const others = await tx.select({ budget: s.keys.budget, spent: s.keys.spent, enabled: s.keys.enabled, id: s.keys.id }).from(s.keys)
            .where(and(eq(s.keys.userId, user.id), eq(s.keys.enabled, true)));
          const available = lots.reduce((sum, lot) => sum + Math.max(0, lot.remaining - lot.reserved), 0);
          const othersAllocated = sumKeyAllocations(others.filter(row => row.id !== key.id));
          const freeForThis = unallocatedCredits(available, othersAllocated) + key.spent;
          if (input.budget > freeForThis) {
            throw new ApiError(
              "allocation_exceeded",
              `سقف بودجه نمی‌تواند از اعتبار قابل تخصیص به این کلید (${freeForThis.toLocaleString("fa-IR")}) بیشتر باشد.`,
              409,
            );
          }
        }
        const patch = {
          ...(input.budget !== undefined ? { budget: input.budget } : {}),
          ...(input.rateLimit !== undefined ? { rateLimit: input.rateLimit } : {}),
          ...(input.allowedModels !== undefined ? { allowedModels: input.allowedModels } : {}),
        };
        const [row] = await tx.update(s.keys).set(patch).where(eq(s.keys.id, id)).returning({
          id: s.keys.id, name: s.keys.name, budget: s.keys.budget, rateLimit: s.keys.rateLimit, allowedModels: s.keys.allowedModels, spent: s.keys.spent,
        });
        await tx.insert(s.audit).values({ userId: user.id, action: "key.updated", targetId: id, details: patch });
        return row;
      });
      if (!isDemo && input.budget !== undefined) {
        const {
          ensureUpstreamForPlatformKey,
          remoteRevokeFreesUpstreamPool,
          revokeCappedUpstream,
          syncCappedKeyLimit,
          syncUpstreamTokenLimitSafe,
        } = await import("@/lib/upstream-keys");
        let allowGrow = true;
        if (updated.budget != null) {
          const ensured = await ensureUpstreamForPlatformKey(user, { platformKeyId: updated.id, budget: updated.budget, reason: "budget_change" });
          if (!ensured.created) await syncCappedKeyLimit(user, updated.id, updated.budget, "key_budget");
        } else {
          const { remote } = await revokeCappedUpstream(updated.id, user.id);
          allowGrow = remoteRevokeFreesUpstreamPool(remote);
          await ensureUpstreamForPlatformKey(user, { platformKeyId: updated.id, budget: null, reason: "budget_change" });
        }
        await syncUpstreamTokenLimitSafe(user, "key_budget", { allowGrow });
      }
      return success(updated);
    }
    if (req.method === "POST" && segments[0] === "admin" && segments[1] === "orders") {
      if (!isOperator(user.role)) throw new ApiError("not_found", "مسیر یافت نشد.", 404);
      const { authorizeAdmin } = await import("@/lib/security");
      await authorizeAdmin(user, route, req.method);
      const orderId = uuid.parse(segments[2]); const action = segments[3];
      const input = z.object({ note: z.string().trim().min(10).max(1000), bankReference: z.string().trim().max(100).optional(), bankVerified: z.boolean().optional(), confirmedIrr: z.number().int().positive().optional(), reasonCode: z.enum(["bank_not_received", "amount_mismatch", "duplicate_reference", "unclear_receipt", "other"]).optional(), customerMessage: z.string().trim().max(500).optional() }).parse(await json(req));
      const result = await db.transaction(async tx => {
        const [order] = await tx.select().from(s.orders).where(eq(s.orders.id, orderId)).for("update");
        if (!order) throw new ApiError("not_found", "سفارش یافت نشد.", 404);
        if (order.state === "approved_and_credited") {
          if (action === "approve") return { ...order, alreadyCredited: true };
          throw new ApiError("order_already_credited", "سفارش تأییدشده قابل ویرایش نیست؛ اصلاح به رویداد جبرانی نیاز دارد.", 409);
        }
        const customerId = order.userId;
        let nextState: string;
        if (action === "approve") {
          if (!["receipt_submitted", "under_review"].includes(order.state)) throw new ApiError("invalid_transition", "ابتدا رسید معتبر و مبلغ منطبق باید ثبت شود.", 409);
          if (!input.bankVerified || !input.bankReference || input.bankReference.length < 4 || input.confirmedIrr !== order.amountIrr || order.claimedIrr !== order.amountIrr) throw new ApiError("bank_verification_required", "تأیید مستقل بانک، مرجع یکتا و مبلغ دقیق الزامی است.");
          const [receipt] = await tx.select({ id: s.receipts.id }).from(s.receipts).where(eq(s.receipts.orderId, order.id)).limit(1);
          if (!receipt) throw new ApiError("receipt_required", "تصویر رسید ثبت نشده است.");
          const reference = input.bankReference.replace(/\s/g, "").toUpperCase();
          await tx.insert(s.bankVerifications).values({ userId: customerId, orderId, fingerprint: sha(`destination:${reference}`), bankReference: reference, amountIrr: order.amountIrr, note: input.note });
          const [lot] = await tx.insert(s.lots).values({ userId: customerId, orderId, granted: order.credits, remaining: order.credits, expiresAt: new Date(Date.now() + PRICING.validityDays * 86400000) }).returning();
          const [event] = await tx.insert(s.walletEvents).values({ userId: customerId, lotId: lot.id, type: "grant", delta: order.credits, description: `شارژ سفارش ${order.reference}`, idempotencyKey: `order-grant:${orderId}` }).returning();
          await tx.insert(s.journal).values([{ eventId: event.id, account: `customer:${customerId}`, delta: order.credits }, { eventId: event.id, account: "issuer:platform", delta: -order.credits }]);
          nextState = "approved_and_credited";
        } else if (action === "reject") {
          if (!input.reasonCode || !input.customerMessage || input.customerMessage.length < 10) throw new ApiError("customer_message_required", "کد دلیل و توضیح قابل نمایش به مشتری الزامی است.");
          if (!["receipt_submitted", "under_review", "needs_manual_resolution", "needs_more_information"].includes(order.state)) throw new ApiError("invalid_transition", "وضعیت سفارش اجازه رد نمی‌دهد.", 409);
          nextState = "rejected";
        } else if (action === "request-info") {
          if (!input.reasonCode || !input.customerMessage || input.customerMessage.length < 10) throw new ApiError("customer_message_required", "کد دلیل و توضیح قابل نمایش به مشتری الزامی است.");
          if (!["receipt_submitted", "under_review", "needs_manual_resolution", "rejected"].includes(order.state)) throw new ApiError("invalid_transition", "وضعیت سفارش اجازه درخواست مدرک نمی‌دهد.", 409);
          nextState = "needs_more_information";
        } else throw new ApiError("not_found", "عملیات یافت نشد.", 404);
        const [updated] = await tx.update(s.orders).set({ state: nextState, reviewNote: action === "approve" ? "بررسی تکمیل شد و اعتبار سفارش به کیف پول اضافه شد." : input.customerMessage, ...(action === "approve" ? { approvedAt: new Date() } : {}) }).where(eq(s.orders.id, orderId)).returning();
        await tx.insert(s.audit).values({ userId: user.id, action: `payment.${action}`, targetId: orderId, details: { actor: user.id, customerId, from: order.state, to: nextState, reason: input.note, reasonCode: input.reasonCode || null, customerMessage: input.customerMessage || null, amountIrr: order.amountIrr, bankReference: input.bankReference || null } });
        return updated;
      });
      if (!isDemo && action === "approve" && result && "userId" in result) {
        const customerId = (result as { userId: string }).userId;
        const [customer] = await db.select().from(s.users).where(eq(s.users.id, customerId)).limit(1);
        if (customer) {
          const { syncUpstreamTokenLimitSafe } = await import("@/lib/upstream-keys");
          await syncUpstreamTokenLimitSafe(customer, "wallet_topup");
        }
      }
      return success(result);
    }
    if (route === "auth/logout" && req.method === "POST") {
      const token = (await cookies()).get("platform_session")?.value;
      if (token) await db.delete(s.sessions).where(and(eq(s.sessions.tokenHash, sha(token)), eq(s.sessions.userId, user.id)));
      const response = success({ ok: true });
      const secure = process.env.NODE_ENV === "production" || req.nextUrl.protocol === "https:";
      response.cookies.set("platform_session", "", { httpOnly: true, secure, sameSite: secure ? "none" : "lax", partitioned: secure, maxAge: 0, path: "/" });
      return response;
    }
    if (route === "notifications/read" && req.method === "POST") {
      const readAt = new Date().toISOString();
      await db.transaction(async tx => {
        const [current] = await tx.select().from(s.users).where(eq(s.users.id, user.id)).for("update");
        await tx.update(s.users).set({ settings: { ...current.settings, notificationsReadAt: readAt } }).where(eq(s.users.id, user.id));
      });
      return success({ readAt });
    }
    if (route === "settings" && req.method === "PUT") {
      const input = z.object({ name: z.string().trim().min(2).max(60), email: z.union([z.literal(""), z.string().email().max(120)]), lowBalance: z.boolean(), expiry: z.boolean(), payments: z.boolean() }).parse(await json(req));
      await db.transaction(async tx => {
        const [current] = await tx.select().from(s.users).where(eq(s.users.id, user.id)).for("update");
        await tx.update(s.users).set({ name: input.name, settings: { ...current.settings, email: input.email, lowBalance: input.lowBalance, expiry: input.expiry, payments: input.payments } }).where(eq(s.users.id, user.id));
        await tx.insert(s.audit).values({ userId: user.id, action: "settings.updated", details: { fields: Object.keys(input) } });
      });
      return success({ ok: true });
    }
    if (route === "tickets" && req.method === "POST") {
      await limit(`tickets:${user.id}`, 5, 3600000);
      const input = z.object({ subject: z.string().trim().min(4).max(100), message: z.string().trim().min(10).max(3000), category: z.enum(["support", "refund", "payment", "api"]) }).parse(await json(req));
      const [ticket] = await db.insert(s.tickets).values({ ...input, userId: user.id }).returning();
      return success(ticket, 201);
    }
    if (route === "auth/otp/request" && req.method === "POST") {
      await limit(`otp:${user.id}`, 1, 60000);
      const { phone } = z.object({ phone: z.string().regex(/^09\d{9}$/) }).parse(await json(req));
      const code = String(randomInt(100000, 1000000));
      const { kavenegarConfigured, sendLookupOtp } = await import("@/lib/kavenegar");
      const { recordSmsSend } = await import("@/lib/sms-metrics");
      const liveSms = kavenegarConfigured();
      let delivery: { messageId?: string; costRial: number } = { costRial: 0 };
      if (liveSms) {
        try {
          const sent = await sendLookupOtp(phone, code);
          delivery = { messageId: sent.messageId, costRial: sent.costRial };
          await recordSmsSend({ ok: true, costRial: sent.costRial });
        } catch (error) {
          await recordSmsSend({ ok: false, error: error instanceof ApiError ? error.message : "ارسال ناموفق" });
          throw error;
        }
      } else {
        await recordSmsSend({ ok: true, costRial: 0 });
      }
      const [challenge] = await db.insert(s.otpChallenges).values({ userId: user.id, phone, codeHash: await verifier(code), expiresAt: new Date(Date.now() + 120000) }).returning({ id: s.otpChallenges.id });
      await db.insert(s.audit).values({
        userId: user.id,
        action: liveSms ? "auth.otp_sent" : "auth.otp_demo_issued",
        targetId: challenge.id,
        details: { provider: liveSms ? "kavenegar" : "demo", messageId: delivery.messageId || null, costRial: delivery.costRial },
      });
      return success({
        challengeId: challenge.id,
        demo: !liveSms,
        demoCode: liveSms ? undefined : code,
        expiresIn: 120,
        message: liveSms ? "کد تأیید به شماره شما ارسال شد." : "پیامکی ارسال نشده است؛ این کد فقط برای ورود در محیط آزمایشی است.",
      });
    }
    if (route === "auth/otp/verify" && req.method === "POST") {
      const input = z.object({ challengeId: uuid, code: z.string().regex(/^\d{6}$/) }).parse(await json(req));
      const { kavenegarConfigured } = await import("@/lib/kavenegar");
      const liveSms = kavenegarConfigured();
      const { isAdminPhone } = await import("@/lib/staff");
      const result = await db.transaction(async tx => {
        const [challenge] = await tx.select().from(s.otpChallenges).where(and(eq(s.otpChallenges.id, input.challengeId), eq(s.otpChallenges.userId, user.id))).for("update");
        if (!challenge || challenge.usedAt || challenge.expiresAt < new Date() || challenge.attempts >= 5) return false;
        await tx.update(s.otpChallenges).set({ attempts: challenge.attempts + 1 }).where(eq(s.otpChallenges.id, challenge.id));
        if (challenge.codeHash !== await verifier(input.code)) return false;
        await tx.update(s.otpChallenges).set({ usedAt: new Date() }).where(eq(s.otpChallenges.id, challenge.id));
        const staff = isAdminPhone(challenge.phone);
        await tx.update(s.users).set({
          phone: challenge.phone,
          // Live (or real SMS) accounts leave demo; admin phones become owner.
          ...((!isDemo || liveSms) ? { demo: false } : {}),
          ...(staff ? { role: "owner" as const } : {}),
        }).where(eq(s.users.id, user.id));
        await tx.insert(s.audit).values({
          userId: user.id,
          action: liveSms ? "auth.otp_verified" : "auth.demo_verified",
          details: { realSms: liveSms, staff, mode: isDemo ? "sandbox" : "live" },
        });
        return true;
      });
      if (!result) throw new ApiError("invalid_otp", "کد نادرست، استفاده‌شده یا منقضی است.");
      const { recordSmsVerified } = await import("@/lib/sms-metrics");
      await recordSmsVerified();
      return success({ ok: true, demo: isDemo && !liveSms });
    }
    const { customerOps } = await import("@/lib/ops-api");
    const handled = await customerOps(req, user, route, () => json(req));
    if (handled) return handled;
    throw new ApiError("not_found", "مسیر درخواستی یافت نشد.", 404);
  } catch (error) { return errorResponse(error); }
}
