#pragma semicolon 1
#pragma newdecls required

#include <sourcemod>
#include <sdktools>
#include <SteamWorks>

#define BRIDGE_VERSION "1.3.4"
#define BRIDGE_URL "https://tkm-server-bridge.davidson92daniel.workers.dev"
#define DEFAULT_DASHBOARD_URL "https://premist88.github.io/tkm-dashboard/"
#define MAX_TOKEN_LENGTH 48
#define MAX_BODY_LENGTH 8192

ConVar gCvarSecret;
ConVar gCvarEnabled;
ConVar gCvarPollInterval;
ConVar gCvarDashboardURL;
ConVar gCvarAutoOpen;
ConVar gCvarTeamplay;
char gToken[MAXPLAYERS + 1][MAX_TOKEN_LENGTH];
bool gRegistered[MAXPLAYERS + 1];
bool gPollBusy;
Handle gPollTimer;

public Plugin myinfo =
{
    name = "TKM Dashboard Bridge",
    author = "TKM",
    description = "Automatically opens the TKM dashboard and routes dashboard actions through XMS",
    version = BRIDGE_VERSION,
    url = "https://github.com/Premist88/tkm-dashboard"
};

public void OnPluginStart()
{
    gCvarSecret = CreateConVar("sm_tkm_bridge_secret", "", "Cloudflare SERVER_SECRET for the TKM dashboard bridge", FCVAR_PROTECTED);
    gCvarEnabled = CreateConVar("sm_tkm_bridge_enabled", "1", "Enable the TKM dashboard bridge", FCVAR_NONE, true, 0.0, true, 1.0);
    gCvarPollInterval = CreateConVar("sm_tkm_bridge_poll_interval", "1.0", "Seconds between dashboard command polls", FCVAR_NONE, true, 1.0, true, 15.0);
    gCvarDashboardURL = CreateConVar("sm_tkm_bridge_dashboard_url", DEFAULT_DASHBOARD_URL, "Public HTTPS URL of the TKM dashboard", FCVAR_NONE);
    gCvarAutoOpen = CreateConVar("sm_tkm_bridge_auto_open", "1", "Automatically open the dashboard after a player session is registered", FCVAR_NONE, true, 0.0, true, 1.0);
    gCvarTeamplay = FindConVar("mp_teamplay");

    RegConsoleCmd("sm_tkm_bridge_status", Command_BridgeStatus, "Show TKM dashboard bridge status");
    RegConsoleCmd("sm_tkm_dashboard", Command_OpenDashboard, "Manually reopen your TKM dashboard");
    RegConsoleCmd("sm_tkm_join", Command_Join, "Join the current XMS game");
    RegConsoleCmd("sm_tkm_spectate", Command_Spectate, "Move to spectators through XMS");
    AutoExecConfig(true, "tkm_dashboard_bridge");

    if (gPollTimer != null) delete gPollTimer;
    gPollTimer = CreateTimer(gCvarPollInterval.FloatValue, Timer_Poll, _, TIMER_REPEAT);
}

public void OnConfigsExecuted()
{
    if (gPollTimer != null) delete gPollTimer;
    gPollTimer = CreateTimer(gCvarPollInterval.FloatValue, Timer_Poll, _, TIMER_REPEAT);
}

public void OnClientPostAdminCheck(int client)
{
    if (!IsClientInGame(client) || IsFakeClient(client) || !gCvarEnabled.BoolValue) return;
    gRegistered[client] = false;
    CreateSessionToken(client);
    RegisterPlayer(client);
}

public void OnClientDisconnect(int client)
{
    gToken[client][0] = '\0';
    gRegistered[client] = false;
}

void CreateSessionToken(int client)
{
    Format(gToken[client], MAX_TOKEN_LENGTH, "%08x%08x%08x%08x", GetURandomInt(), GetURandomInt(), GetURandomInt(), GetURandomInt());
}

