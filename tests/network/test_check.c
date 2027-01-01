// Drive the USB job and radio owner independently.
#undef NDEBUG
#include <assert.h>
#include <string.h>

#include "check.h"
#include "inkpanel/network.h"
#include "inkpanel/settings.h"

static int64_t ms;
static uint32_t gen = 10;
static network_status_t state;
static int starts, stops, restores, lookups, cancelled_scans;
static bool scan_ready, hotspot;
#define portMUX_TYPE int
#define portMUX_INITIALIZER_UNLOCKED 0
#define portENTER_CRITICAL(m) (assert(!*(m)), ++*(m))
#define portEXIT_CRITICAL(m) (assert(*(m)), --*(m))
#define mbedtls_platform_zeroize(p, n) memset(p, 0, n)
int64_t inkpanel_millis(void)
{
    return ms;
}
#define AF_INET 2
#define SOCK_DGRAM 2
struct addrinfo {
    int ai_family, ai_socktype;
};
#define getaddrinfo(host, service, hints, out)                                                                         \
    (assert(!strcmp(host, NETWORK_TIME_SERVER) && (hints)->ai_socktype == SOCK_DGRAM), *(out) = (hints), 0)
#define freeaddrinfo(address) ((void)(address))
#define network_status() state
#define network_link_generation() gen
#define network_station_ipv4(address) (strcpy(address, "192.168.1.9"), true)
#define network_stop() (++stops)
#define network_scan_start() ESP_OK
#define network_scan_cancel() (++cancelled_scans)
#define network_is_setup() hotspot

uint32_t settings_read(panel_config_t *out)
{
    strcpy(out->ssid, "Saved");
    return 43;
}

esp_err_t config_network_draft(panel_config_t *draft, const char *json)
{
    if (!json) {
        return ESP_ERR_INVALID_ARG;
    }
    strcpy(draft->ssid, "Test");
    strcpy(draft->password, "Example1");
    return ESP_OK;
}

esp_err_t network_station(const char *ssid, const char *password)
{
    assert(!strcmp(ssid, "Test") && !strcmp(password, "Example1"));
    ++starts;
    return ESP_OK;
}

esp_err_t network_scan_poll(char ssids[8][33], size_t *count)
{
    if (!scan_ready) {
        return ESP_ERR_NOT_FINISHED;
    }
    *count = 8;
    for (int i = 0; i < 8; ++i) {
        memset(ssids[i], '"', 32);
        ssids[i][0] = (char)('A' + i);
        ssids[i][32] = 0;
    }
    return ESP_OK;
}

bool check_submit(uint32_t job)
{
    assert(job);
    ++lookups;
    return true;
}

esp_err_t restore_network(void)
{
    ++restores;
    return ESP_OK;
}

#include "check.c"

static char out[960];
static unsigned wakes;

static void wake(void)
{
    assert(!lock);
    ++wakes;
}

static void poll(stage_t stage, int elapsed)
{
    ms += elapsed;
    assert(check_tick(43, true, false));
    assert(!check_request("network.status", published.id, NULL, out, sizeof(out)));
    assert(!strstr(out, "Example1") && !strstr(out, "Saved"));
    assert(published.stage == stage);
    assert(check_active() == (stage < DONE));
}

static void start_test(void)
{
    state = (network_status_t){.time_synced = true, .sync_generation = 48};
    assert(!check_request("network.test", 43, "{}", out, sizeof(out)));
    assert(check_active() && strstr(out, "queued"));
    assert(!strcmp(check_request("network.scan", 0, NULL, out, sizeof(out)), "busy"));
    poll(WIFI, 20);
    assert(!pending.password[0] && !pending.ssid[0]);
}

static void to_dns(void)
{
    start_test();
    state.associated = true;
    poll(DHCP, 200);
    state.has_ip = true;
    state.rssi = -54;
    poll(DNS, 200);
    assert(strstr(out, "192.168.1.9") && strstr(out, "-54"));
}

