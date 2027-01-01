#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

#include "inkpanel/protocol.h"
#include "inkpanel/json_fields.h"

static uint32_t revision = 42;

static uint32_t current_revision(void)
{
    return revision;
}

static char *config(void)
{
    assert(revision);
    char *result = malloc(128);
    assert(result);
    snprintf(result, 128, "{\"revision\":%u,\"settings\":{\"dateStyle\":0},\"panel\":\"weather\"}", (unsigned)revision);
    return result;
}

static char *list_images(void)
{
    char *result = malloc(128);
    assert(result);
    snprintf(result, 128, "{\"revision\":%u,\"images\":[\"empty\",\"empty\",\"empty\",\"empty\"]}", (unsigned)revision);
    return result;
}

static const char *save(uint32_t base, const char *patch, uint32_t *saved)
{
    assert(base && base == revision && json_fields_valid(patch));
    if (!strcmp(patch, "{\"dateStyle\":99}")) {
        return "invalid_config";
    }
    *saved = ++revision;
    return NULL;
}

static const char *save_image(uint32_t base, uint8_t slot, const char *patch, const uint8_t *frame, uint32_t *saved)
{
    assert(slot == 4);
    assert(!strcmp(patch, "{}") || !strcmp(patch, "{\"panel\":\"image\",\"imageSource\":\"custom\",\"imageSlot\":4}"));
    for (int i = 0; i < PROTOCOL_FRAME_BYTES; ++i) {
        assert(frame[i] == (uint8_t)i);
    }
    return save(base, patch, saved);
}

static const char *clear_image(uint32_t base, uint8_t slot, uint32_t *saved)
{
    assert(slot == 4);
    return save(base, "{}", saved);
}

static const char *reset(uint32_t base, uint32_t *saved)
{
    return save(base, "{}", saved);
}

static const char *read_image(uint32_t base, uint8_t slot, uint8_t *frame)
{
    assert(base == revision && slot == 1);
    for (int i = 0; i < PROTOCOL_FRAME_BYTES; ++i) {
        frame[i] = (uint8_t)i;
    }
    return NULL;
}

static uint32_t new_reset_id(void)
{
    static uint32_t next = 12345;
    return next++;
}

static bool recovered;
static bool recover(void)
{
    assert(!revision && !recovered);
    recovered = true;
    return true;
}

static const char *network(const char *op, uint32_t id, const char *patch, char *result, size_t capacity)
{
    static uint32_t job;
    static bool scanning;
    const char *stage = "queued";
    const char *ssids = "";
    if (!strcmp(op, "network.scan") || !strcmp(op, "network.test")) {
        scanning = !strcmp(op, "network.scan");
        if (scanning) {
            assert(!id && !patch);
        } else {
            assert(id == revision && json_fields_valid(patch));
        }
        ++job;
    } else {
        assert(!patch && id);
        if (id == INT32_MAX || id == INT32_MAX - 1) {
            // A full result object and an oversized one missing the NUL.
            memset(result, ' ', capacity);
            result[0] = '{';
            result[capacity - 2] = '}';
            if (id == INT32_MAX) {
                result[capacity - 1] = '\0';
            }
            return NULL;
        }
        if (id != job) {
            return "stale_job";
        }
        if (!strcmp(op, "network.cancel")) {
            stage = "cancelled";
        } else {
            assert(!strcmp(op, "network.status"));
            stage = "done";
            ssids = scanning ? ",\"ssids\":[\"Example\"]" : "";
        }
    }
    int n = snprintf(result, capacity,
                     "{\"job\":%u,\"stage\":\"%s\",\"elapsed_ms\":0,\"ip\":null,\"rssi\":null,\"error\":null%s}",
                     (unsigned)job, stage, ssids);
    assert(n > 0 && (size_t)n < capacity);
    return NULL;
}

static const char *management_status(char *result, size_t capacity)
{
    const char status[] = "{\"enabled\":true,\"active\":true,\"ip\":\"192.0.2.10\","
                          "\"hostname\":\"inkpanel.local\",\"mdns\":true}";
    assert(capacity >= sizeof(status));
    memcpy(result, status, sizeof(status));
    return NULL;
}

static protocol_push_t push;
static uint8_t *pending;
static uint32_t expected_ttl;
static bool busy_once;

static const char *refresh(uint32_t *retry_after_ms)
{
    if (busy_once || pending) {
        busy_once = false;
        *retry_after_ms = 725;
        return "busy";
    }
    return NULL;
}

static const char *show(uint32_t base, uint32_t frame, uint32_t ttl_s, uint8_t *pixels, uint32_t *retry_after_ms)
{
    assert(base == revision && ttl_s == expected_ttl && pixels);
    const char *error = refresh(retry_after_ms);
    if (!error) {
        pending = pixels;
        push = (protocol_push_t){.frame = frame, .state = "queued"};
    }
    return error;
}

static void finish_show(void)
{
    for (int i = 0; i < PROTOCOL_FRAME_BYTES; ++i) {
        assert(pending[i] == (uint8_t)i);
    }
    free(pending);
    pending = NULL;
    push.state = "shown";
    push.active = true;
}

static const char *resume(uint32_t frame, uint32_t *retry_after_ms)
{
    const char *error = refresh(retry_after_ms);
    if (error) {
        return error;
    }
    if (frame != push.frame || !push.active) {
        return "stale_frame";
    }
    push.active = false;
    return NULL;
}

