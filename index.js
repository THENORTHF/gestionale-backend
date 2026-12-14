// Entry point per il server Express del gestionale

const express = require("express");
const cors = require("cors");
const db = require("./db");
const PDFDocumentKit = require("pdfkit");
const { PDFDocument } = require("pdf-lib");
const { generateJollyPdf } = require("./services/jollyWorkbook");
const { createCutRecord, createCutsForOrder, prepareCutData } = require("./services/teloCuts");
require("dotenv").config();

const app = express();
app.use(cors());
app.use(express.json());

function parseLegacyDimensions(dimensions) {
  const match = String(dimensions || "").match(/^\s*([0-9]+(?:[.,][0-9]+)?)\s*[xX×]\s*([0-9]+(?:[.,][0-9]+)?)/);
  if (!match) return {};
  return {
    heightCm: Number(match[1].replace(",", ".")),
    widthCm: Number(match[2].replace(",", "."))
  };
}

function createCommandPdf(orders) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const pdf = new PDFDocumentKit({ size: "A4", margin: 40 });
    pdf.on("data", chunk => chunks.push(chunk));
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.on("error", reject);

    const first = orders[0];
    pdf.fontSize(28).font("Helvetica-Bold").text("COMANDA");
    pdf.moveDown(0.25).fontSize(11).font("Helvetica").text(new Date().toLocaleDateString("it-IT"));
    pdf.moveDown().lineWidth(1.5).moveTo(40, pdf.y).lineTo(555, pdf.y).stroke();
    pdf.moveDown().fontSize(20).font("Helvetica-Bold").text(first.customer_name || "");
    pdf.fontSize(11).font("Helvetica")
      .text(`INDIRIZZO: ${first.address || "-"}`)
      .text(`TEL: ${first.phone_number || "-"}`);
    pdf.moveDown();

    for (const order of orders) {
      pdf.fontSize(14).font("Helvetica-Bold")
        .text(`${order.product_type_name || ""}${order.sub_category_name ? ` - ${order.sub_category_name}` : ""}`);
      pdf.fontSize(11).font("Helvetica")
        .text(`Q.tà: ${order.quantity || 1} pz   Misure: ${order.dimensions || ""}   Colore: ${order.color || ""}`);
      const areaInfo = order.pricing_breakdown || {};
      if (Number.isFinite(Number(areaInfo.actualAreaSqm))) {
        pdf.text(`Superficie effettiva: ${Number(areaInfo.actualAreaSqm).toFixed(2)} m²   Fatturabile: ${Number(areaInfo.billableAreaSqm || 0).toFixed(2)} m² (minimo ${Number(areaInfo.minimumAreaSqm || 2).toFixed(2)} m²)`);
      }
      if (order.custom_notes) pdf.text(`Note: ${order.custom_notes}`);
      const selectedOptions = Array.isArray(order.product_options) ? order.product_options : [];
      if (selectedOptions.length) {
        pdf.text(`Opzioni: ${selectedOptions.map(option => `${option.groupName || option.group_name}: ${option.name}`).join(" · ")}`);
      }
      pdf.moveDown(0.6);
    }
    pdf.end();
  });
}

// --- HEALTH CHECK ---
app.get("/", (_req, res) => {
  res.send(`✅ Backend gestionale attivo su porta ${process.env.PORT || 5000}`);
});

