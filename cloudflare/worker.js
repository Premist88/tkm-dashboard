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
async function readInput(request) {
  const type = request.headers.get("content-type") || "";
  if (type.includes("application/json")) return await request.json();
  if (type.includes("application/x-www-form-urlencoded")) {
    // SteamWorks posts URL-encoded parameters. Parse the raw body directly;
    // Request.formData() can throw on malformed/edge-case bodies and turn a
    // normal bad request into an opaque Cloudflare HTTP 500.
    const raw = await request.text();
    return Object.fromEntries(new URLSearchParams(raw).entries());
  }
  return {};
}
function authorized(request, env) {
  const supplied = request.headers.get("Authorization") || "";
  return Boolean(env.SERVER_SECRET) && supplied === `Bearer ${env.SERVER_SECRET}`;
}
function validToken(token) {
  return typeof token === "string" && /^[a-f0-9]{32}$/i.test(token);
}
function validSteamId(id) {
  return typeof id === "string" && /^\d{15,20}$/.test(id);
}

export default {
  async fetch(request, env) {
    try {
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET")
      return json({ ok: true, service: "TKM dashboard bridge", queueProtocol: "ack-v1", dataApi: "v1" });

    if (url.pathname === "/api/register" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
      const { token, steamid } = await readInput(request);
      if (!validToken(token) || !validSteamId(steamid)) return json({ error: "Invalid token or SteamID64" }, 400);
      await env.TKM_DATA.put(`player:${token}`, JSON.stringify({ token, steamid, updated: Date.now() }), { expirationTtl: 86400 });
      return json({ ok: true });
    }

    // Keep the pending command queue in one KV value. This avoids KV.list(),
    // which has a much lower daily quota than ordinary KV reads.
    if (url.pathname === "/api/command" && request.method === "POST") {
      const { token, command } = await readInput(request);
      if (!validToken(token)) return json({ error: "Invalid session" }, 401);
      if (!["join", "spectate"].includes(command)) return json({ error: "Command not allowed" }, 400);
      if (!await env.TKM_DATA.get(`player:${token}`)) return json({ error: "Session expired; reopen the dashboard in game" }, 401);

      const queueKey = "queue:pending";
      let queue = [];
      const raw = await env.TKM_DATA.get(queueKey);
      if (raw) {
        try {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) queue = parsed;
        } catch (_) {}
      }
      // Bound the queue so stale or unacknowledged requests cannot grow indefinitely.
      queue = queue.filter(item =>
        item && validToken(item.token) &&
        /^[a-f0-9-]{36}$/i.test(item.id) &&
        ["join", "spectate"].includes(item.command) &&
        Number(item.created) > Date.now() - 86400000
      );
      if (queue.length >= 100) return json({ error: "Command queue is full; try again shortly" }, 429);

      const id = crypto.randomUUID();
      queue.push({ id, token, command, created: Date.now() });
      await env.TKM_DATA.put(queueKey, JSON.stringify(queue), { expirationTtl: 86400 });
      return json({ ok: true, queued: true, requestId: id });
    }

    if (url.pathname === "/api/poll" && request.method === "GET") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
      const raw = await env.TKM_DATA.get("queue:pending");
      const lines = [];
      if (raw) {
        try {
          const queue = JSON.parse(raw);
          if (Array.isArray(queue)) {
            for (const item of queue) {
              if (item && validToken(item.token) &&
                  /^[a-f0-9-]{36}$/i.test(item.id) &&
                  ["join", "spectate"].includes(item.command)) {
                lines.push(`${item.token}|${item.command}|${item.id}`);
              }
            }
          }
        } catch (_) {}
      }
      return new Response(lines.join("\n"), { headers: { ...cors, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    }

    if (url.pathname === "/api/ack" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
      const { id } = await readInput(request);
      if (typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id)) return json({ error: "Invalid request id" }, 400);

      const queueKey = "queue:pending";
      const raw = await env.TKM_DATA.get(queueKey);
      if (!raw) return json({ ok: true, acknowledged: false });
      let queue;
      try {
        queue = JSON.parse(raw);
      } catch (_) {
        return json({ error: "Queue data is invalid" }, 500);
      }
      if (!Array.isArray(queue)) return json({ error: "Queue data is invalid" }, 500);
      const remaining = queue.filter(item => item && item.id !== id);
      const acknowledged = remaining.length !== queue.length;
      if (acknowledged) {
        if (remaining.length) {
          await env.TKM_DATA.put(queueKey, JSON.stringify(remaining), { expirationTtl: 86400 });
        } else {
          await env.TKM_DATA.delete(queueKey);
        }
      }
      return json({ ok: true, acknowledged });
    }

    // Authenticated game-server snapshots. Public GET routes expose only sanitized game data.
    if (url.pathname === "/api/live" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
      const body = await readInput(request);
      let data = body;
      if (body && typeof body.snapshot === "string") { try { data = JSON.parse(body.snapshot); } catch (_) { return json({ error: "Invalid snapshot JSON" }, 400); } }
      if (!data || !Array.isArray(data.players) || data.players.length > 128 ||
          typeof data.map !== "string" || typeof data.mode !== "string" ||
          !Number.isInteger(data.maxPlayers) || data.maxPlayers < 1 || data.maxPlayers > 128)
        return json({ error: "Invalid live snapshot" }, 400);
      const players = data.players.map(p => ({
        name: String(p.name || "Player").slice(0, 64),
        team: Number.isInteger(p.team) ? p.team : 0,
        state: p.state === "spectating" ? "spectating" : "playing"
      }));
      const snapshot = {
        map: data.map.slice(0, 64), mode: data.mode.slice(0, 32),
        maxPlayers: data.maxPlayers, players, playerCount: players.length,
        updated: Date.now()
      };
      await env.TKM_DATA.put("public:live", JSON.stringify(snapshot), { expirationTtl: 60 });
      return json({ ok: true, playerCount: players.length });
    }
    if (url.pathname === "/api/live" && request.method === "GET") {
      const raw = await env.TKM_DATA.get("public:live");
      if (!raw) return json({ ok: true, online: false, players: [], playerCount: 0 });
      return json({ ok: true, online: true, ...JSON.parse(raw) });
    }

    // Private per-player statistics. The server submits SteamID64 keys; browsers never receive those IDs.
    if (url.pathname === "/api/personal" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
      const body = await readInput(request);
      let data = body;
      if (body && typeof body.snapshot === "string") { try { data = JSON.parse(body.snapshot); } catch (_) { return json({ error: "Invalid personal snapshot JSON" }, 400); } }
      if (!data || !Array.isArray(data.players) || data.players.length > 128)
        return json({ error: "Invalid personal stats snapshot" }, 400);
      let saved = 0;
      for (const p of data.players) {
        if (!p || !validSteamId(p.steamid64)) continue;
        const number = key => Math.max(0, Math.floor(Number(p[key]) || 0));
        const name = String(p.name || "Player").replace(/[<>]/g, "").slice(0, 64);
        const stats = {
          name,
          publicPoints: number("publicPoints"), competitivePoints: number("competitivePoints"),
          kills: number("kills"), deaths: number("deaths"), headshots: number("headshots"),
          wins: number("wins"), losses: number("losses"), matches: number("matches"),
          bestStreak: number("bestStreak"), playtime: number("playtime"),
          publicRank: String(p.publicRank || "Recruit").slice(0, 24),
          competitiveRank: String(p.competitiveRank || "Recruit").slice(0, 24),
          updated: Date.now()
        };
        await env.TKM_DATA.put(`private:stats:${p.steamid64}`, JSON.stringify(stats), { expirationTtl: 120 });
        saved++;
      }
      return json({ ok: true, saved });
    }

    // Ranking snapshots are generated by the existing TKM Ranking plugin; this endpoint never changes scores.
    if (url.pathname === "/api/rankings" && request.method === "POST") {
      if (!authorized(request, env)) return json({ error: "Unauthorized" }, 401);
      const body = await readInput(request);
      let data = body;
      if (body && typeof body.snapshot === "string") { try { data = JSON.parse(body.snapshot); } catch (_) { return json({ error: "Invalid ranking snapshot JSON" }, 400); } }
      if (!data || !Array.isArray(data.publicTop) || !Array.isArray(data.competitiveTop) ||
          data.publicTop.length > 10 || data.competitiveTop.length > 10)
        return json({ error: "Invalid ranking snapshot" }, 400);
      const clean = list => list.map((p, i) => ({
        position: i + 1, name: String(p.name || "Unknown").slice(0, 64),
        points: Math.max(0, Math.floor(Number(p.points) || 0)),
        rank: String(p.rank || "Recruit").slice(0, 24)
      }));
      const snapshot = { publicTop: clean(data.publicTop), competitiveTop: clean(data.competitiveTop), updated: Date.now() };
      await env.TKM_DATA.put("public:rankings", JSON.stringify(snapshot), { expirationTtl: 86400 });
      return json({ ok: true });
    }
    if (url.pathname === "/api/rankings" && request.method === "GET") {
      const raw = await env.TKM_DATA.get("public:rankings");
      return raw ? json({ ok: true, ...JSON.parse(raw) }) : json({ ok: true, publicTop: [], competitiveTop: [], updated: null });
    }

    // Personal stats are returned only for the SteamID64 bound to this private dashboard session.
    if (url.pathname === "/api/me" && request.method === "GET") {
      const supplied = request.headers.get("Authorization") || "";
      const token = supplied.startsWith("Bearer ") ? supplied.slice(7) : "";
      if (!validToken(token)) return json({ error: "Invalid session" }, 401);
      const session = await env.TKM_DATA.get(`player:${token}`);
      if (!session) return json({ error: "Session expired" }, 401);
      let player;
      try { player = JSON.parse(session); } catch (_) { return json({ error: "Invalid player session" }, 401); }
      if (!validSteamId(player.steamid)) return json({ error: "Invalid player session" }, 401);
      const raw = await env.TKM_DATA.get(`private:stats:${player.steamid}`);
      if (!raw) return json({ ok: true, available: false, message: "Your stats will appear when you are connected to the server." });
      return json({ ok: true, available: true, stats: JSON.parse(raw) });
    }
    return json({ error: "Not found" }, 404);
    } catch (error) {
      // Keep the client response generic; the detailed cause is available in
      // Cloudflare Worker Logs for diagnosis without exposing secrets.
      console.error("TKM Worker request failed:", error && error.stack ? error.stack : String(error));
      return json({ error: "Internal server error" }, 500);
    }
  }
};
