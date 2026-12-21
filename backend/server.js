import cors from "cors";
import express from "express";
import pg from "pg";
import XLSX from "xlsx";

const app = express();
const PORT = process.env.PORT || 3000;

if (!process.env.DATABASE_URL) {
  console.error("Falta la variable de entorno DATABASE_URL");
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// Neon corta las conexiones inactivas; esto evita que el servidor se caiga por eso
pool.on("error", (err) => console.error("Pool error:", err.message));

await pool.query(`
  CREATE TABLE IF NOT EXISTS respuestas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    nombre TEXT NOT NULL,
    categoria TEXT NOT NULL,
    detalle TEXT NOT NULL DEFAULT '',
    creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
  )
`);

app.use(cors());
app.use(express.json());

const COLUMNAS = `id, nombre, categoria, detalle, creado_en AS "creadoEn"`;

// ---- Copia en memoria: las lecturas no tocan Neon ----
let cachePromise = null;

function obtenerRegistros() {
  if (!cachePromise) {
    cachePromise = pool
      .query(`SELECT ${COLUMNAS} FROM respuestas ORDER BY creado_en ASC`)
      .then(({ rows }) => rows)
      .catch((err) => {
        cachePromise = null; // si falla, reintenta en la próxima petición
        throw err;
      });
  }
  return cachePromise;
}

// ---- Rutas ----
app.get("/health", (_req, res) => res.send("ok"));

app.post("/api/respuestas", async (req, res) => {
  const { nombre, categoria, detalle } = req.body ?? {};
  if (!nombre || !categoria) {
    return res.status(400).json({ error: "nombre y categoria son obligatorios" });
  }

  const { rows } = await pool.query(
    `INSERT INTO respuestas (nombre, categoria, detalle)
     VALUES ($1, $2, $3)
     RETURNING ${COLUMNAS}`,
    [String(nombre).trim(), String(categoria).trim(), String(detalle ?? "").trim()]
  );
  const nuevo = rows[0];

  // Mantener la copia en memoria al día
  if (cachePromise) {
    try {
      const lista = await cachePromise;
      if (!lista.some((r) => r.id === nuevo.id)) lista.push(nuevo);
    } catch {
      cachePromise = null; // se recargará desde Neon en la próxima lectura
    }
  }

  res.status(201).json(nuevo);
});

app.get("/api/respuestas/clasificadas", async (_req, res) => {
  const registros = await obtenerRegistros();
  const grupos = registros.reduce((acc, item) => {
    const key = item.categoria || "Sin categoría";
    acc[key] ??= [];
    acc[key].push(item);
    return acc;
  }, {});
  res.json(grupos);
});

app.get("/api/export.xlsx", async (_req, res) => {
  const registros = await obtenerRegistros();
  const hoja = XLSX.utils.json_to_sheet(registros);
  const libro = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(libro, hoja, "Respuestas");

  const buffer = XLSX.write(libro, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Disposition", 'attachment; filename="respuestas.xlsx"');
  res.setHeader(
    "Content-Type",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  );
  res.send(buffer);
});

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: "Error interno del servidor" });
});

app.listen(PORT, () => {
  console.log(`API lista en http://localhost:${PORT}`);
});