import crypto from "node:crypto";
import cors from "cors";
import express from "express";
import pg from "pg";
import XLSX from "xlsx";

const app = express();
const PORT = process.env.PORT || 3000;

app.set("trust proxy", 1);

function cargarUsuarios() {
  const mapa = new Map();
  try {
    const crudo = JSON.parse(process.env.DASH_USUARIOS || "{}");
    for (const [usuario, clave] of Object.entries(crudo)) {
      const u = String(usuario).trim().toLowerCase();
      const c = String(clave ?? "");
      if (u && c) mapa.set(u, c);
    }
  } catch {
    console.error('DASH_USUARIOS no es un JSON válido. Ejemplo: {"ana":"clave-larga"}');
  }
  return mapa;
}

const USUARIOS = cargarUsuarios();
if (!USUARIOS.size) {
  console.warn("No hay usuarios en DASH_USUARIOS: el dashboard quedará bloqueado");
}

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
if (!process.env.SESSION_SECRET) {
  console.warn("SESSION_SECRET no está definido: las sesiones se cerrarán en cada reinicio del servidor");
}
const SESION_HORAS = 12;

const TURNSTILE_SECRET_KEY = String(process.env.TURNSTILE_SECRET_KEY ?? "").trim();
if (!TURNSTILE_SECRET_KEY) {
  console.warn("TURNSTILE_SECRET_KEY no está definido: se omitirá la validación remota de Turnstile");
}

function hash(texto) {
  return crypto.createHash("sha256").update(String(texto)).digest();
}
function iguales(a, b) {
  const ha = hash(a);
  const hb = hash(b);
  return ha.length === hb.length && crypto.timingSafeEqual(ha, hb);
}
function firmar(texto) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(texto).digest("base64url");
}

function crearToken(usuario) {
  const expiraEn = Date.now() + SESION_HORAS * 60 * 60 * 1000;
  const cuerpo = Buffer.from(JSON.stringify({ u: usuario, exp: expiraEn })).toString("base64url");
  return { token: `${cuerpo}.${firmar(cuerpo)}`, expiraEn };
}

function leerToken(token) {
  const partes = String(token ?? "").split(".");
  if (partes.length !== 2) return null;
  const [cuerpo, firma] = partes;
  if (!cuerpo || !firma) return null;
  if (!iguales(firma, firmar(cuerpo))) return null;
  try {
    const datos = JSON.parse(Buffer.from(cuerpo, "base64url").toString("utf8"));
    if (!datos.exp || datos.exp < Date.now()) return null;
    if (!USUARIOS.has(datos.u)) return null;
    return datos;
  } catch {
    return null;
  }
}

function requerirSesion(req, res, next) {
  const m = /^Bearer (.+)$/.exec(req.get("authorization") ?? "");
  const sesion = m ? leerToken(m[1]) : null;
  if (!sesion) return res.status(401).json({ error: "Sesión no válida o vencida" });
  req.usuario = sesion.u;
  next();
}

const fallosPorIp = new Map();
const VENTANA_MS = 15 * 60 * 1000;
const MAX_FALLOS = 8;

function estaBloqueada(ip) {
  const f = fallosPorIp.get(ip);
  if (!f) return false;
  if (Date.now() - f.desde > VENTANA_MS) {
    fallosPorIp.delete(ip);
    return false;
  }
  return f.n >= MAX_FALLOS;
}
function registrarFallo(ip) {
  const f = fallosPorIp.get(ip);
  if (!f || Date.now() - f.desde > VENTANA_MS) fallosPorIp.set(ip, { n: 1, desde: Date.now() });
  else f.n++;
}

async function verificarTurnstile(token, ip) {
  if (!TURNSTILE_SECRET_KEY) return true;
  const limpio = String(token ?? "").trim();
  if (!limpio) return false;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);

  try {
    const formData = new URLSearchParams();
    formData.append("secret", TURNSTILE_SECRET_KEY);
    formData.append("response", limpio);
    if (ip) formData.append("remoteip", ip);

    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: formData,
      signal: controller.signal
    });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.success);
  } catch (err) {
    console.error("Error verificando Turnstile:", err.message);
    return false;
  } finally {
    clearTimeout(timeoutId);
  }
}

// Evita Formula Injection al abrir el .xlsx en Excel (=, +, -, @, tab, CR)
function sanitizarCeldaExcel(valor) {
  if (typeof valor !== "string") return valor;
  return /^[=+\-@\t\r]/.test(valor) ? `'${valor}` : valor;
}

if (!process.env.DATABASE_URL) {
  console.error("Falta la variable de entorno DATABASE_URL");
  process.exit(1);
}

// Si tu entorno valida el CA de Neon, define DB_SSL_REJECT_UNAUTHORIZED=true en Render
const sslRejectUnauthorized = process.env.DB_SSL_REJECT_UNAUTHORIZED === "true";

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: sslRejectUnauthorized }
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

