// tg-card-bot — Cloudflare Workers version.
//
// Same behavior as main.py (Render/Flask), ported to a Worker so the bot
// runs always-on on the Cloudflare free plan. Data stays in the same Neon
// Postgres database, so products/stock/orders carry over unchanged.
//
// Required secrets (Worker Settings -> Variables and Secrets):
//   TELEGRAM_BOT_TOKEN, ADMIN_ID, WEBHOOK_SECRET,
//   EPAY_PID, EPAY_KEY, DATABASE_URL
// Optional vars: EPAY_TYPES (default "alipay"), EPAY_API_URL.

import { neon } from "@neondatabase/serverless";

const PAY_TYPE_NAMES = {
  alipay: "支付宝",
  wxpay: "微信支付",
  qqpay: "QQ钱包",
};

// ---------- MD5 (pure JS; WebCrypto has no MD5) ----------

function md5(input) {
  const bytes = new TextEncoder().encode(input);
  const origLen = bytes.length;
  const paddedLen = (((origLen + 8) >> 6) + 1) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[origLen] = 0x80;
  const view = new DataView(buf.buffer);
  // 64-bit little-endian bit length (inputs here are short).
  view.setUint32(paddedLen - 8, (origLen << 3) >>> 0, true);
  view.setUint32(paddedLen - 4, Math.floor(origLen / 0x20000000), true);

  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = [];
  for (let i = 0; i < 64; i++) {
    K.push(Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296));
  }

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Array(16);

  for (let chunk = 0; chunk < paddedLen; chunk += 64) {
    for (let i = 0; i < 16; i++) {
      M[i] = view.getUint32(chunk + i * 4, true);
    }
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      B = (B + ((F << S[i]) | (F >>> (32 - S[i])))) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  let hex = "";
  for (const word of [a0, b0, c0, d0]) {
    for (let i = 0; i < 4; i++) {
      hex += ((word >>> (i * 8)) & 0xff).toString(16).padStart(2, "0");
    }
  }
  return hex;
}

// ---------- helpers ----------

function moneyStr(value) {
  const amount = Number(String(value).trim());
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error("invalid amount");
  }
  return amount.toFixed(2);
}