// --- SCHEMA ENSURE ---
async function ensureSchema() {
  await db.query(`
    -- CUSTOMERS (anagrafica clienti)
    CREATE TABLE IF NOT EXISTS customers (
      id SERIAL PRIMARY KEY,
      name TEXT UNIQUE NOT NULL,
      phone_number TEXT,
      address TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE INDEX IF NOT EXISTS idx_customers_name_lower
      ON customers (LOWER(name));

    CREATE TABLE IF NOT EXISTS product_types (
      id SERIAL PRIMARY KEY,
      name TEXT UNIQUE NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sub_categories (
      id SERIAL PRIMARY KEY,
      product_type_id INTEGER REFERENCES product_types(id),
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS color_increments (
      id SERIAL PRIMARY KEY,
      color TEXT UNIQUE NOT NULL,
      percent_increment NUMERIC NOT NULL
    );
    CREATE TABLE IF NOT EXISTS price_lists (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER,
      product_type_id INTEGER REFERENCES product_types(id),
      sub_category_id INTEGER REFERENCES sub_categories(id),
      price_mode TEXT NOT NULL DEFAULT 'per_sqm',
      price_per_sqm NUMERIC NOT NULL
    );
    ALTER TABLE price_lists ADD COLUMN IF NOT EXISTS price_mode TEXT NOT NULL DEFAULT 'per_sqm';
    CREATE TABLE IF NOT EXISTS minimum_billables (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE,
      product_type_id INTEGER REFERENCES product_types(id) ON DELETE CASCADE,
      sub_category_id INTEGER REFERENCES sub_categories(id) ON DELETE CASCADE,
      min_area_sqm NUMERIC NOT NULL DEFAULT 2 CHECK (min_area_sqm >= 0),
      CHECK (sub_category_id IS NULL OR product_type_id IS NOT NULL)
    );
    CREATE TABLE IF NOT EXISTS customer_discounts (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      product_type_id INTEGER REFERENCES product_types(id) ON DELETE CASCADE,
      sub_category_id INTEGER REFERENCES sub_categories(id) ON DELETE CASCADE,
      discount_percent NUMERIC NOT NULL DEFAULT 0 CHECK (discount_percent >= 0 AND discount_percent <= 100),
      CHECK (sub_category_id IS NULL OR product_type_id IS NOT NULL)
    );
    CREATE TABLE IF NOT EXISTS product_options (
      id SERIAL PRIMARY KEY,
      product_type_id INTEGER NOT NULL REFERENCES product_types(id) ON DELETE CASCADE,
      sub_category_id INTEGER REFERENCES sub_categories(id) ON DELETE CASCADE,
      group_name TEXT NOT NULL DEFAULT 'Altre opzioni',
      name TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'option',
      selection_mode TEXT NOT NULL DEFAULT 'single',
      price_mode TEXT NOT NULL DEFAULT 'fixed',
      amount NUMERIC NOT NULL DEFAULT 0,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      CHECK (kind IN ('option','color','work')),
      CHECK (selection_mode IN ('single','multiple')),
      CHECK (price_mode IN ('fixed','per_sqm','percent'))
    );
    ALTER TABLE product_options ADD COLUMN IF NOT EXISTS selection_mode TEXT NOT NULL DEFAULT 'single';
    CREATE TABLE IF NOT EXISTS customer_option_prices (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
      product_option_id INTEGER NOT NULL REFERENCES product_options(id) ON DELETE CASCADE,
      price_mode TEXT NOT NULL,
      amount NUMERIC NOT NULL DEFAULT 0,
      UNIQUE(customer_id, product_option_id),
      CHECK (price_mode IN ('fixed','per_sqm','percent'))
    );
    CREATE TABLE IF NOT EXISTS workers (
      id SERIAL PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      access_code TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      customer_id INTEGER REFERENCES customers(id),
      customer_name TEXT NOT NULL,
      product_type_id INTEGER REFERENCES product_types(id),
      sub_category_id INTEGER REFERENCES sub_categories(id),
      quantity INTEGER DEFAULT 1,
      dimensions TEXT NOT NULL,
      color TEXT NOT NULL,
      custom_notes TEXT,
      phone_number TEXT,
      address TEXT,
      barcode TEXT UNIQUE NOT NULL,
      price_total NUMERIC NOT NULL,       -- prezzo calcolato (base)
      status TEXT DEFAULT 'In attesa',
      assigned_worker_id INTEGER REFERENCES workers(id),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS work_statuses (
      id SERIAL PRIMARY KEY,
      product_type_id INTEGER NOT NULL REFERENCES product_types(id),
      sub_category_id INTEGER REFERENCES sub_categories(id),
      status_list TEXT NOT NULL,
      UNIQUE (product_type_id, sub_category_id)
    );

    CREATE TABLE IF NOT EXISTS telo_cuts (
      id SERIAL PRIMARY KEY,
      order_id INTEGER REFERENCES orders(id) ON DELETE SET NULL,
      piece_number INTEGER,
      source_mode TEXT NOT NULL DEFAULT 'manuale',
      processing_mode TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      input_width_mm INTEGER NOT NULL,
      input_height_mm INTEGER NOT NULL,
      cut_width_mm INTEGER NOT NULL,
      cut_height_mm INTEGER NOT NULL,
      telo_type TEXT NOT NULL,
      note TEXT,
      barcode_value TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'nuovo',
      cut_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (order_id, piece_number)
    );
    CREATE INDEX IF NOT EXISTS idx_telo_cuts_status_created
      ON telo_cuts(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_telo_cuts_barcode
      ON telo_cuts(barcode_value);

    -- Vincolo UNIQUE corretto sulle sub-categorie
    ALTER TABLE sub_categories
      DROP CONSTRAINT IF EXISTS sub_categories_name_key;
    DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
          WHERE conname = 'sub_categories_product_type_name_key'
        ) THEN
          ALTER TABLE sub_categories
          ADD CONSTRAINT sub_categories_product_type_name_key
          UNIQUE (product_type_id, name);
        END IF;
      END
    $$;

    -- ✅ NUOVO CAMPO: prezzo manuale opzionale
    ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS manual_price NUMERIC NULL;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS product_options JSONB NOT NULL DEFAULT '[]'::jsonb;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS pricing_breakdown JSONB NOT NULL DEFAULT '{}'::jsonb;

    -- ✅ CUSTOMER_ID opzionale sugli ordini (compatibilità con vecchi dati)
    ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS customer_id INTEGER NULL;

    -- Dimensioni separate in cm. Le colonne restano nullable per gli ordini storici.
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS height_cm NUMERIC NULL;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS width_cm NUMERIC NULL;

    -- Stato visivo di stampa/scarico separato dallo stato di lavorazione.
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS print_processed_at TIMESTAMP NULL;

    -- Migrazione conservativa: deriva "altezza x larghezza" solo dalle stringhe valide.
    UPDATE orders
       SET height_cm = REPLACE((regexp_match(dimensions, '^\\s*([0-9]+(?:[.,][0-9]+)?)\\s*[xX×]\\s*([0-9]+(?:[.,][0-9]+)?)\\s*(?:cm)?\\s*$'))[1], ',', '.')::NUMERIC,
           width_cm  = REPLACE((regexp_match(dimensions, '^\\s*([0-9]+(?:[.,][0-9]+)?)\\s*[xX×]\\s*([0-9]+(?:[.,][0-9]+)?)\\s*(?:cm)?\\s*$'))[2], ',', '.')::NUMERIC
     WHERE (height_cm IS NULL OR width_cm IS NULL)
       AND dimensions ~ '^\\s*[0-9]+(?:[.,][0-9]+)?\\s*[xX×]\\s*[0-9]+(?:[.,][0-9]+)?\\s*(?:cm)?\\s*$';

    -- Mantiene evidenziati anche gli ordini che il vecchio gestionale marcava Scaricato.
    UPDATE orders
       SET print_processed_at = COALESCE(print_processed_at, created_at)
     WHERE status = 'Scaricato' AND print_processed_at IS NULL;
  `);
}


// --- SEEDING DEFAULTS ---
async function seedDefaults() {
  try {
    // Seed product_types
    const types = [
      "Zanzariera",
      "Riparazione Zanzariera",
      "Veneziana",
      "Tapparella",
      "Box Doccia",
      "Tenda a Rullo",
      "Tenda da Sole",
      "TSB"
    ];
    for (const name of types) {
      await db.query(
        `INSERT INTO product_types(name)
           SELECT $1
         WHERE NOT EXISTS (
           SELECT 1 FROM product_types WHERE name=$1
         );`,
        [name]
      );
    }

    // Seed sub_categories
    const subMap = {
      "Zanzariera": ["Molla","Catena","Verticali","Jolly","Telaio Fisso","Battente","A Kit"],
      "TSB": ["Normale","2B","Solo sotto"],
      "Riparazione Zanzariera": ["Molla","Catena"],
      "Veneziana": ["Alluminio","Legno","PVC"],
      "Tapparella": ["PVC","Alluminio","Motorizzata"],
      "Box Doccia": ["A Battente","Scorrevole"],
      "Tenda a Rullo": ["Interna","Esterna"],
      "Tenda da Sole": ["Cassonetto","A Bracci"]
    };
    for (const [typeName, subs] of Object.entries(subMap)) {
      const { rows } = await db.query(
        "SELECT id FROM product_types WHERE name=$1;",
        [typeName]
      );
      if (!rows[0]) continue;
      const typeId = rows[0].id;
      for (const subName of subs) {
        await db.query(
          `INSERT INTO sub_categories(product_type_id, name)
             SELECT $1, $2
           WHERE NOT EXISTS (
             SELECT 1 FROM sub_categories
             WHERE product_type_id=$1 AND name=$2
           );`,
          [typeId, subName]
        );
      }
    }

    // Seed worker di default
    await db.query(
      `INSERT INTO workers(username, access_code)
         SELECT 'admin', 'admin123'
       WHERE NOT EXISTS (
         SELECT 1 FROM workers WHERE username='admin'
       );`
    );

    // Seed color_increments demo
    const colorSeeds = [
      { color: 'Bianco', percent: 0 },
      { color: 'Nero', percent: 5 },
      { color: 'Rosso', percent: 10 }
    ];
    for (const { color, percent } of colorSeeds) {
      await db.query(
        `INSERT INTO color_increments(color, percent_increment)
           SELECT $1, $2
         WHERE NOT EXISTS (
           SELECT 1 FROM color_increments WHERE color=$1
         );`,
        [color, percent]
      );
    }

    // Seed price_lists demo: per customer_id=1, Zanzariera/Molla
    const pl = await db.query(
      `SELECT pt.id AS pt_id, sc.id AS sc_id
         FROM product_types pt
         JOIN sub_categories sc ON sc.product_type_id=pt.id
         WHERE pt.name='Zanzariera' AND sc.name='Molla' LIMIT 1;`
    );
    if (pl.rows[0]) {
      const { pt_id, sc_id } = pl.rows[0];
      await db.query(
        `INSERT INTO price_lists(customer_id, product_type_id, sub_category_id, price_per_sqm)
           SELECT 1, $1, $2, 25.0
         WHERE NOT EXISTS (
           SELECT 1 FROM price_lists
           WHERE customer_id=1 AND product_type_id=$1 AND sub_category_id=$2
         );`,
        [pt_id, sc_id]
      );
    }

  } catch (err) {
    console.error("Errore seeding defaults:", err);
  }
}