await pool.query(`
  ALTER TABLE respuestas
    ADD COLUMN IF NOT EXISTS estado TEXT NOT NULL DEFAULT 'Abierto',
    ADD COLUMN IF NOT EXISTS grupo TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS servicio TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS categoria TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS subcategoria TEXT NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS solucion TEXT NOT NULL DEFAULT ''
`);

await pool.query(`
  CREATE SEQUENCE IF NOT EXISTS respuestas_consecutivo_seq;
  ALTER TABLE respuestas ADD COLUMN IF NOT EXISTS consecutivo INTEGER;
  UPDATE respuestas r
     SET consecutivo = o.base + o.rn
    FROM (
      SELECT id,
             row_number() OVER (ORDER BY creado_en, id) AS rn,
             (SELECT COALESCE(MAX(consecutivo), 0) FROM respuestas) AS base
        FROM respuestas
       WHERE consecutivo IS NULL
    ) o
   WHERE r.id = o.id;
  DO $$
  DECLARE m INTEGER;
  BEGIN
    SELECT COALESCE(MAX(consecutivo), 0) INTO m FROM respuestas;
    IF m > 0 THEN
      PERFORM setval(
        'respuestas_consecutivo_seq',
        GREATEST(m, (SELECT CASE WHEN is_called THEN last_value ELSE last_value - 1 END FROM respuestas_consecutivo_seq))
      );
    END IF;
  END $$;
  ALTER TABLE respuestas ALTER COLUMN consecutivo SET DEFAULT nextval('respuestas_consecutivo_seq');
  ALTER TABLE respuestas ALTER COLUMN consecutivo SET NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS respuestas_consecutivo_uidx ON respuestas (consecutivo);
`);

const ORIGENES_PERMITIDOS = new Set([
  "https://thetaker17.github.io",
  "http://127.0.0.1:5500",
  "http://localhost:5500",
  "http://localhost:3000"
]);

app.use(
  cors({
    origin(origen, cb) {
      if (!origen || ORIGENES_PERMITIDOS.has(origen)) return cb(null, true);
      cb(new Error("Origen no permitido por CORS"));
    }
  })
);
app.use(express.json({ limit: "20kb" }));

const PREFIJO_CASO = "CASO";
const CODIGO_SQL = `'${PREFIJO_CASO}-' || CASE WHEN consecutivo < 10000 THEN lpad(consecutivo::text, 4, '0') ELSE consecutivo::text END`;