function epaySign(params, key) {
  const items = Object.entries(params)
    .filter(([k, v]) => k !== "sign" && k !== "sign_type" && v !== "" && v != null)
    .map(([k, v]) => [k, String(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signText = items.map(([k, v]) => `${k}=${v}`).join("&");
  return md5(signText + key);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function parseDatabaseUrl(raw) {
  // Tolerate values pasted from a .env snippet, like the Python version.
  const match = String(raw || "").match(/postgres(?:ql)?:\/\/\S+/);
  let url = match ? match[0].replace(/^["']|["']$/g, "") : "";
  if (url.startsWith("postgres://")) {
    url = "postgresql://" + url.slice("postgres://".length);
  }
  return url;
}

function makeContext(env, request) {
  const epayTypes = String(env.EPAY_TYPES || "alipay")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s in PAY_TYPE_NAMES);
  return {
    token: env.TELEGRAM_BOT_TOKEN,
    admin: Number(env.ADMIN_ID),
    secret: env.WEBHOOK_SECRET,
    epayPid: String(env.EPAY_PID || "").trim(),
    epayKey: String(env.EPAY_KEY || "").trim(),
    epayApiUrl: String(env.EPAY_API_URL || "https://juea.cn/mapi.php").trim(),
    epayTypes: epayTypes.length ? epayTypes : ["alipay"],
    baseUrl: request
      ? new URL(request.url).origin
      : String(env.PUBLIC_BASE_URL || "").replace(/\/$/, ""),
    sql: neon(parseDatabaseUrl(env.DATABASE_URL)),
  };
}

async function send(ctx, uid, text, keyboard) {
  const data = { chat_id: uid, text };
  if (keyboard) data.reply_markup = { inline_keyboard: keyboard };
  try {
    const res = await fetch(
      `https://api.telegram.org/bot${ctx.token}/sendMessage`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      }
    );
    return res.ok;
  } catch {
    return false;
  }
}

// ---------- core logic ----------

// Atomically claim one stock code for a pending / paid_no_stock order.
// Single statement, so concurrent duplicate notifications cannot both win.
async function deliverOrder(ctx, orderId) {
  const rows = await ctx.sql.query(
    `WITH ord AS (
       SELECT id, user_id, product_id, status, delivered_code
       FROM orders WHERE id = $1
     ),
     card AS (
       DELETE FROM stock
       WHERE id = (
         SELECT s.id FROM stock s, ord
         WHERE s.product_id = ord.product_id
           AND ord.status IN ('pending', 'paid_no_stock')
         ORDER BY s.id LIMIT 1
       )
       RETURNING code
     ),
     upd AS (
       UPDATE orders
       SET status = 'paid',
           delivered_code = (SELECT code FROM card),
           paid_at = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')
       WHERE id = $1 AND EXISTS (SELECT 1 FROM card)
       RETURNING id
     )
     SELECT ord.user_id, ord.status AS old_status, ord.delivered_code,
            (SELECT code FROM card) AS new_code,
            EXISTS (SELECT 1 FROM upd) AS delivered
     FROM ord`,
    [orderId]
  );
  if (!rows.length) return { result: "not_found" };
  const row = rows[0];
  if (row.delivered) {
    return { result: "delivered", userId: row.user_id, code: row.new_code };
  }
  if (row.old_status === "paid") {
    return {
      result: "already_delivered",
      userId: row.user_id,
      code: row.delivered_code,
    };
  }
  if (row.old_status === "pending" || row.old_status === "paid_no_stock") {
    return { result: "no_stock", userId: row.user_id };
  }
  return { result: "not_pending", userId: row.user_id };
}

async function notifyDelivery(ctx, orderId, userId, code) {
  const sent = await send(ctx, userId, `付款已确认！\n\n你的卡密：\n${code}`);
  if (sent) {
    await send(ctx, ctx.admin, `订单 ${orderId} 已自动发货。`);
  } else {
    await send(
      ctx,
      ctx.admin,
      `订单 ${orderId} 已付款并分配卡密，但发送给用户失败。` +
        `可使用 /resend ${orderId} 重发。`
    );
  }
  return sent;
}

async function ensureCategorySchema(ctx) {
  await ctx.sql.query(
    "CREATE TABLE IF NOT EXISTS categories (id SERIAL PRIMARY KEY, name TEXT UNIQUE NOT NULL)"
  );
  await ctx.sql.query(
    "ALTER TABLE products ADD COLUMN IF NOT EXISTS category_id INTEGER"
  );
}

async function listProducts(ctx, uid, categoryId = null) {
  await ensureCategorySchema(ctx);
  const rows = await ctx.sql.query(
    `SELECT p.id, p.name, p.price, p.description,
            (SELECT COUNT(*)::int FROM stock s WHERE s.product_id = p.id) AS stock_count
     FROM products p
     WHERE ($1::int IS NULL)
        OR ($1 = 0 AND p.category_id IS NULL)
        OR (p.category_id = $1)
     ORDER BY p.id`,
    [categoryId]
  );
  if (!rows.length) {
    await send(ctx, uid, "暂时没有商品。");
    return;
  }
  for (const p of rows) {
    const text =
      `商品：${p.name}\n价格：${p.price}\n介绍：${p.description}\n库存：${p.stock_count}`;
    if (p.stock_count > 0) {
      await send(ctx, uid, text, [
        [{ text: "立即购买", callback_data: `buy:${p.id}` }],
      ]);
    } else {
      await send(ctx, uid, text + "\n暂时缺货");
    }
  }
}

async function listCategories(ctx, uid) {
  await ensureCategorySchema(ctx);
  const cats = await ctx.sql.query(
    `SELECT c.id, c.name,
            (SELECT COUNT(*)::int FROM products p WHERE p.category_id = c.id) AS product_count
     FROM categories c ORDER BY c.id`
  );
  const uncategorized = await ctx.sql.query(
    "SELECT COUNT(*)::int AS n FROM products WHERE category_id IS NULL"
  );
  const total = await ctx.sql.query(
    "SELECT COUNT(*)::int AS n FROM products"
  );
  if (!total[0].n) {
    await send(ctx, uid, "暂时没有商品。");
    return;
  }
  // No categories set up yet: keep the original flat product list.
  if (!cats.length) {
    await listProducts(ctx, uid);
    return;
  }
  const keyboard = cats.map((c) => [
    { text: `${c.name}（${c.product_count}）`, callback_data: `cat:${c.id}` },
  ]);
  if (uncategorized[0].n > 0) {
    keyboard.push([
      { text: `其他（${uncategorized[0].n}）`, callback_data: "cat:0" },
    ]);
  }
  await send(ctx, uid, "请选择商品分类：", keyboard);
}

async function createEpayPayment(ctx, outTradeNo, payType, name, amount, clientIp) {
  const params = {
    pid: ctx.epayPid,
    type: payType,
    out_trade_no: outTradeNo,
    notify_url: `${ctx.baseUrl}/notify`,
    return_url: `${ctx.baseUrl}/return`,
    name,
    money: amount,
    clientip: clientIp,
    device: "mobile",
    sign_type: "MD5",
  };
  params.sign = epaySign(params, ctx.epayKey);
  const res = await fetch(ctx.epayApiUrl, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  if (!res.ok) throw new Error(`支付平台请求失败 (${res.status})`);
  const result = await res.json();
  if (String(result.code) !== "1") {
    throw new Error(String(result.msg || result.message || "创建支付订单失败"));
  }
  return result;
}

// Fallback when JUEA's async notify cannot reach this Worker (workers.dev
// is often unreachable from mainland-China servers): ask JUEA directly.
// The query is authenticated with the merchant key, and we still verify
// out_trade_no and amount before delivering, so this is as trustworthy
// as the signed notify.
async function queryEpayOrder(ctx, outTradeNo) {
  // JUEA's api.php reads parameters from the query string only
  // (POST body returns {"code":-5,"msg":"No Act!"}). Server-side only,
  // so the merchant key in the URL never reaches the buyer.
  const queryUrl =
    ctx.epayApiUrl.replace(/mapi\.php$/, "api.php") +
    "?" +
    new URLSearchParams({
      act: "order",
      pid: ctx.epayPid,
      key: ctx.epayKey,
      out_trade_no: outTradeNo,
    }).toString();
  const res = await fetch(queryUrl);
  if (!res.ok) throw new Error(`查单请求失败 (${res.status})`);
  return res.json();
}

// Returns "delivered" | "already_delivered" | "no_stock" | "unpaid" |
// "amount_mismatch". Throws on query/network errors.
async function checkAndDeliver(ctx, order) {
  if (order.status === "paid") return "already_delivered";
  if (!order.out_trade_no) return "unpaid";
  const result = await queryEpayOrder(ctx, order.out_trade_no);
  if (String(result.code) !== "1" || String(result.status) !== "1") {
    return "unpaid";
  }
  if (String(result.out_trade_no || "") !== String(order.out_trade_no)) {
    return "unpaid";
  }
  let paidAmount, expected;
  try {
    paidAmount = moneyStr(result.money ?? "");
    expected = moneyStr(order.amount ?? "");
  } catch {
    return "amount_mismatch";
  }
  if (paidAmount !== expected) return "amount_mismatch";

  if (result.trade_no) {
    await ctx.sql.query("UPDATE orders SET trade_no = $1 WHERE id = $2", [
      String(result.trade_no),
      order.id,
    ]);
  }
  const outcome = await deliverOrder(ctx, order.id);
  if (outcome.result === "delivered") {
    await notifyDelivery(ctx, order.id, outcome.userId, outcome.code);
    return "delivered";
  }
  if (outcome.result === "already_delivered") return "already_delivered";
  if (outcome.result === "no_stock") {
    await ctx.sql.query(
      "UPDATE orders SET status = 'paid_no_stock' WHERE id = $1 AND status = 'pending'",
      [order.id]
    );
    await send(ctx, order.user_id, "付款已确认，但当前库存不足。管理员补货后会为你发货。");
    await send(
      ctx,
      ctx.admin,
      `订单 ${order.id} 已付款但库存不足，请补货后执行 /paid ${order.id}。`
    );
    return "no_stock";
  }
  return "unpaid";
}

async function checkPendingOrders(ctx) {
  if (!ctx.epayPid || !ctx.epayKey) return;
  const rows = await ctx.sql.query(
    `SELECT id, user_id, amount, status, out_trade_no FROM orders
     WHERE status IN ('pending', 'paid_no_stock') AND out_trade_no IS NOT NULL
     ORDER BY id DESC LIMIT 20`
  );
  for (const order of rows) {
    try {
      await checkAndDeliver(ctx, order);
    } catch {
      // Leave it pending; the next run retries.
    }
  }
}

async function startPayment(ctx, uid, productId, payType, clientIp) {
  if (!ctx.epayTypes.includes(payType)) {
    await send(ctx, uid, "该支付方式暂未开通。");
    return;
  }
  if (!ctx.epayPid || !ctx.epayKey) {
    await send(ctx, uid, "支付功能尚未配置完成，请联系管理员。");
    await send(ctx, ctx.admin, "用户尝试付款，但 EPAY_PID 或 EPAY_KEY 未配置。");
    return;
  }

  const products = await ctx.sql.query(
    `SELECT p.id, p.name, p.price,
            (SELECT COUNT(*)::int FROM stock s WHERE s.product_id = p.id) AS stock_count
     FROM products p WHERE p.id = $1`,
    [productId]
  );
  if (!products.length) {
    await send(ctx, uid, "商品不存在。");
    return;
  }
  const product = products[0];
  if (product.stock_count === 0) {
    await send(ctx, uid, "商品已经售罄。");
    return;
  }

  let amount;
  try {
    amount = moneyStr(product.price);
  } catch {
    await send(ctx, uid, "商品价格配置错误，请联系管理员。");
    await send(ctx, ctx.admin, `商品 ${productId} 的价格无效：${product.price}`);
    return;
  }

  const inserted = await ctx.sql.query(
    `INSERT INTO orders(user_id, product_id, status, amount, pay_type)
     VALUES ($1, $2, 'pending', $3, $4) RETURNING id`,
    [uid, productId, amount, payType]
  );
  const orderId = inserted[0].id;
  const outTradeNo =
    `TG${Math.floor(Date.now() / 1000)}${orderId}` +
    String(Math.floor(Math.random() * 100000)).padStart(5, "0");
  await ctx.sql.query("UPDATE orders SET out_trade_no = $1 WHERE id = $2", [
    outTradeNo,
    orderId,
  ]);

  let payment;
  try {
    payment = await createEpayPayment(
      ctx, outTradeNo, payType, product.name, amount, clientIp
    );
  } catch (err) {
    await send(ctx, uid, `创建支付订单失败：${err.message}\n请稍后重试或联系管理员。`);
    await send(ctx, ctx.admin, `订单 ${orderId} 创建 JUEA 支付失败：${err.message}`);
    return;
  }

  if (payment.trade_no) {
    await ctx.sql.query("UPDATE orders SET trade_no = $1 WHERE id = $2", [
      String(payment.trade_no),
      orderId,
    ]);
  }

  const text =
    `订单号：${orderId}\n商品：${product.name}\n金额：${amount}\n` +
    `支付方式：${PAY_TYPE_NAMES[payType]}\n\n` +
    "请在支付页面完成付款。付款确认后，卡密会自动发送到这里。";
  const payUrl = payment.payurl || payment.pay_url;
  const checkButton = [
    { text: "我已付款，查单发卡", callback_data: `check:${orderId}` },
  ];
  if (payUrl) {
    await send(ctx, uid, text, [
      [{ text: "立即支付", url: String(payUrl) }],
      checkButton,
    ]);
  } else if (payment.qrcode) {
    await send(ctx, uid, text + `\n\n支付链接/二维码内容：\n${payment.qrcode}`, [
      checkButton,
    ]);
  } else {
    await send(ctx, uid, "支付平台未返回支付链接，请联系管理员。");
    await send(ctx, ctx.admin, `订单 ${orderId} 未收到 payurl 或 qrcode。`);
  }
}

// ---------- routes ----------

async function handleNotify(ctx, request) {
  const url = new URL(request.url);
  const params = Object.fromEntries(url.searchParams);
  if (request.method === "POST") {
    const contentType = request.headers.get("Content-Type") || "";
    try {
      if (contentType.includes("application/x-www-form-urlencoded") ||
          contentType.includes("multipart/form-data")) {
        const form = await request.formData();
        for (const [k, v] of form.entries()) params[k] = String(v);
      } else if (contentType.includes("application/json")) {
        Object.assign(params, await request.json());
      }
    } catch {
      // Fall through with query params only.
    }
  }

  if (!ctx.epayPid || !ctx.epayKey) return new Response("fail", { status: 503 });
  if (String(params.pid || "") !== ctx.epayPid) {
    return new Response("fail", { status: 403 });
  }
  const supplied = String(params.sign || "").toLowerCase();
  if (!supplied || !timingSafeEqual(supplied, epaySign(params, ctx.epayKey))) {
    return new Response("fail", { status: 403 });
  }
  if (params.trade_status !== "TRADE_SUCCESS") {
    return new Response("fail", { status: 400 });
  }

  const orders = await ctx.sql.query(
    "SELECT id, user_id, amount, status FROM orders WHERE out_trade_no = $1",
    [String(params.out_trade_no || "")]
  );
  if (!orders.length) return new Response("fail", { status: 404 });
  const order = orders[0];

  let paidAmount, expected;
  try {
    paidAmount = moneyStr(params.money ?? "");
    expected = moneyStr(order.amount ?? "");
  } catch {
    return new Response("fail", { status: 400 });
  }
  if (paidAmount !== expected) return new Response("fail", { status: 400 });
  if (order.status === "paid") return new Response("success");

  await ctx.sql.query("UPDATE orders SET trade_no = $1 WHERE id = $2", [
    params.trade_no ? String(params.trade_no) : null,
    order.id,
  ]);

  let outcome;
  try {
    outcome = await deliverOrder(ctx, order.id);
  } catch {
    return new Response("fail", { status: 500 });
  }

  if (outcome.result === "delivered") {
    await notifyDelivery(ctx, order.id, outcome.userId, outcome.code);
    return new Response("success");
  }
  if (outcome.result === "already_delivered") return new Response("success");
  if (outcome.result === "no_stock") {
    await ctx.sql.query(
      "UPDATE orders SET status = 'paid_no_stock' WHERE id = $1",
      [order.id]
    );
    await send(ctx, order.user_id, "付款已确认，但当前库存不足。管理员补货后会为你发货。");
    await send(
      ctx,
      ctx.admin,
      `订单 ${order.id} 已付款但库存不足，请补货后执行 /paid ${order.id}。`
    );
    return new Response("success");
  }
  return new Response("fail", { status: 409 });
}

async function handleCheckPay(ctx, uid, orderId) {
  const rows = await ctx.sql.query(
    "SELECT id, user_id, amount, status, out_trade_no FROM orders WHERE id = $1",
    [orderId]
  );
  const order = rows[0];
  if (!order || (Number(order.user_id) !== uid && uid !== ctx.admin)) {
    await send(ctx, uid, "订单不存在。");
    return;
  }
  if (order.status === "paid") {
    await send(ctx, uid, "订单已发货，请查看上面的卡密消息。");
    return;
  }
  let result;
  try {
    result = await checkAndDeliver(ctx, order);
  } catch {
    await send(ctx, uid, "查单失败，请稍后再试。");
    return;
  }
  if (result === "unpaid") {
    await send(
      ctx,
      uid,
      "暂未查到付款成功记录。如果你已经付款，请等一分钟再点一次，或联系管理员。"
    );
  } else if (result === "amount_mismatch") {
    await send(ctx, uid, "付款金额与订单不一致，请联系管理员处理。");
    await send(ctx, ctx.admin, `订单 ${order.id} 查单金额不一致，请人工核对。`);
  }
  // delivered / no_stock already notified the buyer in checkAndDeliver.
}

async function handleWebhook(ctx, request) {
  if (request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== ctx.secret) {
    return new Response("Forbidden", { status: 403 });
  }
  let update;
  try {
    update = await request.json();
  } catch {
    return new Response("OK");
  }
  // Telegram does not expose the payer's IP; JUEA only requires non-empty.
  const clientIp =
    request.headers.get("CF-Connecting-IP") || "127.0.0.1";

  if (update.callback_query) {
    const query = update.callback_query;
    const uid = query.from.id;
    const data = query.data || "";
    await fetch(
      `https://api.telegram.org/bot${ctx.token}/answerCallbackQuery`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ callback_query_id: query.id }),
      }
    ).catch(() => {});

    if (data.startsWith("buy:")) {
      const productId = Number(data.slice(4));
      if (Number.isInteger(productId)) {
        const rows = await ctx.sql.query(
          `SELECT p.id, p.name, p.price,
                  (SELECT COUNT(*)::int FROM stock s WHERE s.product_id = p.id) AS stock_count
           FROM products p WHERE p.id = $1`,
          [productId]
        );
        if (!rows.length) {
          await send(ctx, uid, "商品不存在。");
        } else if (rows[0].stock_count === 0) {
          await send(ctx, uid, "商品已经售罄。");
        } else {
          const keyboard = ctx.epayTypes.map((t) => [
            { text: PAY_TYPE_NAMES[t], callback_data: `pay:${productId}:${t}` },
          ]);
          await send(
            ctx,
            uid,
            `商品：${rows[0].name}\n金额：${rows[0].price}\n\n请选择支付方式：`,
            keyboard
          );
        }
      }
    } else if (data.startsWith("pay:")) {
      const parts = data.split(":");
      if (parts.length === 3 && Number.isInteger(Number(parts[1]))) {
        await startPayment(ctx, uid, Number(parts[1]), parts[2], clientIp);
      }
    } else if (data.startsWith("cat:")) {
      const categoryId = Number(data.slice(4));
      if (Number.isInteger(categoryId) && categoryId >= 0) {
        await listProducts(ctx, uid, categoryId);
      }
    } else if (data.startsWith("check:")) {
      const orderId = Number(data.slice(6));
      if (Number.isInteger(orderId)) {
        await handleCheckPay(ctx, uid, orderId);
      }
    }
    return new Response("OK");
  }

  const msg = update.message;
  if (!msg || !msg.from) return new Response("OK");
  const uid = msg.from.id;
  const text = String(msg.text || "").trim();
  const isAdmin = uid === ctx.admin;

  if (text === "/start") {
    await send(ctx, uid, "欢迎来到自动发卡商城！");
    await listCategories(ctx, uid);
  } else if (text === "/products") {
    await listCategories(ctx, uid);
  } else if (text.startsWith("/addcategory ") && isAdmin) {
    try {
      const name = text.slice(13).trim();
      if (!name) throw new Error();
      await ensureCategorySchema(ctx);
      const rows = await ctx.sql.query(
        `INSERT INTO categories(name) VALUES ($1)
         ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
         RETURNING id`,
        [name]
      );
      await send(
        ctx,
        uid,
        `分类「${name}」已就绪，分类ID：${rows[0].id}\n` +
          `在这个分类下建商品：/addproduct ${rows[0].id}|商品名|价格|介绍`
      );
    } catch {
      await send(ctx, uid, "格式：/addcategory 分类名");
    }
  } else if (text.startsWith("/delcategory ") && isAdmin) {
    try {
      const categoryId = Number(text.split(/\s+/)[1]);
      if (!Number.isInteger(categoryId)) throw new Error();
      await ensureCategorySchema(ctx);
      const rows = await ctx.sql.query(
        "SELECT name FROM categories WHERE id = $1",
        [categoryId]
      );
      if (!rows.length) {
        await send(ctx, uid, "分类不存在。");
      } else {
        await ctx.sql.query(
          "UPDATE products SET category_id = NULL WHERE category_id = $1",
          [categoryId]
        );
        await ctx.sql.query("DELETE FROM categories WHERE id = $1", [categoryId]);
        await send(
          ctx,
          uid,
          `分类「${rows[0].name}」已删除，其中的商品已移到「其他」。`
        );
      }
    } catch {
      await send(ctx, uid, "格式：/delcategory 分类ID");
    }
  } else if (text.startsWith("/setcategory ") && isAdmin) {
    try {
      const [productIdRaw, categoryIdRaw] = text.slice(13).split("|");
      const productId = Number(productIdRaw);
      const categoryId = Number(categoryIdRaw);
      if (!Number.isInteger(productId) || !Number.isInteger(categoryId) || categoryId < 0) {
        throw new Error();
      }
      await ensureCategorySchema(ctx);
      const products = await ctx.sql.query(
        "SELECT name FROM products WHERE id = $1",
        [productId]
      );
      if (!products.length) {
        await send(ctx, uid, "商品ID不存在，先发 /admin 查看。");
      } else if (categoryId === 0) {
        await ctx.sql.query(
          "UPDATE products SET category_id = NULL WHERE id = $1",
          [productId]
        );
        await send(ctx, uid, `商品「${products[0].name}」已移到「其他」分类。`);
      } else {
        const cats = await ctx.sql.query(
          "SELECT name FROM categories WHERE id = $1",
          [categoryId]
        );
        if (!cats.length) {
          await send(ctx, uid, "分类ID不存在，先发 /admin 查看，或用 /addcategory 新建。");
        } else {
          await ctx.sql.query(
            "UPDATE products SET category_id = $1 WHERE id = $2",
            [categoryId, productId]
          );
          await send(
            ctx,
            uid,
            `商品「${products[0].name}」已移到分类「${cats[0].name}」。`
          );
        }
      }
    } catch {
      await send(ctx, uid, "格式：/setcategory 商品ID|分类ID（分类ID填0表示移到其他）");
    }
  } else if (text.startsWith("/addproduct ") && isAdmin) {
    try {
      await ensureCategorySchema(ctx);
      const parts = text.slice(12).split("|");
      let categoryId = null;
      let name, price, desc;
      if (parts.length >= 4 && /^\d+$/.test(parts[0].trim())) {
        categoryId = Number(parts[0].trim());
        [name, price, desc] = [parts[1], parts[2], parts.slice(3).join("|")];
      } else {
        [name, price, desc] = [parts[0], parts[1], parts.slice(2).join("|")];
      }
      if (!name || price === undefined || !desc) throw new Error();
      let categoryName = "其他";
      if (categoryId !== null && categoryId > 0) {
        const cats = await ctx.sql.query(
          "SELECT name FROM categories WHERE id = $1",
          [categoryId]
        );
        if (!cats.length) {
          await send(ctx, uid, "分类ID不存在，先用 /addcategory 分类名 新建，或发 /admin 查看已有分类。");
          return new Response("OK");
        }
        categoryName = cats[0].name;
      }
      const rows = await ctx.sql.query(
        "INSERT INTO products(name, price, description, category_id) VALUES ($1, $2, $3, $4) RETURNING id",
        [name.trim(), moneyStr(price), desc.trim(), categoryId || null]
      );
      await send(
        ctx,
        uid,
        `商品添加成功！\n商品ID：${rows[0].id}（分类：${categoryName}）\n给这个商品加卡密：/addstock ${rows[0].id}|卡密1,卡密2`
      );
    } catch {
      await send(
        ctx,
        uid,
        "格式：/addproduct 分类ID|商品名|价格|介绍\n（不填分类ID也可以：/addproduct 商品名|价格|介绍，会归到其他）"
      );
    }
  } else if (text.startsWith("/addstock ") && isAdmin) {
    try {
      const [productId, codes] = text.slice(10).split("|");
      if (!codes) throw new Error();
      const products = await ctx.sql.query(
        "SELECT name FROM products WHERE id = $1",
        [Number(productId)]
      );
      if (!products.length) {
        await send(ctx, uid, "商品ID不存在，先发 /admin 查看商品ID。");
      } else {
        let count = 0;
        for (const raw of codes.split(",")) {
          const code = raw.trim();
          if (code) {
            await ctx.sql.query(
              "INSERT INTO stock(product_id, code) VALUES ($1, $2)",
              [Number(productId), code]
            );
            count++;
          }
        }
        await send(
          ctx,
          uid,
          `卡密添加成功！已给商品「${products[0].name}」添加 ${count} 个卡密。`
        );
      }
    } catch {
      await send(ctx, uid, "格式：/addstock 商品ID|卡密1,卡密2");
    }
  } else if (text.startsWith("/delproduct ") && isAdmin) {
    try {
      const productId = Number(text.split(/\s+/)[1]);
      if (!Number.isInteger(productId)) throw new Error();
      const rows = await ctx.sql.query(
        "SELECT name FROM products WHERE id = $1",
        [productId]
      );
      if (!rows.length) {
        await send(ctx, uid, "商品不存在。");
      } else {
        await ctx.sql.query("DELETE FROM stock WHERE product_id = $1", [productId]);
        await ctx.sql.query("DELETE FROM products WHERE id = $1", [productId]);
        await send(ctx, uid, `商品「${rows[0].name}」及其库存已删除。`);
      }
    } catch {
      await send(ctx, uid, "格式：/delproduct 商品ID");
    }
  } else if (text.startsWith("/paid ") && isAdmin) {
    try {
      const orderId = Number(text.split(/\s+/)[1]);
      const outcome = await deliverOrder(ctx, orderId);
      if (outcome.result === "delivered") {
        await notifyDelivery(ctx, orderId, outcome.userId, outcome.code);
      } else if (outcome.result === "already_delivered") {
        await send(ctx, uid, "订单已经处理。");
      } else if (outcome.result === "no_stock") {
        await send(ctx, uid, "库存不足，无法发货。");
      } else {
        await send(ctx, uid, "订单不存在或已经处理。");
      }
    } catch {
      await send(ctx, uid, "处理失败，请检查订单。");
    }
  } else if (text.startsWith("/resend ") && isAdmin) {
    try {
      const orderId = Number(text.split(/\s+/)[1]);
      const rows = await ctx.sql.query(
        "SELECT user_id, status, delivered_code FROM orders WHERE id = $1",
        [orderId]
      );
      const order = rows[0];
      if (order && order.status === "paid" && order.delivered_code) {
        const ok = await send(ctx, order.user_id, `你的卡密：\n${order.delivered_code}`);
        await send(ctx, uid, ok
          ? `订单 ${orderId} 的卡密已重发。`
          : "重发失败，请检查机器人状态。");
      } else {
        await send(ctx, uid, "订单不存在、未付款或没有已分配卡密。");
      }
    } catch {
      await send(ctx, uid, "格式：/resend 订单号");
    }
  } else if (text === "/orders" && isAdmin) {
    const rows = await ctx.sql.query(
      `SELECT id, user_id, product_id, status, amount, pay_type, out_trade_no
       FROM orders ORDER BY id DESC LIMIT 20`
    );
    await send(
      ctx,
      uid,
      rows.length
        ? "最近订单：\n" + rows
            .map((r) => `(${r.id}, ${r.user_id}, ${r.product_id}, ${r.status}, ${r.amount}, ${r.pay_type}, ${r.out_trade_no})`)
            .join("\n")
        : "暂无订单。"
    );
  } else if (text === "/admin" && isAdmin) {
    await ensureCategorySchema(ctx);
    const cats = await ctx.sql.query(
      "SELECT id, name FROM categories ORDER BY id"
    );
    const catList = cats.length
      ? cats.map((c) => `分类ID ${c.id}：${c.name}`).join("\n")
      : "暂时没有分类（用 /addcategory 分类名 新建）。";
    const rows = await ctx.sql.query(
      `SELECT p.id, p.name, p.price, c.name AS category_name,
              (SELECT COUNT(*)::int FROM stock s WHERE s.product_id = p.id) AS stock_count
       FROM products p LEFT JOIN categories c ON c.id = p.category_id
       ORDER BY p.id`
    );
    const list = rows.length
      ? rows
          .map(
            (p) =>
              `ID ${p.id}：${p.name}（${p.price} 元，库存 ${p.stock_count}，分类：${p.category_name || "其他"}）`
          )
          .join("\n")
      : "暂时没有商品。";
    await send(
      ctx,
      uid,
      "👨‍💻 管理员后台\n\n分类列表：\n" +
        catList +
        "\n\n商品列表：\n" +
        list +
        "\n\n/addcategory 分类名 新建分类\n" +
        "/addproduct 分类ID|商品名|价格|介绍 添加商品\n" +
        "/setcategory 商品ID|分类ID 移动商品分类（0=其他）\n" +
        "/delcategory 分类ID 删除分类（商品移到其他）\n" +
        "/addstock 商品ID|卡密1,卡密2 给商品加卡密\n" +
        "/orders 查看最近订单\n" +
        "/paid 订单号 手动确认并发货\n" +
        "/resend 订单号 重发卡密\n" +
        "/delproduct 商品ID 删除商品及库存"
    );
  } else if (text.startsWith("/checkpay ")) {
    const orderId = Number(text.split(/\s+/)[1]);
    if (Number.isInteger(orderId)) {
      await handleCheckPay(ctx, uid, orderId);
    } else {
      await send(ctx, uid, "格式：/checkpay 订单号");
    }
  } else if (text.startsWith("/checkdebug ") && isAdmin) {
    // Admin-only: show JUEA's raw order-query response (never the key).
    try {
      const orderId = Number(text.split(/\s+/)[1]);
      const rows = await ctx.sql.query(
        "SELECT out_trade_no FROM orders WHERE id = $1",
        [orderId]
      );
      if (!rows.length || !rows[0].out_trade_no) {
        await send(ctx, uid, "订单不存在或没有商户订单号。");
      } else {
        const result = await queryEpayOrder(ctx, rows[0].out_trade_no);
        delete result.key;
        await send(
          ctx,
          uid,
          "查单返回：\n" + JSON.stringify(result).slice(0, 1500)
        );
      }
    } catch (err) {
      await send(ctx, uid, `查单调试失败：${err.message}`);
    }
  } else if (text === "/help") {
    await send(ctx, uid, "/start 查看商品\n/products 商品列表\n/help 帮助");
  } else {
    await send(ctx, uid, "发送 /start 查看商品菜单。");
  }
  return new Response("OK");
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(checkPendingOrders(makeContext(env, null)));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    const ctx = makeContext(env, request);

    if (url.pathname === "/") {
      return new Response("Telegram Bot Running!");
    }
    if (url.pathname === "/return") {
      // Landing page only; delivery is triggered by verified /notify.
      return new Response(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\">" +
          "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">" +
          "<title>支付结果确认中</title></head><body>" +
          "<h1>支付结果确认中</h1><p>请返回 Telegram 查看订单和卡密。</p>" +
          "</body></html>",
        { headers: { "Content-Type": "text/html; charset=utf-8" } }
      );
    }
    if (url.pathname === "/notify") {
      return handleNotify(ctx, request);
    }
    if (url.pathname === "/webhook" && request.method === "POST") {
      return handleWebhook(ctx, request);
    }
    if (url.pathname === "/setup") {
      // One-time: point the Telegram webhook at this Worker.
      // Usage: /setup?secret=<WEBHOOK_SECRET>
      if (url.searchParams.get("secret") !== ctx.secret) {
        return new Response("Forbidden", { status: 403 });
      }
      const res = await fetch(
        `https://api.telegram.org/bot${ctx.token}/setWebhook`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url: `${ctx.baseUrl}/webhook`,
            secret_token: ctx.secret,
          }),
        }
      );
      const body = await res.text();
      return new Response(`setWebhook: ${body}`, {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not Found", { status: 404 });
  },
};
