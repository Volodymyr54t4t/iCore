import { Router } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { pool } from "../db/pool.js";
import { requireAdmin } from "../middleware/auth.js";
import { asyncHandler } from "../utils/async.js";
import { logActivity } from "../services/activity.js";
import { notifySubscribers, sendNewsletterMessage } from "../services/newsletter.js";
import { isSmtpConfigured } from "../services/contactMail.js";
import { reserveJabkoImport, jabkoImportSettings } from "../services/jabkoImport.js";
import { getWeeklyJabkoJob } from "../services/weeklyJabkoSync.js";
import { aiConfig, cleanTelegramPost, recordAiOperation, safeOpenAIError, selectAndDraftProducts, shopProductUrl, testOpenAI } from "../services/openaiService.js";
import { generateDailyBatchNow } from "../services/telegramPostScheduler.js";
import { deleteReservation, listReservations, updateReservation } from "../services/reservations.js";

export const adminRouter = Router();
let jabkoJob = null;

function customAiModelPrices() {
  const input = process.env.OPENAI_INPUT_PRICE_PER_MILLION?.trim();
  const output = process.env.OPENAI_OUTPUT_PRICE_PER_MILLION?.trim();
  return input && output && Number.isFinite(Number(input)) && Number.isFinite(Number(output))
    ? [Number(input), Number(output)] : null;
}

adminRouter.get("/ai", requireAdmin, asyncHandler(async (_req, res) => {
  const [{ rows: totals }, { rows: latest }, { rows: logs }] = await Promise.all([
    pool.query(`SELECT COUNT(*) FILTER(WHERE status='success')::int AS requests,
      COALESCE(SUM(processed_products) FILTER(WHERE status='success'),0)::int AS products,
      COALESCE(SUM(input_tokens),0)::bigint AS input_tokens, COALESCE(SUM(output_tokens),0)::bigint AS output_tokens,
      COALESCE(SUM(total_tokens),0)::bigint AS total_tokens FROM ai_operation_logs`),
    pool.query("SELECT operation,created_at,status,error,model,input_tokens,output_tokens,total_tokens FROM ai_operation_logs ORDER BY id DESC LIMIT 1"),
    pool.query("SELECT id,operation,processed_products,model,input_tokens,output_tokens,total_tokens,status,error,created_at FROM ai_operation_logs ORDER BY id DESC LIMIT 30"),
  ]);
  const { rows: posts } = await pool.query("SELECT COUNT(*)::int AS count FROM scheduled_telegram_posts");
  const [{ rows: scheduled }, { rows: batches }] = await Promise.all([
    pool.query(`SELECT s.id,s.batch_date,s.product_name,s.telegram_text,s.status,s.scheduled_at,s.sent_at,s.error
      FROM scheduled_telegram_posts s
      ORDER BY s.scheduled_at DESC LIMIT 40`),
    pool.query("SELECT batch_date,status,error,created_at FROM ai_daily_batches ORDER BY batch_date DESC LIMIT 7"),
  ]);
  const { rows: usageByModel } = await pool.query("SELECT model,SUM(input_tokens) AS input,SUM(output_tokens) AS output FROM ai_operation_logs GROUP BY model");
  const budgetUsd = Math.max(0.1, Number(process.env.OPENAI_BUDGET_USD) || 4.5);
  const estimatedSpend = usageByModel.reduce((total, row) => {
    const prices = String(row.model).includes("gpt-4.1-mini") ? [0.4, 1.6] : String(row.model).includes("gpt-4o-mini") ? [0.15, 0.6] : customAiModelPrices();
    return total + (prices ? Number(row.input) * prices[0] / 1_000_000 + Number(row.output) * prices[1] / 1_000_000 : budgetUsd);
  }, 0);
  const telegramChatLink = /^https:\/\/t\.me\/[A-Za-z0-9_+/-]+$/.test(process.env.TELEGRAM_CHAT_LINK || "") ? process.env.TELEGRAM_CHAT_LINK : "";
  res.json({ ...aiConfig(), systemPrompt: undefined, telegramChatLink, totals: totals[0], generatedPosts: posts[0].count, latest: latest[0] || null, logs, scheduled, batches, estimatedSpend, budgetUsd });
}));

