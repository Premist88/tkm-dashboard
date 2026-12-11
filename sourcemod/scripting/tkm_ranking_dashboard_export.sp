#pragma semicolon 1
#pragma newdecls required

#include <sourcemod>
#include <SteamWorks>

#define EXPORT_VERSION "1.0"
#define BRIDGE_URL "https://tkm-server-bridge.davidson92daniel.workers.dev"
#define AUTH_LEN 64
#define TOP_COUNT 10
#define JSON_MAX 8192

ConVar gSecret;
ConVar gEnabled;
char gPath[PLATFORM_MAX_PATH];
Handle gTimer;
bool gBusy;

public Plugin myinfo =
{
    name = "TKM Ranking Dashboard Export",
    author = "TKM",
    description = "Read-only public and competitive leaderboard exporter",
    version = EXPORT_VERSION,
    url = "https://github.com/Premist88/tkm-dashboard"
};

public void OnPluginStart()
{
    gSecret = FindConVar("sm_tkm_bridge_secret");
    gEnabled = FindConVar("sm_tkm_bridge_enabled");
    BuildPath(Path_SM, gPath, sizeof(gPath), "data/tkm_ranking.txt");
    RegConsoleCmd("sm_tkm_rank_export_status", Cmd_Status);
    gTimer = CreateTimer(30.0, Timer_Export, _, TIMER_REPEAT);
}

public void OnPluginEnd()
{
    if (gTimer != null) delete gTimer;
}

int RankLevel(int points)
{
    if (points >= 5000) return 6;
    if (points >= 2500) return 5;
    if (points >= 1000) return 4;
    if (points >= 500) return 3;
    if (points >= 200) return 2;
    if (points >= 50) return 1;
    return 0;
}

void RankName(int points, char[] output, int maxlen)
{
    static const char names[][] = {"Recruit", "Soldier", "Veteran", "Elite", "Master", "Champion", "TKM Legend"};
    strcopy(output, maxlen, names[RankLevel(points)]);
}

void EscapeJson(const char[] input, char[] output, int maxlen)
{
    int used;
    for (int i = 0; input[i] != '\0' && used < maxlen - 2; i++)
    {
        if (input[i] == '"' || input[i] == '\\') { output[used++] = '\\'; output[used++] = input[i]; }
        else if (input[i] == '\n' || input[i] == '\r') output[used++] = ' ';
        else if (input[i] >= 32) output[used++] = input[i];
    }
    output[used] = '\0';
}

void BuildTop(KeyValues kv, const char[] key, char[] output, int maxlen)
{
    char names[TOP_COUNT][MAX_NAME_LENGTH];
    int scores[TOP_COUNT];
    for (int i = 0; i < TOP_COUNT; i++) scores[i] = -1;
    kv.Rewind();
    if (kv.GotoFirstSubKey(false))
    {
        do
        {
            char name[MAX_NAME_LENGTH];
            kv.GetString("name", name, sizeof(name), "Unknown");
            int points = kv.GetNum(key, 0);
            for (int slot = 0; slot < TOP_COUNT; slot++)
            {
                if (points > scores[slot])
                {
                    for (int move = TOP_COUNT - 1; move > slot; move--)
                    {
                        scores[move] = scores[move - 1];
                        strcopy(names[move], sizeof(names[]), names[move - 1]);
                    }
                    scores[slot] = points;
                    strcopy(names[slot], sizeof(names[]), name);
                    break;
                }
            }
        }
        while (kv.GotoNextKey(false));
    }
    kv.Rewind();

    output[0] = '\0';
    int used;
    for (int i = 0; i < TOP_COUNT && scores[i] >= 0; i++)
    {
        char escaped[MAX_NAME_LENGTH * 2], rank[32], row[256];
        EscapeJson(names[i], escaped, sizeof(escaped));
        RankName(scores[i], rank, sizeof(rank));
        Format(row, sizeof(row), "%s{\"name\":\"%s\",\"points\":%d,\"rank\":\"%s\"}",
            i > 0 ? "," : "", escaped, scores[i], rank);
        int len = strlen(row);
        if (used + len >= maxlen - 1) break;
        StrCat(output, maxlen, row);
        used += len;
    }
}

public Action Timer_Export(Handle timer)
{
    if (gBusy || gSecret == null || gEnabled == null || !gEnabled.BoolValue) return Plugin_Continue;
    char secret[256];
    gSecret.GetString(secret, sizeof(secret));
    if (secret[0] == '\0') return Plugin_Continue;

    KeyValues kv = new KeyValues("TKMRanking");
    if (!kv.ImportFromFile(gPath))
    {
        delete kv;
        return Plugin_Continue;
    }

    char publicTop[3000], competitiveTop[3000], snapshot[JSON_MAX];
    BuildTop(kv, "public_points", publicTop, sizeof(publicTop));
    BuildTop(kv, "comp_points", competitiveTop, sizeof(competitiveTop));
    delete kv;
    Format(snapshot, sizeof(snapshot), "{\"publicTop\":[%s],\"competitiveTop\":[%s]}", publicTop, competitiveTop);

    char url[256], auth[300];
    Format(url, sizeof(url), "%s/api/rankings", BRIDGE_URL);
    Handle request = SteamWorks_CreateHTTPRequest(k_EHTTPMethodPOST, url);
    if (request == INVALID_HANDLE) return Plugin_Continue;
    Format(auth, sizeof(auth), "Bearer %s", secret);
    SteamWorks_SetHTTPRequestHeaderValue(request, "Authorization", auth);
    SteamWorks_SetHTTPRequestHeaderValue(request, "Content-Type", "application/x-www-form-urlencoded");
    SteamWorks_SetHTTPRequestGetOrPostParameter(request, "snapshot", snapshot);
    SteamWorks_SetHTTPRequestNetworkActivityTimeout(request, 10);
    SteamWorks_SetHTTPCallbacks(request, OnExportComplete);
    gBusy = true;
    SteamWorks_SendHTTPRequest(request);
    return Plugin_Continue;
}

public void OnExportComplete(Handle request, bool failure, bool successful, EHTTPStatusCode status)
{
    if (failure || !successful || status != k_EHTTPStatusCode200OK)
        LogError("TKM Ranking Dashboard Export: upload failed (HTTP %d).", view_as<int>(status));
    delete request;
    gBusy = false;
}

public Action Cmd_Status(int client, int args)
{
    ReplyToCommand(client, "[TKM Ranking Export] Enabled: %s | Upload: %s",
        gEnabled != null && gEnabled.BoolValue ? "yes" : "no", gBusy ? "in progress" : "idle");
    return Plugin_Handled;
}