const COLUMNAS = `
  id,
  consecutivo,
  ${CODIGO_SQL} AS "codigo",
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
const MAX_CLASIFICACION = 120;
const MAX_SOLUCION = 1500;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

app.post("/api/login", async (req, res) => {
  if (!USUARIOS.size) {
    return res.status(503).json({ error: "El acceso al dashboard no está configurado en el servidor" });
  }
  const ip = req.ip;
  if (estaBloqueada(ip)) {
    return res.status(429).json({ error: "Demasiados intentos fallidos. Espera unos minutos e intenta de nuevo." });
  }

  const captchaOk = await verificarTurnstile(req.body?.captchaToken, ip);
  if (!captchaOk) {
    registrarFallo(ip);
    return res.status(400).json({ error: "Verificación anti-bot inválida o expirada" });
  }

  const usuario = String(req.body?.usuario ?? "").trim().toLowerCase();
  const clave = String(req.body?.clave ?? "");
  const esperada = USUARIOS.get(usuario);
  const claveOk = iguales(clave, esperada ?? crypto.randomBytes(16).toString("hex"));

  if (esperada === undefined || !claveOk) {
    registrarFallo(ip);
    return res.status(401).json({ error: "Usuario o contraseña incorrectos" });
  }

  fallosPorIp.delete(ip);
  const { token, expiraEn } = crearToken(usuario);
  res.json({ token, usuario, expiraEn });
});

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

  const captchaOk = await verificarTurnstile(body.captchaToken, req.ip);
  if (!captchaOk) {
    return res.status(400).json({ error: "Verificación anti-bot inválida o expirada" });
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

// ---------- Consulta pública del caso por parte del usuario ----------
// Se exige número de caso Y el correo con el que se reportó (los números son consecutivos y
// fáciles de adivinar, el correo evita que alguien recorra casos ajenos).
// Solo se devuelven tres datos: número de caso, estado y solución (si existe).
// Nunca: nombre, correo, teléfono, área, resumen ni descripción.

function crearLimitador(max, ventanaMs) {
  const mapa = new Map();
  return {
    bloqueada(ip) {
      const f = mapa.get(ip);
      if (!f) return false;
      if (Date.now() - f.desde > ventanaMs) {
        mapa.delete(ip);
        return false;
      }
      return f.n >= max;
    },
    fallo(ip) {
      const f = mapa.get(ip);
      if (!f || Date.now() - f.desde > ventanaMs) mapa.set(ip, { n: 1, desde: Date.now() });
      else f.n++;
    }
  };
}
const limiteConsultas = crearLimitador(10, 15 * 60 * 1000);

app.post("/api/consulta", async (req, res) => {
  res.set("Cache-Control", "no-store");
  const body = req.body ?? {};
  const ip = req.ip;

  if (limiteConsultas.bloqueada(ip)) {
    return res.status(429).json({ error: "Demasiados intentos sin coincidencia. Espera unos minutos e intenta de nuevo." });
  }

  const digitos = String(body.caso ?? "").match(/\d+/);
  const correo = String(body.correo ?? "").trim().toLowerCase();
  if (!digitos || digitos[0].length > 9 || !correo || correo.length > 150) {
    return res.status(400).json({ error: "Ingresa tu número de caso (por ejemplo CASO-0012) y tu correo." });
  }

  const captchaOk = await verificarTurnstile(body.captchaToken, ip);
  if (!captchaOk) {
    return res.status(400).json({ error: "Verificación anti-bot inválida o expirada" });
  }

  try {
    const numero = parseInt(digitos[0], 10);
    // Se busca en la copia en memoria: no consume la base de datos
    const registros = await obtenerRegistros();
    const caso = registros.find((r) => r.consecutivo === numero);

    if (!caso || String(caso.correoCorporativo).trim().toLowerCase() !== correo) {
      limiteConsultas.fallo(ip);
      return res.status(404).json({ error: "No encontramos un caso con ese número y correo. Verifica los datos e intenta de nuevo." });
    }

    res.json({
      codigo: caso.codigo,
      estado: caso.estado === "Cerrado" ? "Cerrado" : "Abierto",
      solucion: caso.solucion || ""
    });
  } catch (err) {
    console.error("Error en consulta:", err);
    res.status(500).json({ error: "No se pudo consultar el caso en este momento. Intenta de nuevo." });
  }
});

app.patch("/api/respuestas/:id", requerirSesion, async (req, res) => {
  const id = String(req.params.id ?? "").trim();
  if (!UUID_RE.test(id)) return res.status(400).json({ error: "ID no válido" });

  const body = req.body ?? {};
  const cambios = {
    estado: undefined,
    grupo: undefined,
    servicio: undefined,
    categoria: undefined,
    subcategoria: undefined,
    solucion: undefined
  };
  let hayCambios = false;

  for (const campo of CAMPOS_EDITABLES) {
    if (!Object.prototype.hasOwnProperty.call(body, campo)) continue;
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

    cambios[campo] = valor;
    hayCambios = true;
  }

  if (!hayCambios) return res.status(400).json({ error: "No hay campos para actualizar" });

  try {
    const { rows } = await pool.query(
      `UPDATE respuestas
          SET estado = COALESCE($2, estado),
              grupo = COALESCE($3, grupo),
              servicio = COALESCE($4, servicio),
              categoria = COALESCE($5, categoria),
              subcategoria = COALESCE($6, subcategoria),
              solucion = COALESCE($7, solucion)
        WHERE id = $1::uuid
        RETURNING ${COLUMNAS}`,
      [
        id,
        cambios.estado ?? null,
        cambios.grupo ?? null,
        cambios.servicio ?? null,
        cambios.categoria ?? null,
        cambios.subcategoria ?? null,
        cambios.solucion ?? null
      ]
    );
    if (!rows.length) return res.status(404).json({ error: "Caso no encontrado" });
    const actualizado = rows[0];
    console.log(`Caso ${actualizado.codigo} actualizado por ${req.usuario}`);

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

app.get("/api/respuestas/clasificadas", requerirSesion, async (_req, res) => {
  try {
    const registros = await obtenerRegistros();
    const grupos = registros.reduce((acc, item) => {
      const key = item.area || "Sin área";
      acc[key] ??= [];
      acc[key].push(item);
      return acc;
    }, {});
    res.json(grupos);
  } catch (err) {
    console.error("Error al consultar casos:", err);
    res.status(500).json({ error: "No se pudieron cargar los casos" });
  }
});

app.get("/api/export.xlsx", requerirSesion, async (_req, res) => {
  try {
    const registros = await obtenerRegistros();
    const filas = registros.map(({ id, consecutivo, codigo, ...resto }) => {
      const limpia = { codigo };
      for (const [k, v] of Object.entries(resto)) {
        limpia[k] = sanitizarCeldaExcel(v);
      }
      return limpia;
    });

    const hoja = XLSX.utils.json_to_sheet(filas);
    const libro = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(libro, hoja, "Fallas");

    const buffer = XLSX.write(libro, { type: "buffer", bookType: "xlsx" });
    res.setHeader("Content-Disposition", 'attachment; filename="fallas.xlsx"');
    res.setHeader(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    );
    res.send(buffer);
  } catch (err) {
    console.error("Error al exportar:", err);
    res.status(500).json({ error: "No se pudo generar el archivo Excel" });
  }
});

app.use((err, _req, res, _next) => {
  if (err?.message === "Origen no permitido por CORS") {
    return res.status(403).json({ error: err.message });
  }
  console.error(err);
  res.status(500).json({ error: "Error interno del servidor" });
});

app.listen(PORT, () => {
  console.log(`API lista en http://localhost:${PORT}`);
});