adminRouter.post("/ai/generate-daily", requireAdmin, asyncHandler(async (_req, res) => {
  const result = await generateDailyBatchNow();
  if (result.status !== "ready") return res.status(409).json({ error: result.error || `Пакет постів має статус «${result.status}».` });
  res.json({ ok: true, batchDate: result.batchDate, message: `10 постів підготовлено на ${result.batchDate}.` });
}));

adminRouter.post("/ai/test", requireAdmin, asyncHandler(async (_req, res) => {
  try {
    const result = await testOpenAI();
    await recordAiOperation({ operation: "connection_test", model: result.model, usage: result.usage, status: "success" });
    res.json({ ok: true, message: "OpenAI API підключено успішно.", model: result.model });
  } catch (error) {
    const message = safeOpenAIError(error);
    await recordAiOperation({ operation: "connection_test", status: "failed", error: message });
    res.status(502).json({ error: message });
  }
}));

adminRouter.post("/ai/publish", requireAdmin, asyncHandler(async (_req, res) => {
  const { rows: products } = await pool.query(`SELECT p.id,p.name,p.tagline,p.description,p.price,p.old_price,p.color,p.storage,
      p.stock,p.source_available,p.slug,p.specifications,c.name AS category_name,
      EXISTS(SELECT 1 FROM telegram_product_posts t WHERE t.product_id=p.id) AS previously_published
    FROM products p JOIN categories c ON c.id=p.category_id
    WHERE p.is_active=TRUE AND p.price>0 AND (CASE WHEN p.source='jabko' THEN p.source_available ELSE p.stock>0 END)
      AND NOT EXISTS(SELECT 1 FROM telegram_product_posts t WHERE t.product_id=p.id)
    ORDER BY p.featured DESC,p.updated_at DESC LIMIT 50`);
  if (!products.length) return res.status(409).json({ error: "Немає доступних неопублікованих товарів для AI-аналізу." });
  if (!process.env.TELEGRAM_BOT_TOKEN || !process.env.TELEGRAM_CHAT_ID) return res.status(503).json({ error: "Налаштуйте TELEGRAM_BOT_TOKEN і TELEGRAM_CHAT_ID у .env." });
  const normalized = products.map((p) => ({ ...p, available: true, url: shopProductUrl(p) }));
  let op;
  try {
    const draft = await selectAndDraftProducts(normalized);
    op = await recordAiOperation({ operation: "select_and_generate", processed: draft.processed, model: draft.model, usage: draft.usage, status: "success" });
    const sent = [];
    for (const item of draft.selected) {
      const product = normalized.find((p) => p.id === item.id);
      const telegramText = cleanTelegramPost(item.telegram_text, shopProductUrl(product));
      const tg = await fetch(`https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: process.env.TELEGRAM_CHAT_ID, text: telegramText, disable_web_page_preview: false }), signal: AbortSignal.timeout(20000),
      });
      const result = await tg.json().catch(() => ({}));
      if (!tg.ok || !result.ok) throw new Error("Telegram не прийняв повідомлення");
      await pool.query("INSERT INTO telegram_product_posts(product_id,ai_log_id,telegram_text,telegram_message_id) VALUES($1,$2,$3,$4)", [item.id, op.id, telegramText, result.result?.message_id || null]);
      sent.push({ id: item.id, name: product.name });
    }
    res.json({ ok: true, processed: draft.processed, sent, selected: draft.selected.length });
  } catch (error) {
    const message = safeOpenAIError(error);
    await recordAiOperation({ operation: "select_and_generate", processed: products.length, status: "failed", error: message }).catch(() => {});
    res.status(502).json({ error: message });
  }
}));

async function audit(req, action, entityType, entityId = null, details = {}) {
  // A non-critical audit failure must never prevent a business operation such as
  // changing an order status from being saved.
  try {
    await logActivity({
      actorType: "admin",
      actorId: req.admin?.id,
      actorName: req.admin?.name || req.admin?.email || "Адміністратор",
      action,
      entityType,
      entityId,
      details,
    });
  } catch (error) {
    console.error("Не вдалося записати дію адміністратора:", error.message);
  }
}

function cookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    maxAge: 7 * 24 * 60 * 60 * 1000,
  };
}

function mapProduct(row) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    tagline: row.tagline,
    description: row.description,
    price: row.price,
    oldPrice: row.old_price,
    color: row.color,
    storage: row.storage,
    stock: row.stock,
    imageUrl: row.image_url,
    featured: row.featured,
    categoryId: row.category_id,
    categoryName: row.category_name,
    categorySlug: row.category_slug,
    isActive: row.is_active !== false,
    source: row.source || "manual",
    sourceAvailable: row.source === "jabko" ? row.source_available : row.stock > 0,
    sourcePrice: row.source_price,
    costPrice: row.cost_price ?? row.source_price,
    markupPercent: row.markup_percent,
  };
}

adminRouter.post("/login", asyncHandler(async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: "Вкажіть email і пароль" });
  }

  const { rows } = await pool.query("SELECT * FROM admins WHERE email = $1", [email.toLowerCase().trim()]);
  const admin = rows[0];
  if (!admin || !(await bcrypt.compare(password, admin.password_hash))) {
    return res.status(401).json({ error: "Невірний логін або пароль" });
  }

  const token = jwt.sign(
    { id: admin.id, email: admin.email, name: admin.name },
    process.env.JWT_SECRET || "icore-dev-secret-change-in-production",
    { expiresIn: "7d" }
  );
  res.cookie("token", token, cookieOptions());
  res.json({ name: admin.name, email: admin.email });
}));

adminRouter.post("/logout", (_req, res) => {
  res.clearCookie("token");
  res.json({ ok: true });
});

adminRouter.get("/me", requireAdmin, (req, res) => {
  res.json(req.admin);
});

adminRouter.get("/jabko-import", requireAdmin, asyncHandler(async (_req, res) => {
  const [{ rows: runs }, { rows: flags }] = await Promise.all([
    pool.query("SELECT id,status,trigger_type,stats,started_at,finished_at FROM catalog_import_runs WHERE source='jabko' ORDER BY id DESC LIMIT 50"),
    pool.query("SELECT value FROM system_flags WHERE key='jabko_auto_last_success_at'"),
  ]);
  const latest = runs[0] || null;
  const automaticAnchor = flags[0]?.value || "";
  const databaseJob = latest && !latest.finished_at && ["collecting", "product-pages", "database"].includes(latest.status)
    ? { id: latest.id, status: latest.status, phase: latest.status, stats: latest.stats, startedAt: latest.started_at }
    : null;
  const localJobs = [jabkoJob, getWeeklyJabkoJob()];
  const activeJob = localJobs.find((job) => job && ["collecting", "product-pages", "database"].includes(job.status)) || databaseJob;
  res.json({ active: activeJob || null, lastRun: latest, runs, automaticAnchor, nextAutomaticAt: automaticAnchor ? new Date(new Date(automaticAnchor).getTime() + 7 * 24 * 60 * 60 * 1000).toISOString() : null, settings: await jabkoImportSettings() });
}));

adminRouter.post("/jabko-import", requireAdmin, asyncHandler(async (req, res) => {
  const reservation = reserveJabkoImport();
  if (!reservation) return res.status(409).json({ error: "Імпорт уже виконується" });
  if (jabkoJob && ["collecting", "product-pages", "database"].includes(jabkoJob.status)) {
    reservation.release();
    return res.status(409).json({ error: "Імпорт уже виконується" });
  }
  const test = req.body?.test === true;
  const testSampleSize = test ? (await jabkoImportSettings()).testSampleSize : 0;
  let rows;
  try {
    ({ rows } = await pool.query(`INSERT INTO catalog_import_runs (source,trigger_type,status,stats) VALUES ('jabko','manual',$1,'{}'::jsonb) RETURNING id,started_at`, [test ? "testing" : "collecting"]));
  } catch (error) {
    reservation.release();
    throw error;
  }
  const run = rows[0];
  jabkoJob = { id: run.id, status: test ? "testing" : "collecting", phase: "collecting", current: 0, total: 0, stats: {}, startedAt: run.started_at, error: "" };
  res.status(202).json({ id: run.id, status: jabkoJob.status });
  reservation.run({
    dryRun: test,
    limit: testSampleSize,
    onProgress: (progress) => { jabkoJob = { ...jabkoJob, status: progress.phase, ...progress }; },
  }).then(async (stats) => {
    const status = test ? "tested" : "completed";
    await pool.query("UPDATE catalog_import_runs SET status=$1,stats=$2::jsonb,finished_at=NOW() WHERE id=$3", [status, JSON.stringify(stats), run.id]);
    jabkoJob = { ...jabkoJob, status, phase: status, stats, finishedAt: new Date().toISOString() };
  }).catch(async (error) => {
    console.error("Імпорт Ябко:", error);
    await pool.query("UPDATE catalog_import_runs SET status='failed',stats=$1::jsonb,finished_at=NOW() WHERE id=$2", [JSON.stringify({ ...(jabkoJob?.stats || {}), error: error.message }), run.id]).catch(() => {});
    jabkoJob = { ...jabkoJob, status: "failed", phase: "failed", error: error.message, finishedAt: new Date().toISOString() };
  });
}));

adminRouter.get("/reviews", requireAdmin, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(`SELECT r.*, p.name AS product_name FROM product_reviews r
    JOIN products p ON p.id=r.product_id ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.created_at DESC`);
  res.json(rows);
}));

adminRouter.patch("/reviews/:id", requireAdmin, asyncHandler(async (req, res) => {
  const { status } = req.body || {};
  if (!["published", "rejected", "pending"].includes(status)) return res.status(400).json({ error: "Некоректний статус відгуку" });
  const { rows } = await pool.query("UPDATE product_reviews SET status=$1 WHERE id=$2 RETURNING id, status", [status, req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "Відгук не знайдено" });
  await audit(req, `Змінив статус відгуку на ${status}`, "product_review", rows[0].id);
  res.json(rows[0]);
}));

adminRouter.delete("/reviews/:id", requireAdmin, asyncHandler(async (req, res) => {
  const { rowCount } = await pool.query("DELETE FROM product_reviews WHERE id=$1", [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: "Відгук не знайдено" });
  await audit(req, "Видалив відгук", "product_review", Number(req.params.id));
  res.json({ ok: true });
}));

adminRouter.get("/stats", requireAdmin, asyncHandler(async (_req, res) => {
  const [{ rows: products }, { rows: orders }, { rows: revenue }, { rows: customers }, { rows: lowStock }, { rows: recent }, { rows: chart }, { rows: statuses }, { rows: activity }] = await Promise.all([
    pool.query("SELECT COUNT(*)::int AS count FROM products"),
    pool.query("SELECT COUNT(*)::int AS count FROM orders"),
    pool.query("SELECT COALESCE(SUM(total),0)::int AS sum FROM orders WHERE payment_status = 'confirmed' AND status <> 'cancelled'"),
    pool.query("SELECT COUNT(*)::int AS count FROM customers"),
    pool.query("SELECT COUNT(*)::int AS count FROM products WHERE stock <= 5 AND source <> 'jabko' AND is_active=TRUE"),
    pool.query("SELECT id, customer_name, total, status, created_at FROM orders ORDER BY id DESC LIMIT 5"),
    pool.query(`SELECT TO_CHAR(day, 'DD Mon') AS label, COALESCE(SUM(total),0)::int AS total
      FROM generate_series(CURRENT_DATE - INTERVAL '6 days', CURRENT_DATE, INTERVAL '1 day') day
      LEFT JOIN orders o ON o.created_at >= day AND o.created_at < day + INTERVAL '1 day' AND o.status <> 'cancelled' AND o.payment_status = 'confirmed'
      GROUP BY day ORDER BY day`),
    pool.query("SELECT status, COUNT(*)::int AS count FROM orders GROUP BY status"),
    pool.query("SELECT * FROM activity_log ORDER BY id DESC LIMIT 7"),
  ]);

  res.json({
    products: products[0].count,
    orders: orders[0].count,
    revenue: revenue[0].sum,
    customers: customers[0].count,
    lowStock: lowStock[0].count,
    recentOrders: recent,
    chart,
    statuses,
    activity,
  });
}));

adminRouter.get("/activity", requireAdmin, asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 80, 1), 200);
  const { rows } = await pool.query("SELECT * FROM activity_log ORDER BY id DESC LIMIT $1", [limit]);
  res.json(rows);
}));

adminRouter.get("/newsletter-subscribers", requireAdmin, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(`SELECT id, email, is_active, created_at, unsubscribed_at
    FROM newsletter_subscribers ORDER BY is_active DESC, created_at DESC`);
  res.json(rows);
}));

adminRouter.get("/content", requireAdmin, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query("SELECT * FROM site_content ORDER BY path, id");
  res.json(rows);
}));

adminRouter.post("/content", requireAdmin, asyncHandler(async (req, res) => {
  const { path, selector, property, value, label = "" } = req.body || {};
  if (typeof path !== "string" || !/^\/[a-z0-9._/-]*$/i.test(path) || path.length > 120) return res.status(400).json({ error: "Вкажіть коректний шлях сторінки" });
  if (typeof selector !== "string" || !selector.trim() || selector.length > 300) return res.status(400).json({ error: "Вкажіть елемент сторінки" });
  if (!["text", "image", "link", "background"].includes(property)) return res.status(400).json({ error: "Оберіть тип вмісту" });
  if (typeof value !== "string" || !value.trim() || value.length > 10000) return res.status(400).json({ error: "Вкажіть значення для блоку" });
  if (property !== "text" && !/^(https?:\/\/|\/)/.test(value.trim())) return res.status(400).json({ error: "Для посилання або зображення використайте URL чи шлях від /" });
  try {
    const { rows } = await pool.query(`INSERT INTO site_content (path, selector, property, value, label)
      VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (path, selector, property) DO UPDATE SET value=EXCLUDED.value, label=EXCLUDED.label, updated_at=NOW()
      RETURNING *`, [path, selector.trim(), property, value.trim(), String(label).trim().slice(0, 160)]);
    await audit(req, "Оновив вміст сайту", "site_content", rows[0].id, { path, label: rows[0].label || selector });
    res.status(201).json(rows[0]);
  } catch (error) {
    res.status(400).json({ error: "Не вдалося зберегти блок. Перевірте селектор." });
  }
}));

adminRouter.delete("/content/:id", requireAdmin, asyncHandler(async (req, res) => {
  const { rowCount } = await pool.query("DELETE FROM site_content WHERE id = $1", [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: "Блок не знайдено" });
  await audit(req, "Скинув вміст сайту", "site_content", Number(req.params.id));
  res.json({ ok: true });
}));

adminRouter.post("/newsletter/send", requireAdmin, asyncHandler(async (req, res) => {
  const { subject, message, audience, subscriberIds } = req.body || {};
  if (typeof subject !== "string" || subject.trim().length < 2 || subject.trim().length > 160) {
    return res.status(400).json({ error: "Тема листа має містити від 2 до 160 символів" });
  }
  if (/[\r\n]/.test(subject)) return res.status(400).json({ error: "Тема листа не може містити переноси рядків" });
  if (typeof message !== "string" || message.trim().length < 2 || message.trim().length > 10000) {
    return res.status(400).json({ error: "Текст листа має містити від 2 до 10 000 символів" });
  }
  if (!["all", "selected"].includes(audience)) {
    return res.status(400).json({ error: "Оберіть отримувачів" });
  }
  if (!isSmtpConfigured()) {
    return res.status(503).json({ error: "Налаштуйте SMTP_USER і SMTP_PASS, щоб надсилати розсилки" });
  }
  const ids = Array.isArray(subscriberIds) ? [...new Set(subscriberIds.map(Number).filter(Number.isInteger))] : [];
  if (audience === "selected" && !ids.length) {
    return res.status(400).json({ error: "Оберіть хоча б одного активного підписника" });
  }
  const query = audience === "all"
    ? { text: "SELECT id, email, unsubscribe_token FROM newsletter_subscribers WHERE is_active = TRUE", values: [] }
    : { text: "SELECT id, email, unsubscribe_token FROM newsletter_subscribers WHERE is_active = TRUE AND id = ANY($1::int[])", values: [ids] };
  const { rows: subscribers } = await pool.query(query);
  if (!subscribers.length) return res.status(400).json({ error: "Немає активних підписників для надсилання" });

  const result = await sendNewsletterMessage({ subject: subject.trim(), message: message.trim(), subscribers });
  await audit(req, "Надіслав розсилку", "newsletter", null, {
    audience,
    requested: subscribers.length,
    sent: result.sent,
    failed: result.failed.length,
    subject: subject.trim(),
  });
  res.json({ requested: subscribers.length, ...result });
}));

adminRouter.get("/categories", requireAdmin, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(`SELECT c.*, COUNT(p.id)::int AS product_count
    FROM categories c LEFT JOIN products p ON p.category_id = c.id
    GROUP BY c.id ORDER BY c.sort_order, c.id`);
  res.json(rows);
}));

adminRouter.post("/categories", requireAdmin, asyncHandler(async (req, res) => {
  const { name, slug, sortOrder = 0 } = req.body || {};
  if (!name?.trim() || !slug?.trim()) return res.status(400).json({ error: "Вкажіть назву та slug категорії" });
  try {
    const { rows } = await pool.query("INSERT INTO categories (name, slug, sort_order) VALUES ($1,$2,$3) RETURNING *", [name.trim(), slug.trim(), Number(sortOrder) || 0]);
    await audit(req, "Створив категорію", "category", rows[0].id, { name: rows[0].name });
    res.status(201).json(rows[0]);
  } catch (error) {
    res.status(error.code === "23505" ? 409 : 400).json({ error: error.code === "23505" ? "Slug уже зайнятий" : "Не вдалося створити категорію" });
  }
}));

adminRouter.put("/categories/:id", requireAdmin, asyncHandler(async (req, res) => {
  const { name, slug, sortOrder = 0 } = req.body || {};
  if (!name?.trim() || !slug?.trim()) return res.status(400).json({ error: "Вкажіть назву та slug категорії" });
  try {
    const { rows } = await pool.query("UPDATE categories SET name=$1, slug=$2, sort_order=$3 WHERE id=$4 RETURNING *", [name.trim(), slug.trim(), Number(sortOrder) || 0, req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: "Категорію не знайдено" });
    await audit(req, "Оновив категорію", "category", rows[0].id, { name: rows[0].name });
    res.json(rows[0]);
  } catch (error) {
    res.status(error.code === "23505" ? 409 : 400).json({ error: error.code === "23505" ? "Slug уже зайнятий" : "Не вдалося оновити категорію" });
  }
}));

adminRouter.delete("/categories/:id", requireAdmin, asyncHandler(async (req, res) => {
  try {
    const { rowCount } = await pool.query("DELETE FROM categories WHERE id = $1", [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: "Категорію не знайдено" });
    await audit(req, "Видалив категорію", "category", Number(req.params.id));
    res.json({ ok: true });
  } catch (error) {
    res.status(409).json({ error: "Спершу перенесіть або видаліть товари з цієї категорії" });
  }
}));

adminRouter.get("/customers", requireAdmin, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(`SELECT c.id, c.name, c.email, c.phone, c.city, c.address, c.created_at, c.updated_at,
    COUNT(o.id)::int AS orders_count, COALESCE(SUM(o.total) FILTER (WHERE o.status <> 'cancelled'),0)::int AS total_spent,
    MAX(o.created_at) AS last_order_at
    FROM customers c LEFT JOIN orders o ON o.customer_id = c.id
    GROUP BY c.id ORDER BY c.created_at DESC`);
  res.json(rows);
}));

adminRouter.put("/customers/:id", requireAdmin, asyncHandler(async (req, res) => {
  const { name, phone = "", city = "", address = "" } = req.body || {};
  if (!name?.trim()) return res.status(400).json({ error: "Вкажіть імʼя клієнта" });
  const { rows } = await pool.query("UPDATE customers SET name=$1, phone=$2, city=$3, address=$4, updated_at=NOW() WHERE id=$5 RETURNING id,name,email,phone,city,address,created_at,updated_at", [name.trim(), phone.trim(), city.trim(), address.trim(), req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "Клієнта не знайдено" });
  await audit(req, "Оновив профіль клієнта", "customer", rows[0].id, { name: rows[0].name });
  res.json(rows[0]);
}));

adminRouter.delete("/customers/:id", requireAdmin, asyncHandler(async (req, res) => {
  const { rowCount } = await pool.query("DELETE FROM customers WHERE id = $1", [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: "Клієнта не знайдено" });
  await audit(req, "Видалив клієнта", "customer", Number(req.params.id));
  res.json({ ok: true });
}));

adminRouter.get("/products", requireAdmin, asyncHandler(async (_req, res) => {
  const { rows } = await pool.query(
    `SELECT p.*, c.name AS category_name, c.slug AS category_slug
     FROM products p JOIN categories c ON c.id = p.category_id
     ORDER BY p.id DESC`
  );
  res.json(rows.map(mapProduct));
}));

adminRouter.post("/products", requireAdmin, asyncHandler(async (req, res) => {
  const body = req.body || {};
  const required = ["categoryId", "slug", "name", "price", "stock"];
  if (required.some((key) => body[key] === undefined || body[key] === "")) {
    return res.status(400).json({ error: "Заповніть обовʼязкові поля товару" });
  }
  if (body.costPrice != null && (!Number.isInteger(Number(body.costPrice)) || Number(body.costPrice) < 0)) return res.status(400).json({ error: "Собівартість має бути цілим невідʼємним числом" });

  try {
    const { rows } = await pool.query(
      `INSERT INTO products
        (category_id, slug, name, tagline, description, price, old_price, color, storage, stock, image_url, featured, cost_price)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [
        body.categoryId,
        String(body.slug).trim(),
        body.name.trim(),
        body.tagline || "",
        body.description || "",
        Number(body.price),
        body.oldPrice ? Number(body.oldPrice) : null,
        body.color || "",
        body.storage || "",
        Number(body.stock),
        body.imageUrl || "",
        Boolean(body.featured),
        body.costPrice === "" || body.costPrice == null ? null : Number(body.costPrice),
      ]
    );
    await audit(req, "Створив товар", "product", rows[0].id, { name: rows[0].name });
    notifySubscribers(rows[0], "new-product").catch((error) => console.error("Newsletter new product:", error.message));
    res.status(201).json(rows[0]);
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ error: "Slug уже зайнятий" });
    res.status(400).json({ error: "Не вдалося зберегти товар" });
  }
}));

