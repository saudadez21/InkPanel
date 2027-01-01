#include "check.h"

#include <string.h>

#include "cJSON.h"
#include "inkpanel/clock.h"
#include "freertos/FreeRTOS.h"
#include "inkpanel/network.h"
#include "inkpanel/settings.h"
#include "lwip/netdb.h"
#include "mbedtls/platform_util.h"

const char *check_resolve(void)
{
    struct addrinfo hints = {.ai_family = AF_INET, .ai_socktype = SOCK_DGRAM};
    struct addrinfo *address = NULL;
    if (getaddrinfo(NETWORK_TIME_SERVER, NULL, &hints, &address) || !address) {
        return "dns";
    }
    freeaddrinfo(address);
    return NULL;
}

// Stop on lost USB clients even when a browser closes its port but the cable stays plugged in.
enum { LEASE_MS = 10000, JOB_MS = 90000 };
typedef enum { QUEUED, SCANNING, WIFI, DHCP, DNS, TIME_SYNC, DONE, FAILED, CANCELLED } stage_t;
static const char *const names[] = {
    "queued", "scanning", "wifi", "dhcp", "dns", "time", "done", "failed", "cancelled",
};
typedef struct {
    uint32_t id;
    stage_t stage;
    const char *error;
    int64_t start, elapsed;
    char ip[16];
    int rssi;
    bool scan;
    char ssids[8][33];
    size_t count;
} progress_t;

static portMUX_TYPE lock = portMUX_INITIALIZER_UNLOCKED;
static progress_t published;
static struct {
    char ssid[PANEL_SSID_SIZE], password[PANEL_PASSWORD_SIZE];
} pending;
static uint32_t expected;
static int64_t expires;
static bool cancelled;
static void (*wake_app)(void);

void check_on_change(void (*notify)(void))
{
    wake_app = notify;
}

static bool active_locked(void)
{
    return published.id && published.stage < DONE;
}

bool check_active(void)
{
    portENTER_CRITICAL(&lock);
    bool active = active_locked();
    portEXIT_CRITICAL(&lock);
    return active;
}

static bool cancel_locked(void)
{
    if (!active_locked() || cancelled) {
        return false;
    }
    cancelled = true;
    return true;
}

void check_cancel(void)
{
    portENTER_CRITICAL(&lock);
    bool cancel = cancel_locked();
    portEXIT_CRITICAL(&lock);
    if (cancel && wake_app) {
        wake_app();
    }
}

void check_disconnect(void)
{
    if (!network_is_setup()) {
        check_cancel();
    }
}

static bool encode(const progress_t *p, char *result, size_t capacity)
{
    cJSON *obj = cJSON_CreateObject();
    bool ok = obj && cJSON_AddNumberToObject(obj, "job", p->id) &&
              cJSON_AddStringToObject(obj, "stage", names[p->stage]) &&
              cJSON_AddNumberToObject(obj, "elapsed_ms", (double)p->elapsed) &&
              (p->ip[0] ? cJSON_AddStringToObject(obj, "ip", p->ip) : cJSON_AddNullToObject(obj, "ip")) &&
              (p->rssi ? cJSON_AddNumberToObject(obj, "rssi", p->rssi) : cJSON_AddNullToObject(obj, "rssi")) &&
              (p->error ? cJSON_AddStringToObject(obj, "error", p->error) : cJSON_AddNullToObject(obj, "error"));
    if (ok && p->scan && p->stage == DONE) {
        cJSON *array = cJSON_AddArrayToObject(obj, "ssids");
        ok = array != NULL;
        for (size_t i = 0; ok && i < p->count; ++i) {
            cJSON *name = cJSON_CreateString(p->ssids[i]);
            ok = name && cJSON_AddItemToArray(array, name);
            if (!ok) {
                cJSON_Delete(name);
            }
        }
    }
    ok = ok && cJSON_PrintPreallocated(obj, result, (int)capacity, false);
    cJSON_Delete(obj);
    return ok;
}

