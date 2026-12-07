import "dotenv/config";
import { createPool, pool } from "../db/pool.js";
import {
  ukrainianCategoryName,
  ukrainianProductDescription,
  ukrainianProductName,
  ukrainianSpecifications,
  ukrainianText,
} from "../services/productLocalization.js";

const MIGRATION_KEY = "catalog_ukrainian_translation_v1";
const BATCH_SIZE = 200;

function hasRussian(value = "") {
  return /[ыэъё]/i.test(String(value));
}

await createPool();
const client = await pool.connect();
try {
  await client.query("BEGIN");
  await client.query("ALTER TABLE products ADD COLUMN IF NOT EXISTS source_original JSONB");
  const { rows: applied } = await client.query("SELECT value FROM system_flags WHERE key=$1", [MIGRATION_KEY]);
  if (applied[0]?.value === "true") {
    await client.query("ROLLBACK");
    console.log("Україномовне оновлення каталогу вже виконано.");
  } else {
    const { rows } = await client.query(`SELECT p.id,p.source,p.name,p.tagline,p.description,p.color,p.specifications,p.source_original,
        c.slug AS category_slug,c.name AS category_name
      FROM products p JOIN categories c ON c.id=p.category_id
      ORDER BY p.id`);
    const updates = [];
    let backedUp = 0;
    let hiddenSpecValues = 0;
    for (const row of rows) {
      const isImported = row.source === "jabko";
      const originalFields = {
        name: row.name,
        tagline: row.tagline,
        description: row.description,
        color: row.color,
        specifications: row.specifications || {},
      };
      const sourceText = `${row.name} ${row.tagline} ${row.description} ${Object.keys(row.specifications || {}).join(" ")}`;
      const needsTranslation = isImported || hasRussian(sourceText);
      const name = ukrainianProductName(row.name, row.category_slug);
      const color = ukrainianText(row.color || "");
      if (!needsTranslation && name === row.name && color === (row.color || "")) continue;

      const specifications = needsTranslation ? ukrainianSpecifications(row.specifications || {}) : row.specifications || {};
      if (needsTranslation) hiddenSpecValues += Math.max(0, Object.keys(row.specifications || {}).length - Object.keys(specifications).length);
      updates.push({
        id: row.id,
        name,
        tagline: needsTranslation ? ukrainianText(row.tagline || "") : row.tagline || "",
        description: needsTranslation
          ? ukrainianProductDescription({ name: row.name, categorySlug: row.category_slug, specifications: row.specifications || {} })
          : row.description || "",
        color,
        specifications,
        source_original: row.source_original || originalFields,
      });
      if (!row.source_original) backedUp += 1;
    }

    for (let offset = 0; offset < updates.length; offset += BATCH_SIZE) {
      const batch = updates.slice(offset, offset + BATCH_SIZE);
      await client.query(`UPDATE products AS p SET
          name=t.name,
          tagline=t.tagline,
          description=t.description,
          color=t.color,
          specifications=t.specifications,
          source_original=COALESCE(p.source_original,t.source_original),
          updated_at=NOW()
        FROM jsonb_to_recordset($1::jsonb) AS t(
          id INTEGER,name TEXT,tagline TEXT,description TEXT,color TEXT,specifications JSONB,source_original JSONB
        )
        WHERE p.id=t.id`, [JSON.stringify(batch)]);
    }

    const { rows: categories } = await client.query("SELECT id,slug,name FROM categories ORDER BY id");
    let categoriesUpdated = 0;
    for (const category of categories) {
      const name = ukrainianCategoryName(category.slug, category.name);
      if (name !== category.name) {
        await client.query("UPDATE categories SET name=$1 WHERE id=$2", [name, category.id]);
        categoriesUpdated += 1;
      }
    }
    await client.query(`INSERT INTO system_flags(key,value,updated_at) VALUES ($1,'true',NOW())
      ON CONFLICT (key) DO UPDATE SET value='true',updated_at=NOW()`, [MIGRATION_KEY]);
    await client.query("COMMIT");
    console.log(JSON.stringify({ translatedProducts: updates.length, originalsArchived: backedUp, categoriesUpdated, hiddenUntranslatedSpecFields: hiddenSpecValues }, null, 2));
  }
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error("Не вдалося перекласти каталог:", error.message);
  process.exitCode = 1;
} finally {
  client.release?.();
  if (pool.end) await pool.end();
}