static void deadline_tests(void)
{
    check_on_change(wake);
    check_cancel();
    assert(!wakes && check_deadline() == INT64_MAX);
    ms = (int64_t)UINT32_MAX - 5000;
    int64_t start = ms;
    int before = restores;
    assert(!check_request("network.test", 43, "{}", out, sizeof(out)));
    assert(wakes == 1 && check_deadline() == 0);
    assert(check_tick(43, true, true)); // Waiting for the forecast worker.
    assert(check_deadline() == start + 10000);

    // A status read extends the lease and reports elapsed time without a radio tick.
    ms += 8000;
    assert(!check_request("network.status", published.id, NULL, out, sizeof(out)));
    assert(strstr(out, "\"elapsed_ms\":8000") && wakes == 1);
    assert(check_deadline() == start + 18000);
    ms = check_deadline();
    assert(!check_request("network.status", published.id, NULL, out, sizeof(out)));
    assert(check_deadline() == ms); // No late renewal.
    assert(check_tick(43, true, true) && published.stage == FAILED);
    assert(restores == before && wakes == 2 && check_deadline() == INT64_MAX);
    assert(!check_tick(43, true, true) && wakes == 2);

    // Even a continuously renewed job has a hard stop.
    start = ms;
    assert(!check_request("network.test", 43, "{}", out, sizeof(out)));
    assert(check_tick(43, true, true));
    for (int i = 0; i < 10; ++i) {
        ms += 8500;
        assert(!check_request("network.status", published.id, NULL, out, sizeof(out)));
    }
    assert(check_deadline() == start + 90000);
    ms = check_deadline();
    assert(check_tick(43, true, true) && published.stage == FAILED);
    assert(restores == before && wakes == 4);

    scan_ready = false;
    assert(!check_request("network.scan", 0, NULL, out, sizeof(out)));
    assert(check_tick(43, true, false));
    start = ms;
    ms += 6000;
    assert(!check_request("network.status", published.id, NULL, out, sizeof(out)));
    assert(check_deadline() == start + 12000);
    ms = check_deadline();
    assert(check_tick(43, true, false) && published.stage == FAILED);
    assert(restores == before + 1 && wakes == 6 && check_deadline() == INT64_MAX);

    to_dns();
    assert(check_deadline() == ms + 10000);
    check_reply(published.id, NULL);
    assert(check_deadline() == 0);
    poll(TIME_SYNC, 0);
    assert(check_deadline() == ms + 10000);
    assert(!check_request("network.cancel", published.id, NULL, out, sizeof(out)));
    assert(wakes == 8 && check_deadline() == 0);
    check_disconnect(); // Repeated USB disconnects must not wake the task again.
    assert(wakes == 8);
    poll(CANCELLED, 0);
    assert(wakes == 9 && restores == before + 2 && check_deadline() == INT64_MAX);
}

// USB and the setup page share one scan while the hotspot stays open.
static void hotspot_tests(void)
{
    int stopped = stops, restored = restores;
    hotspot = true;
    scan_ready = false;
    assert(!check_networks(true, out, sizeof(out)) && strstr(out, "queued"));
    uint32_t job = published.id;
    assert(check_tick(43, false, true) && published.stage == SCANNING); // No wait for an old forecast.
    assert(!strcmp(check_request("network.scan", 0, NULL, out, sizeof(out)), "busy"));
    assert(!check_networks(true, out, sizeof(out)) && strstr(out, "scanning") && published.id == job);
    check_disconnect(); // The hotspot also runs from a charger.
    assert(check_tick(43, false, false) && published.stage == SCANNING);
    scan_ready = true;
    assert(check_tick(43, false, false) && published.stage == DONE);
    assert(!check_networks(false, out, sizeof(out)) && strstr(out, "ssids") && published.id == job);
    assert(!check_request("network.status", job, NULL, out, sizeof(out)) && strstr(out, "ssids"));

    // USB can also start one. A network test would close the hotspot.
    assert(!check_request("network.scan", 0, NULL, out, sizeof(out)));
    assert(check_tick(43, false, false) && check_tick(43, false, false) && published.stage == DONE);
    assert(!check_request("network.test", 43, "{}", out, sizeof(out)));
    assert(check_tick(43, false, false) && !strcmp(published.error, "busy"));

    // The driver never reported completion. Keep the lease alive to reach the scan timeout.
    assert(cancelled_scans == 0);
    scan_ready = false;
    assert(!check_networks(true, out, sizeof(out)) && check_tick(43, false, false));
    ms += 6000;
    assert(!check_networks(false, out, sizeof(out)));
    ms += 6000;
    assert(check_tick(43, false, false) && published.stage == FAILED && !strcmp(published.error, "timeout"));
    assert(cancelled_scans == 1 && !check_active());

    // A cancelled retry also frees the scan without stopping the hotspot.
    assert(!check_networks(true, out, sizeof(out)) && check_tick(43, false, false));
    check_cancel();
    assert(check_tick(43, false, false) && published.stage == CANCELLED && cancelled_scans == 2);
    scan_ready = true;
    assert(!check_networks(true, out, sizeof(out)) && check_tick(43, false, false));
    assert(check_tick(43, false, false) && published.stage == DONE && cancelled_scans == 2);

    // The scan ends with its hotspot and leaves the new connection alone.
    scan_ready = false;
    assert(!check_networks(true, out, sizeof(out)) && check_tick(43, false, false));
    hotspot = false;
    check_disconnect();
    assert(check_tick(43, true, false) && published.stage == CANCELLED && !check_active());
    assert(stops == stopped && restores == restored);

    // A reply that does not fit gives the job up.
    assert(!strcmp(check_request("network.scan", 0, NULL, out, 8), "internal_error"));
    assert(check_tick(43, true, false) && published.stage == CANCELLED && stops == stopped);
}