// --- START SERVER ---
async function startServer() {
  try {
    await ensureSchema();
  } catch (err) {
    console.error("Errore in ensureSchema (ignoro e continuo):", err);
  }
  try {
    await seedDefaults();
  } catch (err) {
    console.error("Errore in seedDefaults (ignoro e continuo):", err);
  }
  const PORT = process.env.PORT || 5000;
  app.listen(PORT, '0.0.0.0', () =>
    console.log(`Server attivo su http://0.0.0.0:${PORT}`)
  );
}
startServer();

// --- ROUTES ---

// PRODUCT TYPES
app.get("/api/product-types", async (req, res) => {
  try {
    const { rows } = await db.query(
      "SELECT * FROM product_types ORDER BY name;"
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore server product-types" });
  }
});
app.post("/api/product-types", async (req, res) => {
  try {
    const { name } = req.body;
    const { rows } = await db.query(
      "INSERT INTO product_types(name) VALUES($1) RETURNING *;",
      [name]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile creare product-type" });
  }
});


app.delete("/api/product-types/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: "ID non valido" });

  try {
    const [{ rows: subR }, { rows: ordR }, { rows: plR }] = await Promise.all([
      db.query("SELECT COUNT(*)::int AS c FROM sub_categories WHERE product_type_id=$1", [id]),
      db.query("SELECT COUNT(*)::int AS c FROM orders WHERE product_type_id=$1", [id]),
      db.query("SELECT COUNT(*)::int AS c FROM price_lists WHERE product_type_id=$1", [id]),
    ]);

    const subCount = subR[0]?.c || 0;
    const ordCount = ordR[0]?.c || 0;
    const plCount = plR[0]?.c || 0;

    if (subCount > 0 || ordCount > 0 || plCount > 0) {
      return res.status(400).json({
        error: "Impossibile eliminare: tipo usato in sottocategorie, ordini o listini."
      });
    }

    const { rowCount } = await db.query("DELETE FROM product_types WHERE id=$1", [id]);
    if (!rowCount) return res.status(404).json({ error: "Tipo non trovato" });

    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore eliminazione product-type" });
  }
});

// SUB CATEGORIES
app.get("/api/sub-categories", async (req, res) => {
  try {
    const { productTypeId } = req.query;
    const { rows } = await db.query(
      "SELECT * FROM sub_categories WHERE product_type_id=$1 ORDER BY name;",
      [productTypeId]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore server sub-categories" });
  }
});
app.post("/api/sub-categories", async (req, res) => {
  try {
    const { productTypeId, name } = req.body;
    const { rows } = await db.query(
      "INSERT INTO sub_categories(product_type_id,name) VALUES($1,$2) RETURNING *;",
      [productTypeId, name]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile creare sub-category" });
  }
});


app.delete("/api/sub-categories/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).json({ error: "ID non valido" });

  try {
    const [{ rows: ordR }, { rows: plR }] = await Promise.all([
      db.query("SELECT COUNT(*)::int AS c FROM orders WHERE sub_category_id=$1", [id]),
      db.query("SELECT COUNT(*)::int AS c FROM price_lists WHERE sub_category_id=$1", [id]),
    ]);

    const ordCount = ordR[0]?.c || 0;
    const plCount = plR[0]?.c || 0;

    if (ordCount > 0 || plCount > 0) {
      return res.status(400).json({
        error: "Impossibile eliminare: sottocategoria usata in ordini o listini."
      });
    }

    const { rowCount } = await db.query("DELETE FROM sub_categories WHERE id=$1", [id]);
    if (!rowCount) return res.status(404).json({ error: "Sottocategoria non trovata" });

    res.status(204).send();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore eliminazione sub-category" });
  }
});

// COLOR INCREMENTS
app.get("/api/color-increments", async (req, res) => {
  try {
    const { rows } = await db.query(
      "SELECT * FROM color_increments ORDER BY color;"
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore server color-increments" });
  }
});
app.post("/api/color-increments", async (req, res) => {
  try {
    const { color, percentIncrement } = req.body;
    const { rows } = await db.query(
      "INSERT INTO color_increments(color,percent_increment) VALUES($1,$2) RETURNING *;",
      [color, percentIncrement]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile creare color-increment" });
  }
});

// PRICE LISTS
app.get("/api/price-lists", async (req, res) => {
  try {
    const { customerId } = req.query;
    const clause = customerId ? "WHERE customer_id=$1" : "";
    const params = customerId ? [customerId] : [];
    const { rows } = await db.query(
      `SELECT * FROM price_lists ${clause} ORDER BY customer_id,product_type_id,sub_category_id;`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore server price-lists" });
  }
});
app.post("/api/price-lists", async (req, res) => {
  try {
    const { customerId, productTypeId, subCategoryId, pricePerSqm, priceMode = "per_sqm" } = req.body;
    if (!productTypeId || !Number.isFinite(Number(pricePerSqm)) || Number(pricePerSqm) < 0) {
      return res.status(400).json({ error: "Tipo prodotto e prezzo non negativo richiesti" });
    }
    if (!["per_sqm", "fixed"].includes(priceMode)) return res.status(400).json({ error: "Modalità di prezzo non valida" });
    const existing = await db.query(
      `SELECT id FROM price_lists WHERE customer_id IS NOT DISTINCT FROM $1::int
         AND product_type_id=$2 AND sub_category_id IS NOT DISTINCT FROM $3::int LIMIT 1;`,
      [customerId || null, productTypeId, subCategoryId || null]
    );
    const saved = existing.rows[0]
      ? await db.query("UPDATE price_lists SET price_per_sqm=$1,price_mode=$2 WHERE id=$3 RETURNING *;", [Number(pricePerSqm), priceMode, existing.rows[0].id])
      : await db.query(
          `INSERT INTO price_lists(customer_id,product_type_id,sub_category_id,price_per_sqm,price_mode)
           VALUES($1,$2,$3,$4,$5) RETURNING *;`,
          [customerId || null, productTypeId, subCategoryId || null, Number(pricePerSqm), priceMode]
        );
    res.json(saved.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile creare price-list" });
  }
});
app.put("/api/price-lists/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { pricePerSqm } = req.body;
    const { rows } = await db.query(
      "UPDATE price_lists SET price_per_sqm=$1 WHERE id=$2 RETURNING *;",
      [pricePerSqm, id]
    );
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile aggiornare price-list" });
  }
});
app.delete("/api/price-lists/:id", async (req, res) => {
  try {
    await db.query("DELETE FROM price_lists WHERE id=$1;", [req.params.id]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile cancellare price-list" });
  }
});

// Minimo fatturabile per cliente, categoria e sottocategoria; senza regola vale 2 m².
app.get("/api/minimum-billables", async (_req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT m.*, c.name AS customer_name, pt.name AS product_type_name, sc.name AS sub_category_name
         FROM minimum_billables m
         LEFT JOIN customers c ON c.id=m.customer_id
         LEFT JOIN product_types pt ON pt.id=m.product_type_id
         LEFT JOIN sub_categories sc ON sc.id=m.sub_category_id
        ORDER BY c.name NULLS FIRST, pt.name NULLS FIRST, sc.name NULLS FIRST;`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile caricare i minimi fatturabili" });
  }
});

app.get("/api/minimum-billables/effective", async (req, res) => {
  try {
    const { customerId, productTypeId, subCategoryId } = req.query;
    if (!productTypeId) return res.json({ minAreaSqm: 2 });
    const { rows } = await db.query(
      `SELECT min_area_sqm FROM minimum_billables
        WHERE (customer_id=$1 OR customer_id IS NULL)
          AND (product_type_id=$2 OR product_type_id IS NULL)
          AND (sub_category_id=$3 OR sub_category_id IS NULL)
        ORDER BY CASE
          WHEN customer_id=$1 AND product_type_id=$2 AND sub_category_id=$3 THEN 1
          WHEN customer_id=$1 AND product_type_id=$2 AND sub_category_id IS NULL THEN 2
          WHEN customer_id IS NULL AND product_type_id=$2 AND sub_category_id=$3 THEN 3
          WHEN customer_id IS NULL AND product_type_id=$2 AND sub_category_id IS NULL THEN 4
          WHEN customer_id=$1 AND product_type_id IS NULL THEN 5
          WHEN customer_id IS NULL AND product_type_id IS NULL THEN 6
          ELSE 7 END
        LIMIT 1;`,
      [customerId || null, productTypeId, subCategoryId || null]
    );
    res.json({ minAreaSqm: Number(rows[0]?.min_area_sqm ?? 2) });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile calcolare il minimo fatturabile" });
  }
});

app.post("/api/minimum-billables", async (req, res) => {
  try {
    const { customerId = null, productTypeId = null, subCategoryId = null, minAreaSqm } = req.body || {};
    const minimum = Number(minAreaSqm);
    if (!Number.isFinite(minimum) || minimum < 0) return res.status(400).json({ error: "Il minimo deve essere un numero di m² pari o superiore a zero" });
    if (subCategoryId && !productTypeId) return res.status(400).json({ error: "Seleziona anche la categoria per il minimo di sottocategoria" });
    const existing = await db.query(
      `SELECT id FROM minimum_billables
        WHERE customer_id IS NOT DISTINCT FROM $1::int
          AND product_type_id IS NOT DISTINCT FROM $2::int
          AND sub_category_id IS NOT DISTINCT FROM $3::int LIMIT 1;`,
      [customerId || null, productTypeId || null, subCategoryId || null]
    );
    const saved = existing.rows[0]
      ? await db.query("UPDATE minimum_billables SET min_area_sqm=$1 WHERE id=$2 RETURNING *;", [minimum, existing.rows[0].id])
      : await db.query(
          `INSERT INTO minimum_billables(customer_id,product_type_id,sub_category_id,min_area_sqm)
           VALUES($1,$2,$3,$4) RETURNING *;`,
          [customerId || null, productTypeId || null, subCategoryId || null, minimum]
        );
    res.json(saved.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile salvare il minimo fatturabile" });
  }
});

app.delete("/api/minimum-billables/:id", async (req, res) => {
  try {
    await db.query("DELETE FROM minimum_billables WHERE id=$1;", [req.params.id]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile eliminare il minimo fatturabile" });
  }
});

// Sconti cliente: una regola più specifica (sottocategoria) prevale su quella
// della categoria; in assenza si applica lo sconto di categoria o nessuno.
app.get("/api/customer-discounts", async (req, res) => {
  try {
    const params = [];
    let where = "";
    if (req.query.customerId) {
      params.push(req.query.customerId);
      where = "WHERE d.customer_id=$1";
    }
    const { rows } = await db.query(
      `SELECT d.*, c.name AS customer_name, pt.name AS product_type_name, sc.name AS sub_category_name
         FROM customer_discounts d
         JOIN customers c ON c.id=d.customer_id
         LEFT JOIN product_types pt ON pt.id=d.product_type_id
         LEFT JOIN sub_categories sc ON sc.id=d.sub_category_id
         ${where}
        ORDER BY c.name, pt.name NULLS FIRST, sc.name NULLS FIRST;`, params
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile caricare gli sconti cliente" });
  }
});

app.post("/api/customer-discounts", async (req, res) => {
  try {
    const { customerId, productTypeId = null, subCategoryId = null, discountPercent } = req.body || {};
    const pct = Number(discountPercent);
    if (!customerId || !Number.isFinite(pct) || pct < 0 || pct > 100) {
      return res.status(400).json({ error: "Cliente e sconto tra 0 e 100 richiesti" });
    }
    if (subCategoryId && !productTypeId) {
      return res.status(400).json({ error: "Seleziona anche la categoria per lo sconto di sottocategoria" });
    }
    const existing = await db.query(
      `SELECT id FROM customer_discounts
        WHERE customer_id=$1 AND product_type_id IS NOT DISTINCT FROM $2::int
          AND sub_category_id IS NOT DISTINCT FROM $3::int LIMIT 1;`,
      [customerId, productTypeId, subCategoryId]
    );
    const saved = existing.rows[0]
      ? await db.query("UPDATE customer_discounts SET discount_percent=$1 WHERE id=$2 RETURNING *;", [pct, existing.rows[0].id])
      : await db.query(
          `INSERT INTO customer_discounts(customer_id,product_type_id,sub_category_id,discount_percent)
           VALUES($1,$2,$3,$4) RETURNING *;`, [customerId, productTypeId, subCategoryId, pct]
        );
    res.status(200).json(saved.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile salvare lo sconto cliente" });
  }
});

app.delete("/api/customer-discounts/:id", async (req, res) => {
  try {
    await db.query("DELETE FROM customer_discounts WHERE id=$1;", [req.params.id]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile eliminare lo sconto" });
  }
});

// Opzioni selezionabili su ogni prodotto (es. tipo rete, binari, maniglie,
// colori e lavorazioni). Il prezzo cliente, se presente, sostituisce quello base.
app.get("/api/product-options", async (req, res) => {
  try {
    const { productTypeId, subCategoryId, customerId } = req.query;
    if (!productTypeId) return res.status(400).json({ error: "productTypeId richiesto" });
    const { rows } = await db.query(
      `SELECT o.id, o.product_type_id, o.sub_category_id, o.group_name, o.name, o.kind,
              o.selection_mode, o.price_mode, o.amount, o.enabled,
              COALESCE(cp.price_mode,o.price_mode) AS effective_price_mode,
              COALESCE(cp.amount,o.amount) AS effective_amount,
              (cp.id IS NOT NULL) AS has_customer_price
         FROM product_options o
         LEFT JOIN customer_option_prices cp ON cp.product_option_id=o.id AND cp.customer_id=$3
        WHERE o.product_type_id=$1 AND o.enabled=TRUE
          AND (o.sub_category_id IS NULL OR o.sub_category_id=$2 OR $2 IS NULL)
        ORDER BY o.group_name,o.id;`,
      [productTypeId, subCategoryId || null, customerId || null]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile caricare le opzioni prodotto" });
  }
});

app.post("/api/product-options", async (req, res) => {
  try {
    const { productTypeId, subCategoryId = null, groupName, name, kind = "option", selectionMode = "single", priceMode = "fixed", amount = 0 } = req.body || {};
    if (!productTypeId || !String(name || "").trim()) return res.status(400).json({ error: "Tipo prodotto e nome opzione richiesti" });
    if (!["option", "color", "work"].includes(kind) || !["single", "multiple"].includes(selectionMode) || !["fixed", "per_sqm", "percent"].includes(priceMode)) {
      return res.status(400).json({ error: "Tipo o modalità di prezzo non validi" });
    }
    const { rows } = await db.query(
      `INSERT INTO product_options(product_type_id,sub_category_id,group_name,name,kind,selection_mode,price_mode,amount)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *;`,
      [productTypeId, subCategoryId, String(groupName || "Altre opzioni").trim(), String(name).trim(), kind, selectionMode, priceMode, Number(amount) || 0]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile creare l'opzione" });
  }
});

app.delete("/api/product-options/:id", async (req, res) => {
  try {
    await db.query("DELETE FROM product_options WHERE id=$1;", [req.params.id]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile eliminare l'opzione" });
  }
});

app.put("/api/customer-option-prices", async (req, res) => {
  try {
    const { customerId, productOptionId, priceMode, amount } = req.body || {};
    if (!customerId || !productOptionId || !["fixed", "per_sqm", "percent"].includes(priceMode) || !Number.isFinite(Number(amount))) {
      return res.status(400).json({ error: "Dati tariffa cliente non validi" });
    }
    const { rows } = await db.query(
      `INSERT INTO customer_option_prices(customer_id,product_option_id,price_mode,amount)
       VALUES($1,$2,$3,$4)
       ON CONFLICT(customer_id,product_option_id) DO UPDATE
         SET price_mode=EXCLUDED.price_mode,amount=EXCLUDED.amount
       RETURNING *;`, [customerId, productOptionId, priceMode, Number(amount)]
    );
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile salvare la tariffa cliente" });
  }
});

// WORKER AUTH
app.post("/api/worker-login", async (req, res) => {
  try {
    const { username, access_code } = req.body;
    const { rows } = await db.query(
      "SELECT * FROM workers WHERE username=$1;",
      [username]
    );
    const worker = rows[0];
    if (!worker) return res.status(401).json({ error: "Utente non trovato" });
    if (access_code !== worker.access_code)
      return res.status(401).json({ error: "Codice errato" });
    res.json({ id: worker.id, username: worker.username });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore server" });
  }
});

// --- CUSTOMERS (ANAGRAFICA CLIENTI) ---

// Suggerimenti per autocomplete (starts-with)
app.get("/api/customers/suggest", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    const limit = Math.min(parseInt(req.query.limit || "10", 10) || 10, 50);
    if (!q) return res.json([]);

    const { rows } = await db.query(
      `SELECT id, name, phone_number, address
       FROM customers
       WHERE LOWER(name) LIKE LOWER($1)
       ORDER BY name ASC
       LIMIT $2;`,
      [`${q}%`, limit]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore server customers suggest" });
  }
});

// Lista clienti (con ricerca semplice)
app.get("/api/customers", async (req, res) => {
  try {
    const search = String(req.query.search || "").trim();
    const params = [];
    const where = search ? "WHERE LOWER(name) LIKE LOWER($1)" : "";
    if (search) params.push(`%${search}%`);

    const { rows } = await db.query(
      `SELECT id, name, phone_number, address, created_at
       FROM customers
       ${where}
       ORDER BY name ASC;`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore server customers" });
  }
});

// Crea cliente
app.post("/api/customers", async (req, res) => {
  try {
    const { name, phone_number = null, address = null } = req.body || {};
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: "name richiesto" });
    }

    const { rows } = await db.query(
      `INSERT INTO customers (name, phone_number, address)
       VALUES ($1,$2,$3)
       RETURNING id, name, phone_number, address, created_at;`,
      [String(name).trim(), phone_number || null, address || null]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    // Gestione nome duplicato
    if (String(err.code) === "23505") {
      return res.status(409).json({ error: "Cliente già esistente" });
    }
    res.status(500).json({ error: "Impossibile creare cliente" });
  }
});

// Aggiorna cliente
app.put("/api/customers/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { name, phone_number = null, address = null } = req.body || {};
    if (!id) return res.status(400).json({ error: "id non valido" });
    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: "name richiesto" });
    }
    const { rows } = await db.query(
      `UPDATE customers
         SET name=$1,
             phone_number=$2,
             address=$3
       WHERE id=$4
       RETURNING id, name, phone_number, address, created_at;`,
      [String(name).trim(), phone_number || null, address || null, id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Cliente non trovato" });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    if (String(err.code) === "23505") {
      return res.status(409).json({ error: "Nome cliente già in uso" });
    }
    res.status(500).json({ error: "Impossibile aggiornare cliente" });
  }
});

// Elimina cliente
app.delete("/api/customers/:id", async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!id) return res.status(400).json({ error: "id non valido" });
    await db.query("DELETE FROM customers WHERE id=$1;", [id]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile cancellare cliente" });
  }
});

// ORDERS CRUD
app.get("/api/orders", async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT
         o.id,
         o.customer_name,
         o.phone_number,
         o.address,
         o.product_type_id,
         o.sub_category_id,
         pt.name AS product_type_name,
         sc.name AS sub_category_name,
         o.quantity,
         o.dimensions,
         o.height_cm,
         o.width_cm,
         o.color,
         o.custom_notes,
         o.product_options,
         o.pricing_breakdown,
         o.barcode,
         o.price_total,
         o.manual_price,
         COALESCE(o.manual_price, o.price_total) AS effective_price,
         o.status,
         o.print_processed_at,
         o.created_at
       FROM orders o
       LEFT JOIN product_types pt ON o.product_type_id=pt.id
       LEFT JOIN sub_categories sc ON o.sub_category_id=sc.id
       ORDER BY o.created_at DESC;`
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore server orders" });
  }
});

app.post("/api/orders", async (req, res) => {
  try {
    const {
      customerId = null,
      customerName,
      productTypeId,
      subCategoryId = null,
      quantity = 1,
      dimensions,
      heightCm = null,
      widthCm = null,
      color,
      customNotes = "",
      phoneNumber = null,
      address = null,
      manualPrice = null,   // opzionale (usato se presente)
      selectedOptionIds = []
    } = req.body;

    const legacy = parseLegacyDimensions(dimensions);
    const normalizedHeight = Number(heightCm ?? legacy.heightCm);
    const normalizedWidth = Number(widthCm ?? legacy.widthCm);
    if (!(normalizedHeight > 0) || !(normalizedWidth > 0)) {
      return res.status(400).json({ error: "Altezza e larghezza devono essere maggiori di zero" });
    }
    const displayDimensions = `${normalizedHeight} x ${normalizedWidth}`;
    const area = (normalizedWidth * normalizedHeight) / 10000;
    const orderQuantity = Math.max(1, Math.floor(Number(quantity) || 1));

    const pl = await db.query(
      `SELECT price_per_sqm,price_mode FROM price_lists
        WHERE product_type_id=$1 AND (sub_category_id=$2 OR sub_category_id IS NULL)
          AND (customer_id=$3 OR customer_id IS NULL)
        ORDER BY (customer_id=$3) DESC NULLS LAST,
                 (sub_category_id=$2) DESC NULLS LAST LIMIT 1;`,
      [productTypeId, subCategoryId || null, customerId]
    );
    const pricePerSqm = pl.rows.length ? Number(pl.rows[0].price_per_sqm) : 0;
    const basePriceMode = pl.rows[0]?.price_mode || "per_sqm";
    const minimumResult = await db.query(
      `SELECT min_area_sqm FROM minimum_billables
        WHERE (customer_id=$1 OR customer_id IS NULL)
          AND (product_type_id=$2 OR product_type_id IS NULL)
          AND (sub_category_id=$3 OR sub_category_id IS NULL)
        ORDER BY CASE
          WHEN customer_id=$1 AND product_type_id=$2 AND sub_category_id=$3 THEN 1
          WHEN customer_id=$1 AND product_type_id=$2 AND sub_category_id IS NULL THEN 2
          WHEN customer_id IS NULL AND product_type_id=$2 AND sub_category_id=$3 THEN 3
          WHEN customer_id IS NULL AND product_type_id=$2 AND sub_category_id IS NULL THEN 4
          WHEN customer_id=$1 AND product_type_id IS NULL THEN 5
          WHEN customer_id IS NULL AND product_type_id IS NULL THEN 6
          ELSE 7 END
        LIMIT 1;`,
      [customerId || null, productTypeId, subCategoryId || null]
    );
    const minimumAreaSqm = Number(minimumResult.rows[0]?.min_area_sqm ?? 2);
    const billableAreaPerPieceSqm = Math.max(area, minimumAreaSqm);
    const billableAreaSqm = billableAreaPerPieceSqm * orderQuantity;

    const ci = await db.query(
      "SELECT percent_increment FROM color_increments WHERE color=$1;",
      [color]
    );
    const percent = ci.rows[0] ? Number(ci.rows[0].percent_increment) : 0;

    const discountResult = customerId
      ? await db.query(
          `SELECT discount_percent FROM customer_discounts
            WHERE customer_id=$1 AND (product_type_id=$2 OR product_type_id IS NULL)
              AND (sub_category_id=$3 OR sub_category_id IS NULL)
            ORDER BY (sub_category_id=$3) DESC, (product_type_id=$2) DESC LIMIT 1;`,
          [customerId, productTypeId, subCategoryId || null]
        )
      : { rows: [] };
    const discountPercent = discountResult.rows[0] ? Number(discountResult.rows[0].discount_percent) : 0;
    const optionIds = Array.isArray(selectedOptionIds)
      ? [...new Set(selectedOptionIds.map(Number).filter(Number.isInteger))]
      : [];
    const optionsResult = optionIds.length
      ? await db.query(
          `SELECT o.id,o.name,o.group_name,o.kind,
                  COALESCE(cp.price_mode,o.price_mode) AS price_mode,
                  COALESCE(cp.amount,o.amount) AS amount
             FROM product_options o
             LEFT JOIN customer_option_prices cp ON cp.product_option_id=o.id AND cp.customer_id=$4
            WHERE o.id=ANY($1::int[]) AND o.product_type_id=$2 AND o.enabled=TRUE
              AND (o.sub_category_id IS NULL OR o.sub_category_id=$3);`,
          [optionIds, productTypeId, subCategoryId || null, customerId]
        )
      : { rows: [] };
    const basePrice = basePriceMode === "fixed"
      ? pricePerSqm * orderQuantity
      : pricePerSqm * billableAreaSqm;
    const baseWithColor = basePrice * (1 + percent / 100);
    let optionsTotal = 0;
    for (const option of optionsResult.rows) {
      const amount = Number(option.amount) || 0;
      if (option.price_mode === "per_sqm") optionsTotal += amount * billableAreaSqm;
      else if (option.price_mode === "percent") optionsTotal += baseWithColor * amount / 100;
      else optionsTotal += amount * orderQuantity;
    }
    const beforeDiscount = baseWithColor + optionsTotal;
    const priceTotal = beforeDiscount * (1 - discountPercent / 100);
    const pricingBreakdown = {
      baseUnitRate: pricePerSqm,
      basePriceMode,
      areaSqm: area,
      actualAreaSqm: area * orderQuantity,
      minimumAreaSqm,
      billableAreaPerPieceSqm,
      billableAreaSqm,
      quantity: orderQuantity,
      totalAreaSqm: area * orderQuantity,
      legacyColorPercent: percent,
      options: optionsResult.rows.map(option => ({
        id: option.id, name: option.name, groupName: option.group_name,
        kind: option.kind, priceMode: option.price_mode, amount: Number(option.amount)
      })),
      discountPercent,
      total: priceTotal
    };
    const barcode = `${Date.now()}${Math.floor(Math.random() * 1000)}`;

    const { rows } = await db.query(
      `INSERT INTO orders(
         customer_id,
         customer_name,
         product_type_id,
         sub_category_id,
         quantity,
         dimensions,
         height_cm,
         width_cm,
         color,
         custom_notes,
         phone_number,
         address,
         barcode,
         price_total,
         manual_price,
         product_options,
         pricing_breakdown
       ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17::jsonb) RETURNING *;`,
      [
        customerId,
        customerName,
        productTypeId,
        subCategoryId,
        orderQuantity,
        displayDimensions,
        normalizedHeight,
        normalizedWidth,
        color,
        customNotes,
        phoneNumber,
        address,
        barcode,
        priceTotal,
        manualPrice, // può essere null
        JSON.stringify(pricingBreakdown.options),
        JSON.stringify(pricingBreakdown)
      ]
    );
    let teloCutsCreated = 0;
    try {
      teloCutsCreated = (await createCutsForOrder(db, rows[0].id)).length;
    } catch (cutError) {
      console.error("Errore generazione automatica Taglio teli:", cutError);
    }
    res.status(201).json({ ...rows[0], telo_cuts_created: teloCutsCreated });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/orders/:id/status", async (req, res) => {
  try {
    const { id } = req.params;
    const { status, workerId } = req.body;
    const { rows } = await db.query(
      `UPDATE orders
         SET status=$1,
             assigned_worker_id=COALESCE($2,assigned_worker_id)
       WHERE id=$3 RETURNING *;`,
      [status, workerId || null, id]
    );
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore aggiornamento status" });
  }
});

app.patch("/api/orders/:id/print-processed", async (req, res) => {
  try {
    const { rows } = await db.query(
      "UPDATE orders SET print_processed_at=COALESCE(print_processed_at,CURRENT_TIMESTAMP) WHERE id=$1 RETURNING *;",
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Ordine non trovato" });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore aggiornamento stato stampa" });
  }
});

app.post("/api/orders/multi-print", async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
    if (!ids.length) return res.status(400).json({ error: "Seleziona almeno un ordine" });

    const { rows: orders } = await db.query(
      `SELECT o.*, pt.name AS product_type_name, sc.name AS sub_category_name
         FROM orders o
         LEFT JOIN product_types pt ON pt.id=o.product_type_id
         LEFT JOIN sub_categories sc ON sc.id=o.sub_category_id
        WHERE o.id = ANY($1::int[])
        ORDER BY pt.name, sc.name, o.id;`,
      [ids]
    );
    if (orders.length !== ids.length) return res.status(404).json({ error: "Uno o più ordini non sono stati trovati" });

    const first = orders[0];
    const sameCustomer = orders.every(order =>
      first.customer_id && order.customer_id
        ? first.customer_id === order.customer_id
        : String(first.customer_name || "").trim().toLowerCase() === String(order.customer_name || "").trim().toLowerCase()
    );
    if (!sameCustomer) return res.status(400).json({ error: "Gli ordini devono appartenere allo stesso cliente" });

    const merged = await PDFDocument.create();
    const command = await PDFDocument.load(await createCommandPdf(orders));
    const commandPages = await merged.copyPages(command, command.getPageIndices());
    commandPages.forEach(page => merged.addPage(page));

    for (const order of orders) {
      const isJolly = String(order.product_type_name || "").toLowerCase().startsWith("zanzarier") &&
        String(order.sub_category_name || "").trim().toLowerCase() === "jolly";
      if (!isJolly) continue;
      for (let unit = 1; unit <= Math.max(1, Number(order.quantity) || 1); unit += 1) {
        const workPdf = await PDFDocument.load(await generateJollyPdf(order, unit));
        const pages = await merged.copyPages(workPdf, workPdf.getPageIndices());
        pages.forEach(page => merged.addPage(page));
      }
    }

    const output = await merged.save();
    await db.query(
      "UPDATE orders SET print_processed_at=COALESCE(print_processed_at,CURRENT_TIMESTAMP) WHERE id = ANY($1::int[]);",
      [ids]
    );
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="comanda-${first.customer_name || "cliente"}.pdf"`);
    res.send(Buffer.from(output));
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: `Impossibile generare la stampa multiordine: ${err.message}` });
  }
});

// ✅ Nuova rotta: aggiorna il prezzo manuale (solo admin lato FE; qui non c'è auth middleware)
app.patch("/api/orders/:id/price", async (req, res) => {
  try {
    const { id } = req.params;
    let { manualPrice } = req.body;
    if (manualPrice === "" || manualPrice === undefined) manualPrice = null;

    const { rows } = await db.query(
      "UPDATE orders SET manual_price=$1 WHERE id=$2 RETURNING *;",
      [manualPrice, id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Ordine non trovato" });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore aggiornamento prezzo manuale" });
  }
});

app.get("/api/orders/barcode/:barcode", async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT
         o.id,
         o.customer_name,
         pt.name AS product_type_name,
         sc.name AS sub_category_name,
         o.quantity,
         o.dimensions,
         o.color,
         o.custom_notes,
         o.product_options,
         o.pricing_breakdown,
         o.price_total,
         o.manual_price,
         COALESCE(o.manual_price, o.price_total) AS effective_price,
         o.status,
         o.product_type_id,
         o.sub_category_id,
         w.username AS assigned_worker_name
       FROM orders o
       LEFT JOIN product_types pt ON o.product_type_id=pt.id
       LEFT JOIN sub_categories sc ON o.sub_category_id=sc.id
       LEFT JOIN workers w ON o.assigned_worker_id=w.id
       WHERE o.barcode=$1;`,
      [req.params.barcode]
    );
    if (!rows.length) return res.status(404).json({ error: "Ordine non trovato" });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore server ordine by barcode" });
  }
});

app.delete("/api/orders/:id", async (req, res) => {
  try {
    await db.query("DELETE FROM orders WHERE id=$1;", [req.params.id]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile cancellare ordine" });
  }
});

// --- TAGLIO TELI ---
app.get("/api/telo-cuts", async (req, res) => {
  try {
    const search = String(req.query.search || "").trim();
    const status = String(req.query.status || "").trim();
    const params = [];
    const clauses = ["tc.status <> 'eliminato'"];
    if (search) {
      params.push(`%${search}%`);
      clauses.push(`(tc.customer_name ILIKE $${params.length} OR tc.barcode_value ILIKE $${params.length} OR tc.note ILIKE $${params.length})`);
    }
    if (status) {
      params.push(status);
      clauses.push(`tc.status=$${params.length}`);
    }
    const { rows } = await db.query(
      `SELECT tc.*, pt.name AS product_type_name, sc.name AS sub_category_name
         FROM telo_cuts tc
         LEFT JOIN orders o ON o.id=tc.order_id
         LEFT JOIN product_types pt ON pt.id=o.product_type_id
         LEFT JOIN sub_categories sc ON sc.id=o.sub_category_id
        WHERE ${clauses.join(" AND ")}
        ORDER BY tc.created_at DESC, tc.id DESC
        LIMIT 1000;`,
      params
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore recupero Taglio teli" });
  }
});

app.post("/api/telo-cuts", async (req, res) => {
  try {
    const {
      customerName,
      widthMm,
      heightMm,
      processingMode = "normale",
      teloType = "001",
      note = ""
    } = req.body || {};
    const row = await createCutRecord(db, {
      sourceMode: "manuale",
      customerName,
      inputWidthMm: widthMm,
      inputHeightMm: heightMm,
      mode: processingMode,
      type: teloType,
      note
    });
    res.status(201).json(row);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message });
  }
});

app.post("/api/telo-cuts/import-orders", async (_req, res) => {
  try {
    const { rows } = await db.query("SELECT id FROM orders ORDER BY id;");
    let created = 0;
    for (const order of rows) created += (await createCutsForOrder(db, order.id)).length;
    res.json({ created });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: err.message });
  }
});

