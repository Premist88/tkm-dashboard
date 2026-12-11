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
  function loadLive() { get("/api/live", function (err, data) { if (!err) renderLive(data); }); }
  loadLive(); loadRankings();
  window.setInterval(loadLive, 5000);
  window.setInterval(loadRankings, 30000);
}());
