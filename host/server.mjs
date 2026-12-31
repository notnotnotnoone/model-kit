// HTTP + SSE edge for the Model Kit reference host, plus the static Flight Deck UI.
// Run directly: node host/server.mjs [--port 4317] [--db path] [--no-poll] [--poll-ms N] [--host 127.0.0.1]
import http from "node:http";
import { readFileSync, existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BrokerService, PRIORS_POLL_MS, PRIORS_POLL_MIN_MS } from "./service.mjs";
import * as mk from "../src/index.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = join(HERE, "public");
const STATIC_FILES = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
  "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
};
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function sendJson(res, status, data) {
  const text = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON body must be an object.");
    return parsed;
  } catch (err) {
    if (err instanceof SyntaxError) throw new Error("Invalid JSON body.");
    throw err;
  }
}

function route(service, method, pathname, body) {
  if (method === "GET") {
    if (pathname === "/api/health") return service.health();
    if (pathname === "/api/snapshot") return service.snapshot();
    if (pathname === "/api/state") return service.exportState();
    if (pathname === "/api/priors/polls") return { polls: service.store.recentPolls(40) };
    return undefined;
  }
  if (method === "POST") {
    let m;
    if (pathname === "/api/cap") return service.setCap(body.capUsd);
    if (pathname === "/api/meter") return service.addMeterSample(body);
    if (pathname === "/api/spend") return service.recordSpend(body);
    if (pathname === "/api/leases/admit") return service.admitLease(body);
    if ((m = pathname.match(/^\/api\/leases\/([^/]+)\/(evaluate|switch|renew|release)$/))) {
      const id = decodeURIComponent(m[1]);
      if (m[2] === "evaluate") return service.evaluateLease(id);
      if (m[2] === "switch") return service.switchLease(id, body);
      if (m[2] === "renew") return service.renewLease(id, body.ttlMs);
      return service.releaseLease(id);
    }
    if ((m = pathname.match(/^\/api\/signals\/([^/]+)\/(ack|resolve)$/))) {
      const id = decodeURIComponent(m[1]);
      return m[2] === "ack" ? service.acknowledgeSignal(id) : service.resolveSignal(id);
    }
    if (pathname === "/api/investigate") return service.investigate(body);
    if (pathname === "/api/verdict") return service.applyVerdict(body);
    if (pathname === "/api/priors/refresh") return service.pollPriorsNow();
    if (pathname === "/api/priors/mode") return service.setPriorsMode(body.mode);
    if (pathname === "/api/sim/advance") return service.advance(body);
    if (pathname === "/api/clock") return service.setClock(body);
    if (pathname === "/api/state") return service.importState(body);
    if (pathname === "/api/reset") return service.reset();
    if (pathname === "/api/scheduler/tick") return service.runSchedulerTick();
    return undefined;
  }
  return undefined;
}

/**
 * Create the host: one BrokerService (single writer), HTTP API, SSE change stream and static UI.
 * @param {object} [options] BrokerService options + { port, host, publicDir }.
 */
export async function createDeckServer(options = {}) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 4317;
  const publicDir = options.publicDir ?? PUBLIC_DIR;
  const service = new BrokerService(options);
  const sseClients = new Set();

  const broadcast = (payload) => {
    const frame = `event: change\ndata: ${JSON.stringify({ ...payload, clock: service.now() })}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(frame);
      } catch {
        sseClients.delete(res);
      }
    }
  };
  const offChange = service.onChange(broadcast);
  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(": ping\n\n");
      } catch {
        sseClients.delete(res);
      }
    }
  }, 15_000);
  heartbeat.unref?.();

  const server = http.createServer(async (req, res) => {
    let pathname = "/";
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      pathname = url.pathname;
      const method = req.method ?? "GET";

      if (method === "GET" && pathname === "/api/stream") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, clock: service.now() })}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (method === "GET" && pathname === "/favicon.ico") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === "GET" && STATIC_FILES[pathname]) {
        const file = join(publicDir, STATIC_FILES[pathname].file);
        if (!existsSync(file)) throw Object.assign(new Error("Not found"), { status: 404 });
        const body = readFileSync(file);
        res.writeHead(200, { "Content-Type": STATIC_FILES[pathname].type, "Cache-Control": "no-cache", "Content-Length": body.length });
        res.end(body);
        return;
      }

      if (pathname.startsWith("/api/")) {
        const body = method === "GET" ? {} : await readJsonBody(req);
        const result = await route(service, method, pathname, body);
        if (result === undefined) {
          sendJson(res, 404, { error: `No such endpoint: ${method} ${pathname}` });
          return;
        }
        sendJson(res, 200, result === undefined ? { ok: true } : result);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (err) {
      const status = Number.isInteger(err?.status) ? err.status : 400;
      sendJson(res, status, { error: err?.message ? String(err.message) : "Request failed." });
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(port, host, resolveListen);
  });
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;

  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    clearInterval(heartbeat);
    offChange();
    for (const client of sseClients) {
      try {
        client.end();
      } catch {
        // Already gone.
      }
    }
    sseClients.clear();
    await new Promise((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    });
    await service.close();
  };

  return { server, service, url: `http://${displayHost}:${actualPort}`, port: actualPort, host, close };
}