adminRouter.put("/products/:id", requireAdmin, asyncHandler(async (req, res) => {
  const body = req.body || {};
  if (body.costPrice != null && (!Number.isInteger(Number(body.costPrice)) || Number(body.costPrice) < 0)) return res.status(400).json({ error: "Собівартість має бути цілим невідʼємним числом" });
  try {
    const { rows: previousRows } = await pool.query("SELECT price FROM products WHERE id = $1", [req.params.id]);
    if (!previousRows[0]) return res.status(404).json({ error: "Товар не знайдено" });
    const previousPrice = previousRows[0].price;
    const { rows } = await pool.query(
      `UPDATE products SET
         category_id = $1, slug = $2, name = $3, tagline = $4, description = $5,
         price = $6, old_price = $7, color = $8, storage = $9, stock = $10,
         image_url = $11, featured = $12, cost_price = $13, updated_at = NOW()
       WHERE id = $14 RETURNING *`,
      [
        body.categoryId,
        String(body.slug).trim(),
        body.name.trim(),
        body.tagline || "",
        body.description || "",
        Number(body.price),
        body.oldPrice ? Number(body.oldPrice) : null,
        body.color || "",
        body.storage || "",
        Number(body.stock),
        body.imageUrl || "",
        Boolean(body.featured),
        body.costPrice === "" || body.costPrice == null ? null : Number(body.costPrice),
        req.params.id,
      ]
    );
    await audit(req, "Оновив товар", "product", rows[0].id, { name: rows[0].name });
    if (Number(rows[0].price) < Number(previousPrice)) {
      notifySubscribers(rows[0], "price-drop", previousPrice).catch((error) => console.error("Newsletter price drop:", error.message));
    }
    res.json(rows[0]);
  } catch (error) {
    if (error.code === "23505") return res.status(409).json({ error: "Slug уже зайнятий" });
    res.status(400).json({ error: "Не вдалося оновити товар" });
  }
}));