app.patch("/api/telo-cuts/mark-cut", async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
    if (!ids.length) return res.status(400).json({ error: "Seleziona almeno un telo" });
    const { rows } = await db.query(
      `UPDATE telo_cuts
          SET status='tagliato', cut_at=COALESCE(cut_at,CURRENT_TIMESTAMP), updated_at=CURRENT_TIMESTAMP
        WHERE id=ANY($1::int[]) AND status <> 'eliminato'
        RETURNING *;`,
      [ids]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore aggiornamento teli" });
  }
});

app.patch("/api/telo-cuts/:id", async (req, res) => {
  try {
    const current = await db.query("SELECT * FROM telo_cuts WHERE id=$1 AND status <> 'eliminato';", [req.params.id]);
    if (!current.rows[0]) return res.status(404).json({ error: "Telo non trovato" });
    const old = current.rows[0];
    const customerName = String(req.body.customerName ?? old.customer_name).trim() || "x";
    const processingMode = req.body.processingMode ?? old.processing_mode;
    const teloType = req.body.teloType ?? old.telo_type;
    const prepared = prepareCutData({
      inputWidthMm: req.body.widthMm ?? old.input_width_mm,
      inputHeightMm: req.body.heightMm ?? old.input_height_mm,
      mode: processingMode,
      type: teloType,
      note: req.body.note ?? old.note
    });
    const { rows } = await db.query(
      `UPDATE telo_cuts SET
         customer_name=$1, input_width_mm=$2, input_height_mm=$3,
         cut_width_mm=$4, cut_height_mm=$5, processing_mode=$6,
         telo_type=$7, note=$8, barcode_value=$9, updated_at=CURRENT_TIMESTAMP
       WHERE id=$10 RETURNING *;`,
      [customerName, prepared.inputWidthMm, prepared.inputHeightMm,
       prepared.cutWidthMm, prepared.cutHeightMm, processingMode,
       teloType, prepared.note, prepared.barcodeValue, req.params.id]
    );
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(400).json({ error: err.message });
  }
});

