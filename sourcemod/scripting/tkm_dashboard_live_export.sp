#pragma semicolon 1
#pragma newdecls required

#include <sourcemod>
#include <sdktools>
#include <SteamWorks>

#define EXPORT_VERSION "1.0"
#define BRIDGE_URL "https://tkm-server-bridge.davidson92daniel.workers.dev"
#define JSON_MAX 8192

ConVar gSecret;
ConVar gEnabled;
Handle gTimer;
bool gBusy;

public Plugin myinfo =
{
    name = "TKM Dashboard Live Export",
    author = "TKM",
    description = "Publishes sanitized live player and server data to the TKM dashboard",
    version = EXPORT_VERSION,
    url = "https://github.com/Premist88/tkm-dashboard"
};

public void OnPluginStart()
{
    gSecret = FindConVar("sm_tkm_bridge_secret");
    gEnabled = FindConVar("sm_tkm_bridge_enabled");
    RegConsoleCmd("sm_tkm_live_status", Cmd_Status);
    gTimer = CreateTimer(5.0, Timer_Publish, _, TIMER_REPEAT);
}

public void OnPluginEnd()
{
    if (gTimer != null) delete gTimer;
}

void EscapeJson(const char[] input, char[] output, int maxlen)
{
    int used;
    for (int i = 0; input[i] != '\0' && used < maxlen - 2; i++)
    {
        if (input[i] == '"' || input[i] == '\\')
        {
            output[used++] = '\\';
            output[used++] = input[i];
        }
        else if (input[i] == '\n' || input[i] == '\r')
            output[used++] = ' ';
        else if (input[i] >= 32)
            output[used++] = input[i];
    }
    output[used] = '\0';
}

public Action Timer_Publish(Handle timer)
{
    if (gBusy) return Plugin_Continue;
    // Retry in case the bridge plugin creates its ConVars after this exporter loads.
    if (gSecret == null) gSecret = FindConVar("sm_tkm_bridge_secret");
    if (gEnabled == null) gEnabled = FindConVar("sm_tkm_bridge_enabled");
    if (gSecret == null || gEnabled == null || !gEnabled.BoolValue)
        return Plugin_Continue;

    char secret[256];
    gSecret.GetString(secret, sizeof(secret));
    if (secret[0] == '\0') return Plugin_Continue;

    char map[PLATFORM_MAX_PATH], mode[16], snapshot[JSON_MAX], players[JSON_MAX - 1024];
    GetCurrentMap(map, sizeof(map));
    ConVar teamplay = FindConVar("mp_teamplay");
    strcopy(mode, sizeof(mode), teamplay != null && teamplay.BoolValue ? "TDM" : "DM");

    int count;
    players[0] = '\0';
    for (int client = 1; client <= MaxClients; client++)
    {
        if (!IsClientInGame(client) || IsFakeClient(client)) continue;
        char name[MAX_NAME_LENGTH], escaped[MAX_NAME_LENGTH * 2];
        GetClientName(client, name, sizeof(name));
        EscapeJson(name, escaped, sizeof(escaped));
        char state[16];
        // Match XMS spectator detection: DM players use team 0, so team-number checks mislabel them.\n        strcopy(state, sizeof(state), IsClientObserver(client) ? "spectating" : "playing");
        char entry[256];
        Format(entry, sizeof(entry), "%s{\"name\":\"%s\",\"team\":%d,\"state\":\"%s\"}",
            count > 0 ? "," : "", escaped, GetClientTeam(client), state);
        StrCat(players, sizeof(players), entry);
        count++;
    }

    Format(snapshot, sizeof(snapshot),
        "{\"map\":\"%s\",\"mode\":\"%s\",\"maxPlayers\":%d,\"players\":[%s]}",
        map, mode, MaxClients, players);

    char url[256], auth[300];
    Format(url, sizeof(url), "%s/api/live", BRIDGE_URL);
    Handle request = SteamWorks_CreateHTTPRequest(k_EHTTPMethodPOST, url);
    if (request == INVALID_HANDLE) return Plugin_Continue;
    Format(auth, sizeof(auth), "Bearer %s", secret);
    SteamWorks_SetHTTPRequestHeaderValue(request, "Authorization", auth);
    SteamWorks_SetHTTPRequestHeaderValue(request, "Content-Type", "application/x-www-form-urlencoded");
    SteamWorks_SetHTTPRequestGetOrPostParameter(request, "snapshot", snapshot);
    SteamWorks_SetHTTPRequestNetworkActivityTimeout(request, 10);
    SteamWorks_SetHTTPCallbacks(request, OnPublishComplete);
    gBusy = true;
    if (!SteamWorks_SendHTTPRequest(request))
    {
        delete request;
        gBusy = false;
    }
    return Plugin_Continue;
}

public void OnPublishComplete(Handle request, bool failure, bool successful, EHTTPStatusCode status)
{
    if (failure || !successful || status != k_EHTTPStatusCode200OK)
        LogError("TKM Live Export: snapshot upload failed (HTTP %d).", view_as<int>(status));
    delete request;
    gBusy = false;
}

public Action Cmd_Status(int client, int args)
{
    ReplyToCommand(client, "[TKM Live Export] Enabled: %s | Upload: %s",
        gEnabled != null && gEnabled.BoolValue ? "yes" : "no",
        gBusy ? "in progress" : "idle");
    return Plugin_Handled;
}
