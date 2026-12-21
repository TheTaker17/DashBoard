import cors from "cors";
import express from "express";
import pg from "pg";
import XLSX from "xlsx";

const { Pool } = pg;

const app = express();
const PORT = process.env.PORT || 3000;
const COOLDOWN_MS = Number(process.env.COOLDOWN_SECONDS || 60) * 1000;

if (!process.env.DATABASE_URL) {
  console.error("Falta DATABASE_URL en las variables de entorno.");
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || allowedOrigins.length === 0 || allowedOrigins.includes(origin)) {
        return callback(null, true);
      }
      return callback(new Error("Origen no permitido por CORS"));
    }
  })
);
app.use(express.json({ limit: "64kb" }));

// Control anti-spam en memoria (complementa el cooldown de 60s del formulario)
const ultimosEnvios = new Map();

setInterval(() => {
  const corte = Date.now() - Math.max(COOLDOWN_MS * 2, 120_000);
  for (const [clave, ts] of ultimosEnvios.entries()) {
    if (ts < corte) ultimosEnvios.delete(clave);
  }
}, 60_000).unref();

function limpiarTexto(valor, maxLen) {
  return String(valor ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

function limpiarMultilinea(valor, maxLen) {
  return String(valor ?? "")
    .replace(/\r\n/g, "\n")
    .trim()
    .slice(0, maxLen);
}

function normalizarArea(area) {
  const limpia = limpiarTexto(area, 80);
  if (!limpia) return "Sin área";
  if (limpia.toLowerCase() === "ti") return "TI";
  return limpia.charAt(0).toUpperCase() + limpia.slice(1);
}

function obtenerIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (typeof forwarded === "string" && forwarded.length > 0) {
    return forwarded.split(",")[0].trim();
  }
  return req.socket?.remoteAddress || "unknown";
}

function mapRow(row) {
  return {
    id: row.id,
    nombreCompleto: row.nombre_completo,
    correoCorporativo: row.correo_corporativo,
    area: row.area,
    telefono: row.telefono,
    resumenFalla: row.resumen_falla,
    descripcionProblema: row.descripcion_problema,
    resuelto: row.resuelto,
    creadoEn: row.creado_en,
    actualizadoEn: row.actualizado_en
  };
}

app.get("/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true });
  } catch {
    res.status(500).json({ ok: false });
  }
});

app.post("/api/respuestas", async (req, res) => {
  const body = req.body ?? {};

  const nombreCompleto = limpiarTexto(body.nombreCompleto, 120);
  const correoCorporativo = limpiarTexto(body.correoCorporativo, 150).toLowerCase();
  const area = normalizarArea(body.area);
  const telefono = limpiarTexto(body.telefono, 25);
  const resumenFalla = limpiarTexto(body.resumenFalla, 70);
  const descripcionProblema = limpiarMultilinea(body.descripcionProblema, 750);

  const emailValido = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correoCorporativo);

  if (!nombreCompleto || !emailValido || !area || !telefono || !resumenFalla || !descripcionProblema) {
    return res.status(400).json({
      error: "Verifica que todos los campos obligatorios estén completos y con formato válido."
    });
  }

  const ip = obtenerIp(req);
  const ahora = Date.now();
  const claveIp = `ip:${ip}`;
  const claveCorreo = `mail:${correoCorporativo}`;

  const ultimo = Math.max(ultimosEnvios.get(claveIp) || 0, ultimosEnvios.get(claveCorreo) || 0);

  if (ahora - ultimo < COOLDOWN_MS) {
    const restanteSeg = Math.ceil((COOLDOWN_MS - (ahora - ultimo)) / 1000);
    res.setHeader("Retry-After", String(restanteSeg));
    return res.status(429).json({
      error: `Ya se registró un reporte reciente. Espera ${restanteSeg} segundos para enviar otro.`
    });
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO casos (
         nombre_completo,
         correo_corporativo,
         area,
         telefono,
         resumen_falla,
         descripcion_problema,
         resuelto
       )
       VALUES ($1, $2, $3, $4, $5, $6, FALSE)
       RETURNING *`,
      [nombreCompleto, correoCorporativo, area, telefono, resumenFalla, descripcionProblema]
    );

    ultimosEnvios.set(claveIp, ahora);
    ultimosEnvios.set(claveCorreo, ahora);

    return res.status(201).json({
      ok: true,
      mensaje: "Caso enviado correctamente. Gracias por reportarlo.",
      caso: mapRow(rows[0])
    });
  } catch (err) {
    console.error("Error al insertar caso:", err);
    return res.status(500).json({ error: "No se pudo guardar el caso en la base de datos." });
  }
});

app.get("/api/respuestas/clasificadas", async (_req, res) => {
  try {
    const { rows } = await pool.query("SELECT * FROM casos ORDER BY creado_en DESC");
    const grupos = rows.reduce((acc, row) => {
      const caso = mapRow(row);
      const clave = normalizarArea(caso.area);
      acc[clave] ??= [];
      acc[clave].push(caso);
      return acc;
    }, {});

    res.json(grupos);
  } catch (err) {
    console.error("Error al consultar casos:", err);
    res.status(500).json({ error: "No se pudieron obtener los casos clasificados." });
  }
});

app.patch("/api/respuestas/:id/estado", async (req, res) => {
  const { id } = req.params;
  const resuelto = Boolean(req.body?.resuelto);

  try {
    const { rows } = await pool.query(
      `UPDATE casos
       SET resuelto = $1, actualizado_en = NOW()
       WHERE id = $2::uuid
       RETURNING *`,
      [resuelto, id]
    );

    if (!rows.length) {
      return res.status(404).json({ error: "Caso no encontrado." });
    }

    res.json(mapRow(rows[0]));
  } catch (err) {
    if (err.code === "22P02") {
      return res.status(400).json({ error: "ID de caso inválido." });
    }
    console.error("Error al actualizar estado:", err);
    res.status(500).json({ error: "No se pudo actualizar el estado del caso." });
  }
});

app.get("/api/export.xlsx", async (_req, res) => {
  try {
    const { rows } = await pool.query("SELECT * FROM casos ORDER BY creado_en DESC");
    const hoja = XLSX.utils.json_to_sheet(rows.map(mapRow));
    const libro = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(libro, hoja, "Casos");

    const buffer = XLSX.write(libro, { type: "buffer", bookType: "xlsx" });
    res.setHeader("Content-Disposition", 'attachment; filename="casos-contingencia.xlsx"');
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.send(buffer);
  } catch (err) {
    console.error("Error al exportar Excel:", err);
    res.status(500).json({ error: "No se pudo generar el archivo Excel." });
  }
});

app.listen(PORT, () => {
  console.log(`API lista en http://localhost:${PORT}`);
});