// ----------------------------------------------------------------------------- CLI

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--no-poll") out.pollEnabled = false;
    else if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg === "--port") out.port = Number(argv[++i]);
    else if (arg === "--host") out.host = argv[++i];
    else if (arg === "--db") out.dbPath = argv[++i];
    else if (arg === "--poll-ms") out.pollMs = Number(argv[++i]);
    else if (arg === "--poll-url") out.priorsUrl = argv[++i];
    else if (arg.startsWith("--") && !arg.includes("=")) throw new Error(`Unknown option: ${arg}`);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Model Kit Flight Deck — reference host
Usage: node host/server.mjs [options]
  --port <n>        HTTP port (default 4317, env DECK_PORT)
  --host <addr>     Bind address (default 127.0.0.1, env DECK_HOST)
  --db <path>       SQLite file (default host/data/deck.sqlite, env DECK_DB)
  --poll-ms <n>     Priors poll interval in ms (default 6h, env DECK_PRIORS_POLL_MS, min 5s)
  --poll-url <url>  Priors endpoint (default ${mk.PRIORS_API_URL})
  --no-poll         Disable automatic Priors polling (env DECK_PRIORS_POLL=off)
  -h, --help        Show this help`);
    return;
  }
  const env = process.env;
  const port = args.port ?? (env.DECK_PORT ? Number(env.DECK_PORT) : 4317);
  const host = args.host ?? env.DECK_HOST ?? "127.0.0.1";
  const dbPath = resolve(args.dbPath ?? env.DECK_DB ?? join(HERE, "data", "deck.sqlite"));
  const pollEnabled = args.pollEnabled !== false && env.DECK_PRIORS_POLL !== "off" && env.DECK_PRIORS_POLL !== "0";
  const envPollMs = env.DECK_PRIORS_POLL_MS ? Number(env.DECK_PRIORS_POLL_MS) : NaN;
  const pollMs = Math.max(PRIORS_POLL_MIN_MS, args.pollMs ?? (Number.isFinite(envPollMs) ? envPollMs : PRIORS_POLL_MS));
  const schedulerMs = env.DECK_SCHEDULER_MS ? Math.max(1000, Number(env.DECK_SCHEDULER_MS)) : 5000;
  const deck = await createDeckServer({
    port,
    host,
    dbPath,
    pollEnabled,
    pollMs,
    schedulerMs,
    priorsUrl: args.priorsUrl ?? env.DECK_PRIORS_URL ?? mk.PRIORS_API_URL,
  });
  const fmtHours = (ms) => (ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(ms % 3_600_000 === 0 ? 0 : 1)}h` : ms >= 60_000 ? `${Math.round(ms / 60_000)}m` : `${ms}ms`);
  console.log("Model Kit Flight Deck");
  console.log(`  url        ${deck.url}`);
  console.log(`  database   ${dbPath}`);
  console.log(`  priors     ${pollEnabled ? `polling ${deck.service.priorsUrl} every ${fmtHours(pollMs)} (first poll on start)` : "automatic polling disabled"}`);
  console.log(`  scheduler  every ${fmtHours(schedulerMs)} | simulated clock ${new Date(deck.service.now()).toISOString()}`);
  console.log("  world      simulated providers/apps; press Ctrl+C to stop");
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await deck.close();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();

if (isDirectRun) {
  main().catch((err) => {
    console.error("Flight Deck failed to start:", err?.message ?? err);
    process.exit(1);
  });
}
