import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import cors from "cors";
import express from "express";
import XLSX from "xlsx";

const app = express();
const PORT = process.env.PORT || 3000;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(__dirname, "data", "respuestas.json");

app.use(cors());
app.use(express.json());

async function leerDatos() {
  try {
    const raw = await fs.readFile(DATA_FILE, "utf8");
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

app.post("/api/respuestas", async (req, res) => {
  const { nombre, categoria, detalle } = req.body ?? {};
  if (!nombre || !categoria) {
    return res.status(400).json({ error: "nombre y categoria son obligatorios" });
  }

  const registros = await leerDatos();
  const nuevo = {
    id: crypto.randomUUID(),
    nombre: String(nombre).trim(),
    categoria: String(categoria).trim(),
    detalle: String(detalle ?? "").trim(),
    creadoEn: new Date().toISOString()
  };

  registros.push(nuevo);
  await fs.mkdir(path.dirname(DATA_FILE), { recursive: true });
  await fs.writeFile(DATA_FILE, JSON.stringify(registros, null, 2), "utf8");

  res.status(201).json(nuevo);
});

app.get("/api/respuestas/clasificadas", async (_req, res) => {
  const registros = await leerDatos();
  const grupos = registros.reduce((acc, item) => {
    const key = item.categoria || "Sin categoría";
    acc[key] ??= [];
    acc[key].push(item);
    return acc;
  }, {});
  res.json(grupos);
});

app.get("/api/export.xlsx", async (_req, res) => {
  const registros = await leerDatos();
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

app.listen(PORT, () => {
  console.log(`API lista en http://localhost:${PORT}`);
});