bool BeginRequest(EHTTPMethod method, const char[] path, Handle &request)
{
    char url[256];
    Format(url, sizeof(url), "%s%s", BRIDGE_URL, path);
    request = SteamWorks_CreateHTTPRequest(method, url);
    if (request == INVALID_HANDLE) return false;

    char secret[256];
    gCvarSecret.GetString(secret, sizeof(secret));
    if (secret[0] == '\0')
    {
        delete request;
        request = INVALID_HANDLE;
        return false;
    }

    char auth[300];
    Format(auth, sizeof(auth), "Bearer %s", secret);
    SteamWorks_SetHTTPRequestHeaderValue(request, "Authorization", auth);
    SteamWorks_SetHTTPRequestHeaderValue(request, "Accept", "application/json");
    SteamWorks_SetHTTPRequestNetworkActivityTimeout(request, 10);
    return true;
}

void RegisterPlayer(int client)
{
    if (!IsClientInGame(client) || gToken[client][0] == '\0') return;
    Handle request;
    if (!BeginRequest(k_EHTTPMethodPOST, "/api/register", request))
    {
        LogError("TKM bridge: could not start registration request for client %d.", client);
        return;
    }

    char steamid[64];
    if (!GetClientAuthId(client, AuthId_SteamID64, steamid, sizeof(steamid), true))
    {
        delete request;
        LogError("TKM bridge: could not read SteamID64 for client %d.", client);
        return;
    }

    SteamWorks_SetHTTPRequestHeaderValue(request, "Content-Type", "application/x-www-form-urlencoded");
    SteamWorks_SetHTTPRequestGetOrPostParameter(request, "token", gToken[client]);
    SteamWorks_SetHTTPRequestGetOrPostParameter(request, "steamid", steamid);
    SteamWorks_SetHTTPRequestContextValue(request, GetClientUserId(client));
    SteamWorks_SetHTTPCallbacks(request, OnRegisterComplete);
    SteamWorks_SendHTTPRequest(request);
}

public void OnRegisterComplete(Handle request, bool failure, bool successful, EHTTPStatusCode status, any userid)
{
    int client = GetClientOfUserId(userid);
    if (client > 0 && IsClientInGame(client) && !failure && successful && status == k_EHTTPStatusCode200OK)
    {
        gRegistered[client] = true;
        // The dashboard opens automatically; the chat command is only a manual fallback.
        if (gCvarAutoOpen.BoolValue) OpenDashboardForClient(client);
    }
    else if (client > 0 && IsClientInGame(client))
    {
        LogError("TKM bridge: player registration failed (HTTP %d). Dashboard was not opened.", view_as<int>(status));
    }
    delete request;
}

public Action Timer_Poll(Handle timer)
{
    if (!gCvarEnabled.BoolValue || gPollBusy) return Plugin_Continue;
    char secret[256];
    gCvarSecret.GetString(secret, sizeof(secret));
    if (secret[0] == '\0') return Plugin_Continue;

    Handle request;
    if (!BeginRequest(k_EHTTPMethodGET, "/api/poll", request)) return Plugin_Continue;
    gPollBusy = true;
    SteamWorks_SetHTTPCallbacks(request, OnPollComplete);
    SteamWorks_SendHTTPRequest(request);
    return Plugin_Continue;
}

public void OnPollComplete(Handle request, bool failure, bool successful, EHTTPStatusCode status)
{
    if (!failure && successful && status == k_EHTTPStatusCode200OK)
    {
        int size;
        if (SteamWorks_GetHTTPResponseBodySize(request, size) && size > 0 && size < MAX_BODY_LENGTH)
        {
            char body[MAX_BODY_LENGTH];
            if (SteamWorks_GetHTTPResponseBodyData(request, body, size + 1)) ProcessCommandLines(body);
        }
    }
    else if (!failure && successful && status == k_EHTTPStatusCode401Unauthorized)
    {
        LogError("TKM bridge: Cloudflare rejected SERVER_SECRET (HTTP 401).");
    }
    delete request;
    gPollBusy = false;
}