const char *check_request(const char *op, uint32_t id, const char *patch, char *result, size_t capacity)
{
    bool scan = !strcmp(op, "network.scan");
    int64_t now = inkpanel_millis();
    progress_t copy;
    if (scan || !strcmp(op, "network.test")) {
        if (check_active()) {
            return "busy";
        }
        panel_config_t draft = {0};
        uint32_t current = settings_read(&draft);
        esp_err_t err = scan || current != id ? ESP_OK : config_network_draft(&draft, patch);
        if ((!scan && current != id) || err != ESP_OK) {
            mbedtls_platform_zeroize(&draft, sizeof(draft));
            return current != id ? "stale_revision" : err == ESP_ERR_NO_MEM ? "unavailable" : "invalid_config";
        }
        // USB and the setup page can ask at the same time. Only one gets the job.
        portENTER_CRITICAL(&lock);
        bool claimed = !active_locked();
        if (claimed) {
            uint32_t job = published.id == INT32_MAX ? 1 : published.id + 1;
            copy = (progress_t){.id = job, .start = now, .scan = scan};
            if (!scan) {
                memcpy(pending.ssid, draft.ssid, sizeof(pending.ssid));
                memcpy(pending.password, draft.password, sizeof(pending.password));
            }
            expected = current;
            expires = now + LEASE_MS;
            cancelled = false;
            published = copy;
        }
        portEXIT_CRITICAL(&lock);
        mbedtls_platform_zeroize(&draft, sizeof(draft));
        if (!claimed) {
            return "busy";
        }
        if (!encode(&copy, result, capacity)) {
            check_cancel();
            return "internal_error";
        }
        if (wake_app) {
            wake_app();
        }
        return NULL;
    }
    bool cancel = !strcmp(op, "network.cancel");
    portENTER_CRITICAL(&lock);
    bool valid = published.id && published.id == id;
    bool wake = valid && cancel && cancel_locked();
    if (valid) {
        copy = published;
        if (copy.stage < DONE) {
            copy.elapsed = now - copy.start;
            // Extending a lease can only make the existing wakeup early.
            if (!cancelled && now < expires) {
                expires = now + LEASE_MS;
            }
        }
    }
    portEXIT_CRITICAL(&lock);
    if (!valid) {
        return "stale_job";
    }
    if (wake && wake_app) {
        wake_app();
    }
    return encode(&copy, result, capacity) ? NULL : "internal_error";
}

const char *check_networks(bool scan, char *result, size_t capacity)
{
    const char *error = scan ? check_request("network.scan", 0, NULL, result, capacity) : "busy";
    if (error && !strcmp(error, "busy")) {
        portENTER_CRITICAL(&lock);
        uint32_t job = published.id;
        portEXIT_CRITICAL(&lock);
        error = check_request("network.status", job, NULL, result, capacity);
    }
    return error;
}

// Only the main task advances stages. Ignore late DNS replies from earlier jobs.
static progress_t trial;
static uint32_t sync_before, trial_link;
static int64_t deadline;
static bool completed, beside_hotspot;
static const char *failure;

int64_t check_deadline(void)
{
    portENTER_CRITICAL(&lock);
    bool active = active_locked();
    bool ready = cancelled || trial.id != published.id;
    int64_t next = expires;
    portEXIT_CRITICAL(&lock);
    if (!active) {
        return INT64_MAX;
    }
    if (ready || (trial.stage == DNS && completed)) {
        return 0;
    }
    if (trial.start + JOB_MS < next) {
        next = trial.start + JOB_MS;
    }
    // While queued, the forecast worker will signal when the original link is free.
    return trial.stage != QUEUED && deadline < next ? deadline : next;
}

void check_reply(uint32_t job, const char *error)
{
    if (trial.id == job && trial.stage == DNS) {
        completed = true;
        failure = error;
    }
}

static void advance(stage_t next, int timeout_ms)
{
    trial.stage = next;
    deadline = inkpanel_millis() + timeout_ms;
    completed = false;
}

