const fs = require("fs");
const path = require("path");
const pg = require("pg");

const defaultConfig = require("./config/default.json").db;
let localConfig = {};
try { localConfig = require("./config/local.json").db || {}; } catch (e) { localConfig = {}; }
const config = Object.assign({}, defaultConfig, localConfig);
if (process.env.DB_PASSWORD) config.password = process.env.DB_PASSWORD;
if (process.env.DB_HOST) config.host = process.env.DB_HOST;
if (process.env.DB_USER) config.user = process.env.DB_USER;
if (process.env.DB_NAME) config.database = process.env.DB_NAME;
process.env.TZ = config.timezone || "Asia/Kolkata";

pg.types.setTypeParser(20, Number);
pg.types.setTypeParser(16, value => value === "t" || value === "true" ? 1 : 0);

const caPath = path.resolve(__dirname, config.ssl_ca);
if (!fs.existsSync(caPath)) throw new Error(`PostgreSQL TLS CA not found: ${caPath}`);

const pool = new pg.Pool({
  host: config.host,
  port: Number(config.port),
  user: config.user,
  password: config.password,
  database: config.database,
  max: Number(config.pool_size || 10),
  idleTimeoutMillis: Number(config.idle_timeout_ms || 30000),
  connectionTimeoutMillis: Number(config.connection_timeout_ms || 10000),
  options: `-c timezone=${config.timezone || "Asia/Kolkata"}`,
  ssl: { ca: fs.readFileSync(caPath, "utf8"), rejectUnauthorized: true },
});

pool.on("error", error => console.error("PostgreSQL pool error:", error));

const identityColumns = { appointments: "id", feedback: "id" };
const originalCase = {
  patientname: "patientName",
  datetime: "dateTime",
  visitdate: "visitDate",
  serviceused: "serviceUsed",
  overallexperience: "overallExperience",
  waitingtime: "waitingTime",
  staffinteraction: "staffInteraction",
  concernexplained: "concernExplained",
  whatworkedwell: "whatWorkedWell",
  whattoimprove: "whatToImprove",
};

function convertPlaceholders(sql) {
  let output = "";
  let parameter = 0;
  let state = "normal";
  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    const next = sql[i + 1];
    if (state === "line") { output += char; if (char === "\n") state = "normal"; continue; }
    if (state === "block") { output += char; if (char === "*" && next === "/") { output += next; i++; state = "normal"; } continue; }
    if (state === "single" || state === "double") {
      output += char;
      if (char === "\\") { output += next || ""; i++; continue; }
      if (char === next) { output += next; i++; continue; }
      if (char === (state === "single" ? "'" : '"')) state = "normal";
      continue;
    }
    if (char === "'") { state = "single"; output += char; continue; }
    if (char === '"') { state = "double"; output += char; continue; }
    if (char === "-" && next === "-") { state = "line"; output += char + next; i++; continue; }
    if (char === "/" && next === "*") { state = "block"; output += char + next; i++; continue; }
    if (char === "?") { output += `$${++parameter}`; continue; }
    output += char;
  }
  return output;
}

function prepare(sql, values = []) {
  const table = sql.match(/^\s*INSERT\s+INTO\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/i)?.[1]?.toLowerCase();
  const identityColumn = table ? identityColumns[table] : undefined;
  let output = convertPlaceholders(sql);
  if (identityColumn && !/\bRETURNING\b/i.test(output)) {
    const suffix = output.match(/;\s*$/)?.[0] || "";
    const body = suffix ? output.slice(0, -suffix.length) : output;
    output = `${body.trimEnd()} RETURNING ${identityColumn} AS "insertId"${suffix}`;
  }
  return { sql: output, values, identityColumn };
}

function restoreCase(rows) {
  return rows.map(row => {
    const output = { ...row };
    for (const [lower, original] of Object.entries(originalCase)) {
      if (Object.prototype.hasOwnProperty.call(output, lower) && !Object.prototype.hasOwnProperty.call(output, original)) {
        output[original] = output[lower];
        delete output[lower];
      }
    }
    return output;
  });
}

function shape(result, sql, identityColumn) {
  const rows = restoreCase(result.rows || []);
  if (/^\s*(?:SELECT|WITH)\b/i.test(sql)) return rows;
  return {
    affectedRows: result.rowCount || 0,
    insertId: rows[0]?.insertId ?? (identityColumn ? rows[0]?.[identityColumn] : undefined) ?? 0,
    rowCount: result.rowCount || 0,
    rows,
  };
}

const promisePool = {
  query: async (sql, values = []) => {
    const prepared = prepare(sql, values);
    const result = await pool.query(prepared.sql, prepared.values);
    return [shape(result, prepared.sql, prepared.identityColumn), result.fields || []];
  },
  end: () => pool.end(),
};

pool.query("SELECT 1")
  .then(() => console.log("✅ Connected to PostgreSQL database successfully"))
  .catch(error => console.error("❌ PostgreSQL connection failed:", error.message));

module.exports = { query: promisePool.query, promise: () => promisePool, end: () => pool.end() };