app.delete("/api/telo-cuts/:id", async (req, res) => {
  try {
    const { rows } = await db.query(
      "UPDATE telo_cuts SET status='eliminato', updated_at=CURRENT_TIMESTAMP WHERE id=$1 RETURNING id;",
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "Telo non trovato" });
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore eliminazione telo" });
  }
});

app.get("/api/telo-cuts/barcode/:barcode", async (req, res) => {
  try {
    const { rows } = await db.query(
      `SELECT * FROM telo_cuts
        WHERE barcode_value=$1 AND status <> 'eliminato'
        ORDER BY created_at DESC, id DESC;`,
      [req.params.barcode]
    );
    if (!rows.length) return res.status(404).json({ error: "Barcode non trovato" });
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore ricerca barcode" });
  }
});

// --- WORK STATUSES (STATI DI LAVORAZIONE PERSONALIZZATI) ---

// 1. GET: Stati di lavorazione per un prodotto+sottocategoria
app.get("/api/work-statuses", async (req, res) => {
  const { productTypeId, subCategoryId } = req.query;
  if (!productTypeId) return res.status(400).json({ error: "productTypeId richiesto" });
  try {
    const { rows } = await db.query(
      `SELECT * FROM work_statuses
       WHERE product_type_id=$1 AND
             (sub_category_id = $2 OR $2 IS NULL)
       LIMIT 1;`,
      [productTypeId, subCategoryId || null]
    );
    if (!rows[0]) {
      // Default: nessuno stato ancora creato
      return res.json({ status_list: '["In attesa","In lavorazione 1","In lavorazione 2","Pronto","Consegnato"]' });
    }
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore recupero stati lavorazione" });
  }
});