int main(void)
{
    assert(!check_active());
    assert(!strcmp(check_request("network.test", 42, "{}", out, sizeof(out)), "stale_revision"));
    assert(!strcmp(check_request("network.test", 43, NULL, out, sizeof(out)), "invalid_config"));
    assert(!starts);
    to_dns();
    check_reply(published.id, check_resolve());
    poll(TIME_SYNC, 200);
    poll(TIME_SYNC, 500);
    assert(lookups == 1); // Saved clock did not validate this network.
    ++state.sync_generation;
    poll(DONE, 200);
    assert(stops == 1 && restores == 1 && !published.error && published.ip[0]);
    assert(!strcmp(check_request("network.status", 9001, NULL, out, sizeof(out)), "stale_job"));

    to_dns();
    ++gen;
    check_reply(published.id, NULL);
    poll(FAILED, 10);
    assert(!strcmp(published.error, "disconnected"));
    to_dns();
    check_reply(published.id, "dns");
    poll(FAILED, 10);
    assert(!strcmp(published.error, "dns"));
    to_dns();
    check_reply(published.id, NULL);
    poll(TIME_SYNC, 20);
    poll(TIME_SYNC, 8000);
    poll(TIME_SYNC, 8000);
    poll(FAILED, 4000);
    assert(!strcmp(published.error, "time") && published.ip[0]);
    to_dns();
    ++state.sync_generation; // SNTP can finish before the resolver reports back.
    check_reply(published.id, NULL);
    poll(DONE, 20);
    start_test();
    state.associated = true;
    poll(DHCP, 250);
    poll(DHCP, 8000);
    poll(FAILED, 8000);
    assert(!strcmp(published.error, "dhcp"));
    start_test();
    poll(FAILED, 11000);
    assert(!strcmp(published.error, "timeout"));
    to_dns();
    uint32_t previous = published.id;
    assert(!check_request("network.cancel", previous, NULL, out, sizeof(out)));
    poll(CANCELLED, 2);
    assert(!published.error && starts == restores);
    to_dns();
    check_reply(previous, NULL);
    poll(DNS, 20);
    assert(check_tick(44, false, true));
    assert(!check_active() && !strcmp(published.error, "stale") && starts == stops && restores == starts - 1);

    assert(!check_request("network.scan", 0, NULL, out, sizeof(out)));
    poll(SCANNING, 20);
    poll(SCANNING, 20);
    scan_ready = true;
    poll(DONE, 500);
    assert(strstr(out, "ssids") && strlen(out) > 500 && strlen(out) < sizeof(out));
    assert(!check_request("network.test", 43, "{}", out, sizeof(out)));
    assert(check_tick(43, true, true) && published.stage == QUEUED);
    check_cancel();
    poll(CANCELLED, 20);
    assert(!pending.password[0] && starts + 1 == stops);
    deadline_tests();
    hotspot_tests();
}
