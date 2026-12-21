import cors from "cors";
import express from "express";
import pg from "pg";
import XLSX from "xlsx";

const app = express();
const PORT = process.env.PORT || 3000;

// Opcional: si defines DASH_TOKEN en Render, para modificar casos se exige esa clave
const DASH_TOKEN = process.env.DASH_TOKEN || "";

if (!process.env.DATABASE_URL) {
  console.error("Falta la variable de entorno DATABASE_URL");
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});
pool.on("error", (err) => console.error("Pool error:", err.message));

await pool.query(`
  CREATE TABLE IF NOT EXISTS respuestas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    nombre_completo TEXT NOT NULL,
    correo_corporativo TEXT NOT NULL,
    area TEXT NOT NULL,
    telefono TEXT NOT NULL,
    resumen_falla TEXT NOT NULL,
    descripcion_problema TEXT NOT NULL,
    creado_en TIMESTAMPTZ NOT NULL DEFAULT now()
  )
`);

// Columnas de gestión del caso. No borra datos: solo agrega lo que falte.
await pool.query(`
  ALTER TABLE respuestas
    ADD COLUMN IF NOT EXISTS estado TEXT NOT NULL DEFAULT 'Abierto',
    ADD COLUMN IF NOT EXISTS grupo TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS servicio TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS categoria TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS subcategoria TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS solucion TEXT NOT NULL DEFAULT ''
`);

app.use(cors());
app.use(express.json({ limit: "20kb" }));

const COLUMNAS = `
  id,
  nombre_completo AS "nombreCompleto",
  correo_corporativo AS "correoCorporativo",
  area,
  telefono,
  resumen_falla AS "resumenFalla",
  descripcion_problema AS "descripcionProblema",
  estado,
  grupo,
  servicio,
  categoria,
  subcategoria,
  solucion,
  creado_en AS "creadoEn"
`;

const LIMITES = {
  nombreCompleto: 120,
  correoCorporativo: 150,
  area: 80,
  telefono: 25,
  resumenFalla: 70,
  descripcionProblema: 750
};

const ESTADOS = ["Abierto", "Cerrado"];
const CAMPOS_EDITABLES = ["estado", "grupo", "servicio", "categoria", "subcategoria", "solucion"];
const COLUMNA_DE = {
  estado: "estado",
  grupo: "grupo",
  servicio: "servicio",
  categoria: "categoria",
  subcategoria: "subcategoria",
  solucion: "solucion"
};
const MAX_CLASIFICACION = 120;
const MAX_SOLUCION = 1500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Copia en memoria: las lecturas no tocan Neon
let cachePromise = null;
function obtenerRegistros() {
  if (!cachePromise) {
    cachePromise = pool
      .query(`SELECT ${COLUMNAS} FROM respuestas ORDER BY creado_en ASC`)
      .then(({ rows }) => rows)
      .catch((err) => {
        cachePromise = null;
        throw err;
      });
  }
  return cachePromise;
}

app.get("/health", (_req, res) => res.send("ok"));

app.post("/api/respuestas", async (req, res) => {
  const body = req.body ?? {};
  const datos = {};

  for (const [campo, max] of Object.entries(LIMITES)) {
    const valor = String(body[campo] ?? "").trim();
    if (!valor) return res.status(400).json({ error: `El campo ${campo} es obligatorio` });
    if (valor.length > max) {
      return res.status(400).json({ error: `El campo ${campo} supera ${max} caracteres` });
    }
    datos[campo] = valor;
  }

  if (!/^[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+$/.test(datos.correoCorporativo)) {
    return res.status(400).json({ error: "El correo no es válido" });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO respuestas
         (nombre_completo, correo_corporativo, area, telefono, resumen_falla, descripcion_problema)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING ${COLUMNAS}`,
      [
        datos.nombreCompleto,
        datos.correoCorporativo,
        datos.area,
        datos.telefono,
        datos.resumenFalla,
        datos.descripcionProblema
      ]
    );
    const nuevo = rows[0];

    if (cachePromise) {
      try {
        const lista = await cachePromise;
        if (!lista.some((r) => r.id === nuevo.id)) lista.push(nuevo);
      } catch {
        cachePromise = null;
      }
    }

    res.status(201).json(nuevo);
  } catch (err) {
    console.error("Error al guardar:", err);
    res.status(500).json({ error: "No se pudo guardar el caso en la base de datos" });
  }
});

// Actualiza estado y clasificación de un caso
app.patch("/api/respuestas/:id", async (req, res) => {
  if (DASH_TOKEN && req.get("x-dash-token") !== DASH_TOKEN) {
    return res.status(401).json({ error: "Clave de acceso incorrecta" });
  }

  const { id } = req.params;
  if (!UUID_RE.test(id)) return res.status(400).json({ error: "ID no válido" });

  const body = req.body ?? {};
  const sets = [];
  const valores = [];

  for (const campo of CAMPOS_EDITABLES) {
    if (!(campo in body)) continue;
    const valor = String(body[campo] ?? "").trim();

    if (campo === "estado") {
      if (!ESTADOS.includes(valor)) {
        return res.status(400).json({ error: "El estado debe ser Abierto o Cerrado" });
      }
    } else {
      const maxLen = campo === "solucion" ? MAX_SOLUCION : MAX_CLASIFICACION;
      if (valor.length > maxLen) {
        return res.status(400).json({ error: `El campo ${campo} supera ${maxLen} caracteres` });
      }
    }

    valores.push(valor);
    sets.push(`${COLUMNA_DE[campo]} = $${valores.length}`);
  }

  if (!sets.length) return res.status(400).json({ error: "No hay campos para actualizar" });

  valores.push(id);

  try {
    const { rows } = await pool.query(
      `UPDATE respuestas SET ${sets.join(", ")} WHERE id = $${valores.length} RETURNING ${COLUMNAS}`,
      valores
    );
    if (!rows.length) return res.status(404).json({ error: "Caso no encontrado" });
    const actualizado = rows[0];

    if (cachePromise) {
      try {
        const lista = await cachePromise;
        const i = lista.findIndex((r) => r.id === actualizado.id);
        if (i >= 0) lista[i] = actualizado;
        else cachePromise = null;
      } catch {
        cachePromise = null;
      }
    }

    res.json(actualizado);
  } catch (err) {
    console.error("Error al actualizar:", err);
    res.status(500).json({ error: "No se pudo actualizar el caso" });
  }
});

app.get("/api/respuestas/clasificadas", async (_req, res) => {
  const registros = await obtenerRegistros();
  const grupos = registros.reduce((acc, item) => {
    const key = item.area || "Sin área";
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
  XLSX.utils.book_append_sheet(libro, hoja, "Fallas");

  const buffer = XLSX.write(libro, { type: "buffer", bookType: "xlsx" });
  res.setHeader("Content-Disposition", 'attachment; filename="fallas.xlsx"');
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