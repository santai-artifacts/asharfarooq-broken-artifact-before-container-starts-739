import Database from "bun:sqlite";
import Anthropic from "@anthropic-ai/sdk";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

// --- Database setup ---------------------------------------------------------
const dbPath = process.env.DATABASE_URL || "./data/app.db";
mkdirSync(dirname(dbPath), { recursive: true });
const db = new Database(dbPath);
db.exec(`
  CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    calories INTEGER NOT NULL,
    meal TEXT NOT NULL DEFAULT 'snack',
    day TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
`);
// Seed a default daily goal if none exists.
db.query(
  `INSERT OR IGNORE INTO settings (key, value) VALUES ('goal', '2000')`,
).run();

// --- Optional AI calorie estimation (via Hub broker) ------------------------
const aiEnabled = Boolean(process.env.SANTAI_AI_BASE_URL);
const ai = aiEnabled
  ? new Anthropic({
      baseURL: process.env.SANTAI_AI_BASE_URL,
      apiKey: process.env.SANTAI_AI_TOKEN || "placeholder",
    })
  : null;

async function estimateCalories(description: string): Promise<number | null> {
  if (!ai) return null;
  try {
    const msg = await ai.messages.create({
      model: "anthropic-claude-bedrock4.5-haiku",
      max_tokens: 64,
      messages: [
        {
          role: "user",
          content: `Estimate the total calories for this food: "${description}". Reply with ONLY a whole number, no words or units.`,
        },
      ],
    });
    const text = msg.content
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("");
    const n = parseInt(text.replace(/[^0-9]/g, ""), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

// --- Helpers ----------------------------------------------------------------
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

const publicDir = `${import.meta.dir}/public`;

// --- Server -----------------------------------------------------------------
export default {
  port: process.env.PORT || 3000,
  async fetch(req: Request) {
    const { pathname } = new URL(req.url);
    const method = req.method;

    // API: list entries for a given day (?day=YYYY-MM-DD)
    if (pathname === "/api/entries" && method === "GET") {
      const day =
        new URL(req.url).searchParams.get("day") ||
        new Date().toISOString().slice(0, 10);
      const rows = db
        .query(
          `SELECT id, name, calories, meal, day FROM entries WHERE day = ? ORDER BY id DESC`,
        )
        .all(day);
      const goal = (
        db.query(`SELECT value FROM settings WHERE key = 'goal'`).get() as
          | { value: string }
          | undefined
      )?.value;
      return json({ entries: rows, goal: Number(goal || 2000) });
    }

    // API: add an entry
    if (pathname === "/api/entries" && method === "POST") {
      const body = (await req.json()) as {
        name?: string;
        calories?: number;
        meal?: string;
        day?: string;
      };
      const name = (body.name || "").trim();
      const calories = Math.round(Number(body.calories));
      const meal = ["breakfast", "lunch", "dinner", "snack"].includes(
        body.meal || "",
      )
        ? body.meal!
        : "snack";
      const day = body.day || new Date().toISOString().slice(0, 10);
      if (!name || !Number.isFinite(calories) || calories <= 0) {
        return json({ error: "Provide a food name and positive calories." }, 400);
      }
      const info = db
        .query(
          `INSERT INTO entries (name, calories, meal, day) VALUES (?, ?, ?, ?)`,
        )
        .run(name, calories, meal, day);
      return json({
        id: info.lastInsertRowid,
        name,
        calories,
        meal,
        day,
      });
    }

    // API: delete an entry
    if (pathname.startsWith("/api/entries/") && method === "DELETE") {
      const id = Number(pathname.split("/").pop());
      db.query(`DELETE FROM entries WHERE id = ?`).run(id);
      return json({ ok: true });
    }

    // API: update daily goal
    if (pathname === "/api/goal" && method === "POST") {
      const body = (await req.json()) as { goal?: number };
      const goal = Math.round(Number(body.goal));
      if (!Number.isFinite(goal) || goal <= 0) {
        return json({ error: "Goal must be a positive number." }, 400);
      }
      db.query(
        `INSERT INTO settings (key, value) VALUES ('goal', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(String(goal));
      return json({ goal });
    }

    // API: AI calorie estimate
    if (pathname === "/api/estimate" && method === "POST") {
      const body = (await req.json()) as { name?: string };
      const name = (body.name || "").trim();
      if (!name) return json({ error: "Provide a food name." }, 400);
      const calories = await estimateCalories(name);
      if (calories == null) {
        return json({ error: "unavailable" }, 503);
      }
      return json({ calories });
    }

    // Static files
    const filePath = `${publicDir}${pathname === "/" ? "/index.html" : pathname}`;
    const file = Bun.file(filePath);
    if (await file.exists()) return new Response(file);

    return new Response("Not found", { status: 404 });
  },
};