int main(int argc, char **argv)
{
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY); // Deliver CRLF, NUL and control bytes unchanged.
#endif
    const char *mode = argc > 1 ? argv[1] : "";
    bool station_pending = !strcmp(mode, "session");
    const protocol_settings_t api = {config,     list_images, current_revision, save,
                                     save_image, clear_image, read_image,       reset};
    const protocol_info_t info = {
        .firmware = "1.2.3-dev.4",
        .board = "Seeed Studio XIAO ESP32-C6",
        .width = 400,
        .height = 300,
        .settings = &api,
        .recover = recover,
        .new_reset_id = new_reset_id,
        .network = network,
        .management_status = !strcmp(mode, "management") || !strcmp(mode, "maximum") ? management_status : NULL,
        .show = show,
        .resume = !strcmp(mode, "no_push") ? NULL : resume,
        .refresh = refresh,
    };
    protocol_status_t status = {
        .uptime_ms = 12345678901LL,
        .revision = 41,
        .apply = "shown",
        .mode = "normal",
        .network = "online",
        .ip = "192.0.2.10",
        .has_ip = true,
        .weather = "idle",
        .weather_age_s = -1,
        .display = "idle",
        .busy_ms = -1,
        .min_heap = 32000,
        .largest_block = 16000,
        .usb_stack = 2560,
        .main_stack = 3200,
        .forecast_stack = 1200,
    };
    if (!strcmp(mode, "corrupt") || !strcmp(mode, "newer") || !strcmp(mode, "unavailable")) {
        revision = 0;
        status.revision = 0;
        status.apply = NULL;
        status.config_issue = mode;
        status.last_error = "config_unavailable";
        status.reset_id = !strcmp(mode, "corrupt") ? 121 : 0;
    } else if (!strcmp(mode, "ap") || !strcmp(mode, "lan")) {
        status.mode = mode;
        status.network = "setup";
        status.has_ip = !strcmp(mode, "lan");
    } else if (!strcmp(mode, "checking")) {
        status.checking = true;
    } else if (!strcmp(mode, "refreshing")) {
        status.display = "refreshing";
    } else if (!strcmp(mode, "maximum")) {
        revision = status.revision = status.reset_id = INT32_MAX;
        status.uptime_ms = status.weather_last_s = status.weather_age_s = INT64_MAX;
        status.min_heap = status.largest_block = status.tx_dropped = UINT32_MAX;
        status.usb_stack = status.main_stack = status.forecast_stack = UINT32_MAX;
        status.busy_ms = INT32_MAX;
        status.network = "unconfigured";
        memcpy(status.ip, "255.255.255.255", sizeof(status.ip));
        status.weather = "fetching";
        status.weather_error = "weather_incomplete";
        status.display = status.apply = "refreshing";
        status.refresh = "partial";
        status.last_error = "image_incompatible";
        status.config_issue = "incompatible";
        push = (protocol_push_t){.frame = INT32_MAX, .state = "refreshing"};
    } else if (!strcmp(mode, "display_busy")) {
        busy_once = true;
    } else if (!strcmp(mode, "ttl")) {
        assert(argc == 3);
        expected_ttl = (uint32_t)strtoul(argv[2], NULL, 10);
    } else if (argc > 1 && !station_pending) {
        status.time_synced = true;
        status.weather = "failed";
        status.weather_age_s = 5000000000LL;
        status.weather_last_s = 1798502400;
        status.weather_error = "weather_http";
        status.display = "ready";
        status.refresh = "partial";
        status.busy_ms = 487;
        status.last_error = argv[1];
    }
    protocol_state_t state = {0};
    const char blank[sizeof(state.line)] = {0};
    char reply[PROTOCOL_RESPONSE_SIZE];
    int c;
    while ((c = getchar()) != EOF) {
        status.saved_revision = revision;
        status.push = push;
        if (recovered) {
            status.reset_id = 0;
            status.config_issue = "restart";
        }
        if (protocol_feed(&state, (uint8_t)c, &info, &status, reply)) {
            assert(c == '\n');
            assert(memchr(reply, '\0', sizeof(reply)));
            assert(!strpbrk(reply, "\r\n"));
            puts(reply);
            if (station_pending) {
                char line[80];
                assert(!protocol_event(line, sizeof(line), "bad\nlabel"));
                assert(!protocol_event(line, 8, "station"));
                int n = protocol_event(line, sizeof(line), "station");
                assert(n > 2 && (size_t)n == strlen(line) && line[0] == '\n' && line[n - 1] == '\n');
                fputs(line + 1, stdout); // puts already supplied the leading LF.
                station_pending = false;
            }
            if (pending) {
                assert(state.pixels != pending);
                if (strcmp(mode, "queued")) {
                    finish_show();
                }
            }
            if (!strcmp(mode, "expire")) {
                status.uptime_ms += 15000;
            } else if (!strcmp(mode, "reset_expiry")) {
                status.uptime_ms += 60000;
            } else if (!strcmp(mode, "reset_busy")) {
                status.checking = !status.checking;
            } else if (!strcmp(mode, "disconnect")) {
                protocol_disconnect(&state);
            } else if (!strcmp(mode, "external_save")) {
                ++revision;
            }
            protocol_expire(&state, status.uptime_ms);
        }
        if (c == '\n') {
            assert(!memcmp(state.line, blank, sizeof(blank)));
        }
    }
    protocol_expire(&state, status.uptime_ms + 15000);
    assert(!state.pixels && !memcmp(state.line, blank, sizeof(blank)));
    if (pending) {
        protocol_disconnect(&state);
        finish_show();
    }
    return 0;
}