// 2. POST: Crea o aggiorna stati di lavorazione per un prodotto+sottocategoria
app.post("/api/work-statuses", async (req, res) => {
  const { productTypeId, subCategoryId, statusList } = req.body;
  if (!productTypeId || !statusList) return res.status(400).json({ error: "Dati mancanti" });
  try {
    // Upsert: se esiste, aggiorna; altrimenti inserisci
    const { rows } = await db.query(
      `INSERT INTO work_statuses (product_type_id, sub_category_id, status_list)
        VALUES ($1, $2, $3)
        ON CONFLICT (product_type_id, sub_category_id)
        DO UPDATE SET status_list = EXCLUDED.status_list
        RETURNING *;`,
      [productTypeId, subCategoryId || null, JSON.stringify(statusList)]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile salvare stati lavorazione" });
  }
});

// 3. (Opzionale) GET: tutti gli stati di lavorazione configurati
app.get("/api/work-statuses/all", async (req, res) => {
  try {
    const { rows } = await db.query(`SELECT * FROM work_statuses;`);
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore recupero tutte le configurazioni stati lavorazione" });
  }
});


// WORKERS MANAGEMENT
app.get("/api/workers", async (req, res) => {
  try {
    const { rows } = await db.query(
      "SELECT id,username FROM workers ORDER BY username;"
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Errore server workers" });
  }
});
app.post("/api/workers", async (req, res) => {
  try {
    const { username, access_code } = req.body;
    const { rows } = await db.query(
      "INSERT INTO workers(username,access_code) VALUES($1,$2) RETURNING id,username;",
      [username, access_code]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile creare worker" });
  }
});
app.delete("/api/workers/:id", async (req, res) => {
  try {
    await db.query("DELETE FROM workers WHERE id=$1;", [req.params.id]);
    res.status(204).end();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Impossibile cancellare worker" });
  }
});

// Railway redeploy trigger; application behavior unchanged.