static const char *step(int64_t now, bool worker_busy)
{
    if (trial.stage == QUEUED) {
        beside_hotspot = network_is_setup();
        // Drain any in-flight forecast on its original network.
        if (worker_busy && !beside_hotspot) {
            return NULL;
        }
        if (trial.scan) {
            advance(SCANNING, 12000);
            return network_scan_start() == ESP_OK ? NULL : "wifi";
        }
        advance(WIFI, 15000);
        esp_err_t err = network_station(pending.ssid, pending.password);
        mbedtls_platform_zeroize(&pending, sizeof(pending));
        sync_before = network_status().sync_generation;
        return err == ESP_OK ? NULL : "wifi";
    }
    if (now >= deadline) {
        return trial.stage == SCANNING ? "timeout" : names[trial.stage];
    }
    if (trial.stage == SCANNING) {
        esp_err_t err = network_scan_poll(trial.ssids, &trial.count);
        if (err == ESP_OK) {
            trial.stage = DONE;
        }
        return err == ESP_OK || err == ESP_ERR_NOT_FINISHED ? NULL : "wifi";
    }
    network_status_t net = network_status();
    if (trial.stage == WIFI && (net.associated || net.has_ip)) {
        advance(DHCP, 15000);
    }
    if (trial.stage == DHCP && !net.has_ip && !net.associated) {
        return "wifi";
    }
    if (trial.stage == DHCP && net.has_ip && network_station_ipv4(trial.ip)) {
        trial_link = network_link_generation();
        trial.rssi = net.rssi;
        advance(DNS, 12000);
        if (!check_submit(trial.id)) {
            return "busy";
        }
    }
    if (trial.stage >= DNS && (!net.has_ip || network_link_generation() != trial_link)) {
        return "disconnected";
    }
    if (trial.stage == DNS && completed) {
        if (failure) {
            return "dns";
        }
        advance(TIME_SYNC, 20000);
    }
    if (trial.stage == TIME_SYNC && net.time_synced && net.sync_generation != sync_before) {
        trial.stage = DONE;
    }
    return NULL;
}

bool check_tick(uint32_t revision, bool normal, bool worker_busy)
{
    int64_t now = inkpanel_millis();
    portENTER_CRITICAL(&lock);
    bool active = active_locked();
    if (active && trial.id != published.id) {
        trial = published;
    }
    bool cancel = cancelled, expired = now >= expires, stale = expected != revision;
    portEXIT_CRITICAL(&lock);
    if (!active) {
        return false;
    }
    bool started = trial.stage != QUEUED;
    bool allowed = normal || (trial.scan && network_is_setup());
    if (cancel || expired || stale || !allowed || now - trial.start >= JOB_MS) {
        trial.stage = cancel ? CANCELLED : FAILED;
        trial.error = cancel ? NULL : stale ? "stale" : !allowed ? "busy" : "timeout";
    } else {
        trial.error = step(now, worker_busy);
        started = started || trial.stage != QUEUED;
        if (trial.error) {
            trial.stage = FAILED;
        }
    }
    if (trial.stage >= DONE) {
        mbedtls_platform_zeroize(&pending, sizeof(pending));
        if (started && beside_hotspot && trial.stage != DONE) {
            network_scan_cancel();
        } else if (started && !beside_hotspot) {
            // Even a successful trial is temporary. The display and forecast cache stay untouched.
            network_stop();
            if (normal && !stale && restore_network() != ESP_OK) {
                trial.stage = FAILED;
                trial.error = "disconnected";
            }
        }
    }
    trial.elapsed = inkpanel_millis() - trial.start;
    portENTER_CRITICAL(&lock);
    published = trial;
    portEXIT_CRITICAL(&lock);
    // This pass still belongs to the trial. Resume normal services on the next one.
    if (trial.stage >= DONE && wake_app) {
        wake_app();
    }
    return true;
}