void ProcessCommandLines(const char[] body)
{
    char lines[32][160];
    int count = ExplodeString(body, "\n", lines, sizeof(lines), sizeof(lines[]));
    for (int i = 0; i < count; i++)
    {
        TrimString(lines[i]);
        if (lines[i][0] == '\0') continue;
        char parts[2][MAX_TOKEN_LENGTH];
        if (ExplodeString(lines[i], "|", parts, sizeof(parts), sizeof(parts[])) != 2) continue;

        int client = FindClientByToken(parts[0]);
        if (client < 1 || !IsClientInGame(client) || !gRegistered[client])
        {
            LogError("TKM bridge: received %s request but no registered connected player matched its token.", parts[1]);
            continue;
        }

        if (StrEqual(parts[1], "join", false))
        {
            // Send native jointeam; XMS's listener enforces match and overtime rules.
            int team = GetJoinTeam();
            FakeClientCommandEx(client, "jointeam %d", team);
            LogMessage("TKM bridge: JOIN sent through XMS jointeam listener for %N (team %d).", client, team);
        }
        else if (StrEqual(parts[1], "spectate", false))
        {
            FakeClientCommandEx(client, "spectate");
            LogMessage("TKM bridge: SPECTATE dispatched using XMS !spectate for %N.", client);
        }
    }
}

int FindClientByToken(const char[] token)
{
    for (int client = 1; client <= MaxClients; client++)
    {
        if (IsClientInGame(client) && gToken[client][0] != '\0' && StrEqual(gToken[client], token)) return client;
    }
    return 0;
}

int GetJoinTeam()
{
    // XMS teams.sp defaults to TEAM_REBELS (3) when teamplay is disabled.
    // In TDM, join the smaller side and randomise a tie.
    if (gCvarTeamplay == null || !gCvarTeamplay.BoolValue) return 3;
    int rebels = GetTeamClientCount(3);
    int combine = GetTeamClientCount(2);
    if (rebels > combine) return 2;
    if (combine > rebels) return 3;
    return (GetURandomInt() % 2) ? 3 : 2;
}

void OpenDashboardForClient(int client)
{
    if (client < 1 || !IsClientInGame(client) || gToken[client][0] == '\0') return;
    char base[512], url[768];
    gCvarDashboardURL.GetString(base, sizeof(base));
    if (base[0] == '\0' || StrContains(base, "https://") != 0)
    {
        LogError("TKM bridge: dashboard URL is missing or is not HTTPS; cannot open dashboard for %N.", client);
        return;
    }
    Format(url, sizeof(url), "%s%ctoken=%s", base, (StrContains(base, "?") == -1) ? '?' : '&', gToken[client]);
    ShowMOTDPanel(client, "TKM | TRUE KILLING MACHINES", url, MOTDPANEL_TYPE_URL);
}

public Action Command_OpenDashboard(int client, int args)
{
    if (client < 1 || !IsClientInGame(client) || !gRegistered[client]) return Plugin_Handled;
    OpenDashboardForClient(client);
    return Plugin_Handled;
}

public Action Command_Join(int client, int args)
{
    if (client < 1 || !IsClientInGame(client)) return Plugin_Handled;
    FakeClientCommandEx(client, "jointeam %d", GetJoinTeam());
    return Plugin_Handled;
}

public Action Command_Spectate(int client, int args)
{
    if (client < 1 || !IsClientInGame(client)) return Plugin_Handled;
    FakeClientCommandEx(client, "spectate");
    return Plugin_Handled;
}

public Action Command_BridgeStatus(int client, int args)
{
    char secret[16];
    gCvarSecret.GetString(secret, sizeof(secret));
    ReplyToCommand(client, "[TKM Bridge] Enabled: %s | Secret configured: %s | Polling: %s | Auto-open: %s",
        gCvarEnabled.BoolValue ? "yes" : "no", secret[0] != '\0' ? "yes" : "no", gPollBusy ? "request in progress" : "ready", gCvarAutoOpen.BoolValue ? "yes" : "no");
    return Plugin_Handled;
}