adminRouter.delete("/products/:id", requireAdmin, asyncHandler(async (req, res) => {
  const { rowCount } = await pool.query("DELETE FROM products WHERE id = $1", [req.params.id]);
  if (!rowCount) return res.status(404).json({ error: "Товар не знайдено" });
  await audit(req, "Видалив товар", "product", Number(req.params.id));
  res.json({ ok: true });
}));

adminRouter.get("/orders", requireAdmin, asyncHandler(async (_req, res) => {
  const { rows: orders } = await pool.query("SELECT * FROM orders ORDER BY id DESC");
  const { rows: items } = await pool.query("SELECT * FROM order_items ORDER BY id");
  const grouped = Object.fromEntries(orders.map((o) => [o.id, { ...o, items: [] }]));
  for (const item of items) {
    grouped[item.order_id]?.items.push(item);
  }
  res.json(Object.values(grouped));
}));

adminRouter.get("/reservations", requireAdmin, asyncHandler(async (_req, res) => {
  res.json(await listReservations());
}));

adminRouter.patch("/reservations/:id", requireAdmin, asyncHandler(async (req, res) => {
  try {
    const reservation = await updateReservation(req.params.id, req.body || {}, req.admin?.name || req.admin?.email);
    res.json(reservation);
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message || "Не вдалося оновити бронювання" });
  }
}));

