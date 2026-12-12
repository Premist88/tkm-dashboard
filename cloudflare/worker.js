const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
  });
}

function textResponse(body) {
  return new Response(body, {
    headers: { ...cors, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }
  });
}

async function readInput(request) {
  const type = request.headers.get("content-type") || "";
  if (type.includes("application/json")) return await request.json();
  if (type.includes("application/x-www-form-urlencoded")) {
    const raw = await request.text();
    return Object.fromEntries(new URLSearchParams(raw).entries());
  }
  return {};
}

function authorized(request, env) {
  const supplied = request.headers.get("Authorization") || "";
  return Boolean(env.SERVER_SECRET) && supplied === \`Bearer \${env.SERVER_SECRET}\`;
}

function validToken(token) {
  return typeof token === "string" && /^[a-f0-9]{32}$/i.test(token);
}

function validSteamId(id) {
  return typeof id === "string" && /^\\d{15,20}$/.test(id);
}

function parseJson(value) {
  try { return JSON.parse(value); } catch (_) { return null; }
}

async function kvGet(env, key) {
  if (!env.TKM_DATA) return null;
  return await env.TKM_DATA.get(key);
}

async function getSession(env, token) {
  const row = await env.TKM_DB.prepare(
    "SELECT steamid, updated, expires_at FROM player_sessions WHERE token = ? AND expires_at > ?"
  ).bind(token, Date.now()).first();

  if (row) return { token, steamid: row.steamid, updated: row.updated };

  // Read-only compatibility for sessions created before the D1 migration.
  const legacy = await kvGet(env, \`player:\${token}\`);
  const parsed = legacy ? parseJson(legacy) : null;
  if (parsed && validSteamId(parsed.steamid) && Number(parsed.updated) > Date.now() - 86400000) {
    return parsed;
  }
  return null;
}

export default {
  async fetch(request, env) {
    try {
      if (request.method === "OPTIONS") return new Response(null, { headers: cors });

      if (!env.TKM_DB) {
        console.error("TKM D1 binding TKM_DB is missing");
        return json({ error: "Database is not configured" }, 503);
      }

      const url = new URL(request.url);
      const now = Date.now();

      if (url.pathname === "/health" && request.method === "GET") {
        return json({ ok: true, service: "TKM dashboard bridge", queueProtocol: "ack-v1", dataApi: "v1", storage: "d1" });
      }

      if (url.pathname === "/api/register" && request.method === "POST") {
        if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
        const { token, steamid } = await readInput(request);
        if (!validToken(token) || !validSteamId(steamid)) return json({ error: "Invalid token or SteamID64" }, 400);

        await env.TKM_DB.prepare(
          "INSERT INTO player_sessions (token, steamid, updated, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET steamid = excluded.steamid, updated = excluded.updated, expires_at = excluded.expires_at"
        ).bind(token, steamid, now, now + 86400000).run();

        return json({ ok: true });
      }

      if (url.pathname === "/api/command" && request.method === "POST") {
        const { token, command } = await readInput(request);
        if (!validToken(token)) return json({ error: "Invalid session" }, 401);
        if (!["join", "spectate"].includes(command)) return json({ error: "Command not allowed" }, 400);
        if (!await getSession(env, token)) return json({ error: "Session expired; reopen the dashboard in game" }, 401);

        await env.TKM_DB.prepare("DELETE FROM command_queue WHERE created < ?")
          .bind(now - 86400000).run();
        const count = await env.TKM_DB.prepare("SELECT COUNT(*) AS total FROM command_queue")
          .first();
        if (Number(count?.total || 0) >= 100) return json({ error: "Command queue is full; try again shortly" }, 429);

        const id = crypto.randomUUID();
        await env.TKM_DB.prepare(
          "INSERT INTO command_queue (id, token, command, created) VALUES (?, ?, ?, ?)"
        ).bind(id, token, command, now).run();

        return json({ ok: true, queued: true, requestId: id });
      }

      if (url.pathname === "/api/poll" && request.method === "GET") {
        if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);

        await env.TKM_DB.prepare("DELETE FROM command_queue WHERE created < ?")
          .bind(now - 86400000).run();
        const result = await env.TKM_DB.prepare(
          "SELECT id, token, command FROM command_queue WHERE created >= ? ORDER BY created ASC LIMIT 100"
        ).bind(now - 86400000).all();

        const lines = (result.results || [])
          .filter(item => validToken(item.token) && ["join", "spectate"].includes(item.command))
          .map(item => \`\${item.token}|\${item.command}|\${item.id}\`);

        return textResponse(lines.join("\\n"));
      }

      if (url.pathname === "/api/ack" && request.method === "POST") {
        if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
        const { id } = await readInput(request);
        if (typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id)) return json({ error: "Invalid request id" }, 400);

        const result = await env.TKM_DB.prepare("DELETE FROM command_queue WHERE id = ?")
          .bind(id).run();
        const acknowledged = Number(result.meta?.changes || 0) > 0;
        return json({ ok: true, acknowledged });
      }

      if (url.pathname === "/api/live" && request.method === "POST") {
        if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
        const body = await readInput(request);
        let data = body;
        if (body && typeof body.snapshot === "string") {
          data = parseJson(body.snapshot);
          if (!data) return json({ error: "Invalid snapshot JSON" }, 400);
        }

        if (!data || !Array.isArray(data.players) || data.players.length > 128 ||
            typeof data.map !== "string" || typeof data.mode !== "string" ||
            !Number.isInteger(data.maxPlayers) || data.maxPlayers < 1 || data.maxPlayers > 128) {
          return json({ error: "Invalid live snapshot" }, 400);
        }

        const players = data.players.map(p => ({
          name: String(p.name || "Player").slice(0, 64),
          team: Number.isInteger(p.team) ? p.team : 0,
          state: p.state === "spectating" ? "spectating" : "playing"
        }));
        const snapshot = {
          map: data.map.slice(0, 64),
          mode: data.mode.slice(0, 32),
          maxPlayers: data.maxPlayers,
          players,
          playerCount: players.length,
          updated: now
        };

        await env.TKM_DB.prepare(
          "INSERT INTO live_snapshot (id, payload, updated) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated = excluded.updated"
        ).bind(JSON.stringify(snapshot), now).run();

        return json({ ok: true, playerCount: players.length });
      }

      if (url.pathname === "/api/live" && request.method === "GET") {
        const row = await env.TKM_DB.prepare(
          "SELECT payload, updated FROM live_snapshot WHERE id = 1"
        ).first();

        if (row && Number(row.updated) > now - 60000) {
          const snapshot = parseJson(row.payload);
          if (snapshot) return json({ ok: true, online: true, ...snapshot });
        }

        // Read-only fallback during rollout; old KV values expire naturally.
        const legacy = await kvGet(env, "public:live");
        const snapshot = legacy ? parseJson(legacy) : null;
        if (snapshot && Number(snapshot.updated) > now - 60000) {
          return json({ ok: true, online: true, ...snapshot });
        }
        return json({ ok: true, online: false, players: [], playerCount: 0 });
      }

      if (url.pathname === "/api/personal" && request.method === "POST") {
        if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
        const body = await readInput(request);
        let data = body;
        if (body && typeof body.snapshot === "string") {
          data = parseJson(body.snapshot);
          if (!data) return json({ error: "Invalid personal snapshot JSON" }, 400);
        }
        if (!data || !Array.isArray(data.players) || data.players.length > 128) {
          return json({ error: "Invalid personal stats snapshot" }, 400);
        }

        let saved = 0;
        const statement = env.TKM_DB.prepare(
          "INSERT INTO personal_stats (steamid, payload, updated, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(steamid) DO UPDATE SET payload = excluded.payload, updated = excluded.updated, expires_at = excluded.expires_at"
        );

        for (const p of data.players) {
          if (!p || !validSteamId(p.steamid64)) continue;
          const number = key => Math.max(0, Math.floor(Number(p[key]) || 0));
          const name = String(p.name || "Player").replace(/[<>]/g, "").slice(0, 64);
          const stats = {
            name,
            publicPoints: number("publicPoints"),
            competitivePoints: number("competitivePoints"),
            kills: number("kills"),
            deaths: number("deaths"),
            headshots: number("headshots"),
            wins: number("wins"),
            losses: number("losses"),
            matches: number("matches"),
            bestStreak: number("bestStreak"),
            playtime: number("playtime"),
            publicRank: String(p.publicRank || "Recruit").slice(0, 24),
            competitiveRank: String(p.competitiveRank || "Recruit").slice(0, 24),
            updated: now
          };

          await statement.bind(p.steamid64, JSON.stringify(stats), now, now + 120000).run();
          saved++;
        }

        await env.TKM_DB.prepare("DELETE FROM personal_stats WHERE expires_at < ?")
          .bind(now).run();

        return json({ ok: true, saved });
      }

      if (url.pathname === "/api/rankings" && request.method === "POST") {
        if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
        const body = await readInput(request);
        let data = body;
        if (body && typeof body.snapshot === "string") {
          data = parseJson(body.snapshot);
          if (!data) return json({ error: "Invalid ranking snapshot JSON" }, 400);
        }
        if (!data || !Array.isArray(data.publicTop) || !Array.isArray(data.competitiveTop) ||
            data.publicTop.length > 10 || data.competitiveTop.length > 10) {
          return json({ error: "Invalid ranking snapshot" }, 400);
        }

        const clean = list => list.map((p, i) => ({
          position: i + 1,
          name: String(p.name || "Unknown").slice(0, 64),
          points: Math.max(0, Math.floor(Number(p.points) || 0)),
          rank: String(p.rank || "Recruit").slice(0, 24)
        }));
        const snapshot = {
          publicTop: clean(data.publicTop),
          competitiveTop: clean(data.competitiveTop),
          updated: now
        };

        await env.TKM_DB.prepare(
          "INSERT INTO ranking_snapshot (id, payload, updated) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated = excluded.updated"
        ).bind(JSON.stringify(snapshot), now).run();

        return json({ ok: true });
      }

      if (url.pathname === "/api/rankings" && request.method === "GET") {
        const row = await env.TKM_DB.prepare(
          "SELECT payload, updated FROM ranking_snapshot WHERE id = 1"
        ).first();

        if (row) {
          const snapshot = parseJson(row.payload);
          if (snapshot) return json({ ok: true, ...snapshot });
        }

        // Read-only fallback keeps the dashboard populated during migration.
        const legacy = await kvGet(env, "public:rankings");
        const snapshot = legacy ? parseJson(legacy) : null;
        return snapshot
          ? json({ ok: true, ...snapshot })
          : json({ ok: true, publicTop: [], competitiveTop: [], updated: null });
      }

      if (url.pathname === "/api/me" && request.method === "GET") {
        const supplied = request.headers.get("Authorization") || "";
        const token = supplied.startsWith("Bearer ") ? supplied.slice(7) : "";
        if (!validToken(token)) return json({ error: "Invalid session" }, 401);

        const player = await getSession(env, token);
        if (!player || !validSteamId(player.steamid)) return json({ error: "Session expired" }, 401);

        const row = await env.TKM_DB.prepare(
          "SELECT payload, updated, expires_at FROM personal_stats WHERE steamid = ? AND expires_at > ?"
        ).bind(player.steamid, now).first();

        if (row) {
          const stats = parseJson(row.payload);
          if (stats) return json({ ok: true, available: true, stats });
        }

        // Read-only compatibility for a short-lived legacy KV stats record.
        const legacy = await kvGet(env, \`private:stats:\${player.steamid}\`);
        const stats = legacy ? parseJson(legacy) : null;
        if (stats && Number(stats.updated) > now - 120000) {
          return json({ ok: true, available: true, stats });
        }

        return json({ ok: true, available: false, message: "Your stats will appear when you are connected to the server." });
      }

      return json({ error: "Not found" }, 404);
    } catch (error) {
      console.error("TKM Worker request failed:", error && error.stack ? error.stack : String(error));
      return json({ error: "Internal server error" }, 500);
    }
  }
};
