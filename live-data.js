(function () {
  "use strict";
  var API = "https://tkm-server-bridge.davidson92daniel.workers.dev";
  function el(id) { return document.getElementById(id); }
  function safeText(node, value) { if (node) node.textContent = value == null ? "" : String(value); }
  function make(tag, cls, value) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (value !== undefined) n.textContent = value;
    return n;
  }
  function get(path, done) {
    var xhr = new XMLHttpRequest();
    xhr.open("GET", API + path, true);
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      if (xhr.status >= 200 && xhr.status < 300) {
        try { done(null, JSON.parse(xhr.responseText)); } catch (e) { done(e); }
      } else done(new Error("HTTP " + xhr.status));
    };
    xhr.send();
  }
  function renderLive(data) {
    var status = el("tkm-live-status");
    var slots = el("tkm-live-slots");
    var list = el("tkm-live-player-list");
    if (!data || !data.online) {
      safeText(status, "SERVER FEED WAITING");
      safeText(slots, "LIVE FEED · WAITING FOR SERVER");
      if (list) { list.textContent = ""; list.appendChild(make("div", "player-row", "Waiting for the game server snapshot…")); }
      return;
    }
    safeText(status, "SERVER ONLINE");
    safeText(slots, "LIVE · " + data.playerCount + "/" + data.maxPlayers + " PLAYERS");
    if (list) {
      list.textContent = "";
      if (!data.players.length) list.appendChild(make("div", "player-row", "No players online"));
      data.players.forEach(function (p) {
        var row = make("div", "player-row");
        row.appendChild(make("span", "", p.name));
        row.appendChild(make("span", "pill" + (p.state === "spectating" ? "" : " you"), p.state === "spectating" ? "SPEC" : (p.team === 2 ? "COMBINE" : p.team === 3 ? "REBEL" : "PLAYING")));
        list.appendChild(row);
      });
    }
    var map = el("tkm-server-map"), mode = el("tkm-server-mode"), count = el("tkm-server-count");
    safeText(map, data.map); safeText(mode, data.mode); safeText(count, data.playerCount + "/" + data.maxPlayers);
    var updated = el("tkm-live-updated");
    safeText(updated, "Updated " + new Date(data.updated).toLocaleTimeString());
  }
  function renderRankingList(target, rows) {
    if (!target) return;
    target.textContent = "";
    if (!rows || !rows.length) { target.appendChild(make("div", "cmd", "Waiting for ranking export from the game server.")); return; }
    rows.forEach(function (p) {
      var row = make("div", "cmd");
      row.appendChild(make("strong", "", "#" + p.position + "  " + p.name + " "));
      row.appendChild(make("span", "muted", p.rank + " · " + p.points + " points"));
      target.appendChild(row);
    });
  }
  function loadRankings() {
    get("/api/rankings", function (err, data) {
      if (err) return;
      renderRankingList(el("tkm-public-rankings"), data.publicTop);
      renderRankingList(el("tkm-competitive-rankings"), data.competitiveTop);
      safeText(el("tkm-ranking-updated"), data.updated ? "Updated " + new Date(data.updated).toLocaleString() : "Waiting for server export");
    });
  }

  function loadMe() {
    var target = el("tkm-my-stats");
    if (!target) return;
    if (!window.TKM_SESSION_TOKEN) {
      safeText(target, "Open this dashboard from inside the TKM server to load your personal statistics.");
      return;
    }
    var xhr = new XMLHttpRequest();
    xhr.open("GET", API + "/api/me", true);
    xhr.setRequestHeader("Authorization", "Bearer " + window.TKM_SESSION_TOKEN);
    xhr.onreadystatechange = function () {
      if (xhr.readyState !== 4) return;
      var data = {};
      try { data = JSON.parse(xhr.responseText || "{}"); } catch (e) {}
      if (xhr.status < 200 || xhr.status >= 300) {
        safeText(target, data.error || "Could not load your personal statistics.");
        return;
      }
      if (!data.available || !data.stats) {
        safeText(target, data.message || "Your stats will appear when you are connected to the server.");
        return;
      }
      var s = data.stats;
      target.textContent = "";
      var items = [
        ["Public rank", s.publicRank], ["Public points", s.publicPoints],
        ["Competitive rank", s.competitiveRank], ["Competitive points", s.competitivePoints],
        ["Kills", s.kills], ["Deaths", s.deaths],
        ["K/D ratio", (s.deaths > 0 ? (s.kills / s.deaths) : s.kills).toFixed(2)],
        ["Headshots", s.headshots], ["Wins", s.wins], ["Losses", s.losses],
        ["Matches", s.matches], ["Best streak", s.bestStreak],
        ["Playtime", Math.floor(s.playtime / 3600) + "h " + Math.floor((s.playtime % 3600) / 60) + "m"]
      ];
      items.forEach(function (item) {
        var card = make("div", "cmd");
        card.appendChild(make("span", "muted", item[0]));
        card.appendChild(make("strong", "", String(item[1])));
        target.appendChild(card);
      });
      safeText(el("tkm-my-stats-name"), s.name);
      safeText(el("tkm-my-stats-updated"), "Updated " + new Date(s.updated).toLocaleString());
    };
    xhr.send();
  }

  function loadLive() { get("/api/live", function (err, data) { if (!err) renderLive(data); }); }
  loadLive(); loadRankings(); loadMe();
  window.setInterval(loadLive, 5000);
  window.setInterval(loadRankings, 30000);
  window.setInterval(loadMe, 30000);
}());