adminRouter.delete("/reservations/:id", requireAdmin, asyncHandler(async (req, res) => {
  try {
    await deleteReservation(req.params.id, req.admin?.name || req.admin?.email);
    res.json({ ok: true });
  } catch (error) {
    res.status(error.status || 400).json({ error: error.message || "Не вдалося видалити бронювання" });
  }
}));

adminRouter.patch("/orders/:id", requireAdmin, asyncHandler(async (req, res) => {
  const allowed = ["new", "processing", "shipped", "done", "cancelled"];
  const { status } = req.body || {};
  if (!allowed.includes(status)) {
    return res.status(400).json({ error: "Невідомий статус" });
  }
  const { rows } = await pool.query(`UPDATE orders SET status = $1,
    confirmed_at = CASE WHEN status = 'new' AND $1 = 'processing' THEN NOW() ELSE confirmed_at END,
    payment_status = CASE WHEN $1 = 'processing' AND payment_status = 'awaiting_confirmation' THEN 'awaiting_payment' ELSE payment_status END
    WHERE id = $2 RETURNING *`, [status, req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "Замовлення не знайдено" });
  await audit(req, "Змінив статус замовлення", "order", rows[0].id, { status });
  res.json({ ...rows[0], status });
}));

adminRouter.patch("/orders/:id/payment", requireAdmin, asyncHandler(async (req, res) => {
  const { status } = req.body || {};
  if (!["awaiting_payment", "confirmed", "rejected", "refunded"].includes(status)) {
    return res.status(400).json({ error: "Невідомий статус оплати" });
  }
  const { rows } = await pool.query(`UPDATE orders SET payment_status = $1,
    payment_confirmed_at = CASE WHEN $1 = 'confirmed' THEN NOW() ELSE NULL END
    WHERE id = $2 AND status <> 'new' AND (status <> 'cancelled' OR $1 = 'refunded') RETURNING *`, [status, req.params.id]);
  if (!rows[0]) return res.status(404).json({ error: "Замовлення не знайдено або його ще не підтвердив менеджер" });
  await audit(req, status === "confirmed" ? "Підтвердив оплату замовлення" : "Змінив статус оплати замовлення", "order", rows[0].id, { paymentStatus: status });
  res.json(rows[0]);
}));

adminRouter.delete("/orders/:id", requireAdmin, asyncHandler(async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [req.params.id]);
    if (!rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Замовлення не знайдено" });
    }

    const { rows: items } = await client.query(
      "SELECT product_id, quantity FROM order_items WHERE order_id = $1",
      [req.params.id]
    );
    for (const item of items) {
      if (!item.product_id) continue;
      await client.query(
        "UPDATE products SET stock = stock + $1, updated_at = NOW() WHERE id = $2",
        [item.quantity, item.product_id]
      );
    }

    await client.query("DELETE FROM orders WHERE id = $1", [req.params.id]);
    await client.query("COMMIT");
    await audit(req, "Видалив замовлення", "order", Number(req.params.id));
    res.json({ ok: true });
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore */
    }
    res.status(400).json({ error: error.message || "Не вдалося видалити замовлення" });
  } finally {
    client.release();
  }
}));
