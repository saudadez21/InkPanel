#include "inkpanel/settings.h"

#include <string.h>
#include <time.h>

#include "cJSON.h"
#include "esp_random.h"
#include "freertos/FreeRTOS.h"
#include "freertos/semphr.h"
#include "generated/alpine.inc"
#include "inkpanel/image_store.h"
#include "inkpanel/network.h"
#include "inkpanel/scheduler.h"
#include "mbedtls/platform_util.h"

// One commit at a time. Hold the mutex across slot and NVS writes, never across
// rendering, network I/O, serial transfers or display updates.
static SemaphoreHandle_t mutex;
static panel_config_t active;
static weather_t cached;
static uint32_t revision;

// The profile must already contain the durable deletion request. Repeating
// these steps after a power loss cannot revive the previous reference.
static const char *finish_clear(panel_config_t *cfg, uint8_t mask)
{
    for (unsigned i = 0; i < IMAGE_SLOT_COUNT; ++i) {
        if (mask & (1u << i)) {
            const char *error = image_store_clear(i + 1);
            if (error) {
                return error;
            }
        }
    }
    if (config_purge() != ESP_OK) {
        return "unavailable";
    }
    cfg->clear_pending &= ~mask;
    if (config_save(cfg) != ESP_OK) {
        cfg->clear_pending |= mask;
        return "unavailable";
    }
    return NULL;
}

uint32_t settings_init(panel_config_t *initial)
{
    mutex = xSemaphoreCreateMutex();
    if (!mutex) {
        return 0;
    }
    if (initial->clear_pending) {
        finish_clear(initial, initial->clear_pending); // Leave USB recovery available even on an I/O failure.
    }
    active = *initial;
    cached = (weather_t){0};
    // A draft from an earlier boot must not match a restarted counter.
    revision = esp_random() % INT32_MAX + 1;
    return revision;
}

uint32_t settings_revision(void)
{
    if (!mutex) {
        return 0;
    }
    xSemaphoreTake(mutex, portMAX_DELAY);
    uint32_t value = revision;
    xSemaphoreGive(mutex);
    return value;
}

uint32_t settings_read(panel_config_t *out)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    *out = active;
    uint32_t value = revision;
    xSemaphoreGive(mutex);
    return value;
}

bool settings_cache(uint32_t expected, const weather_t *data)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    int64_t now = time(NULL);
    bool ok = expected == revision && weather_current(data->updated, now) &&
              (!weather_current(cached.updated, now) || data->updated >= cached.updated) &&
              weather_same_place(&active.location, &data->location);
    if (ok) {
        cached = *data;
    }
    xSemaphoreGive(mutex);
    return ok;
}

uint32_t settings_snapshot(panel_config_t *cfg, const char *images[IMAGE_SLOT_COUNT])
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    *cfg = active;
    uint32_t value = revision;
    for (unsigned i = 0; i < IMAGE_SLOT_COUNT; ++i) {
        images[i] = (cfg->clear_pending & (1u << i)) ? "io" : image_store_status(i + 1, cfg->image_ids[i]);
    }
    xSemaphoreGive(mutex);
    return value;
}

static char *snapshot_json(bool include_settings)
{
    const char *images[IMAGE_SLOT_COUNT];
    panel_config_t cfg;
    uint32_t value = settings_snapshot(&cfg, images);
    cJSON *root = cJSON_CreateObject();
    cJSON *image_list = cJSON_CreateStringArray(images, IMAGE_SLOT_COUNT);
    bool ok = cJSON_AddItemToObject(root, "images", image_list);
    if (!ok) {
        cJSON_Delete(image_list);
    }
    ok = ok && cJSON_AddNumberToObject(root, "revision", value);
    if (ok && include_settings) {
        cJSON *fields = config_public_fields(&cfg);
        ok = cJSON_AddItemToObject(root, "settings", fields);
        if (!ok) {
            cJSON_Delete(fields);
        }
        ok = ok && cJSON_AddStringToObject(root, "panel", config_panel_name(cfg.panel));
    }
    mbedtls_platform_zeroize(&cfg, sizeof(cfg));
    char *result = ok ? cJSON_PrintUnformatted(root) : NULL;
    cJSON_Delete(root);
    return result;
}

char *settings_json(void)
{
    return snapshot_json(true);
}

char *settings_images_json(void)
{
    return snapshot_json(false);
}

int settings_today(const panel_config_t *cfg)
{
    return network_status().time_synced ? calendar_day(time(NULL), cfg->calendar.timezone) : 0;
}

static const char *read_locked(uint8_t slot, uint8_t *frame)
{
    if (!slot || slot > IMAGE_SLOT_COUNT) {
        return "invalid_config";
    }
    return (active.clear_pending & (1u << (slot - 1))) ? "image_io"
                                                       : image_store_read(slot, active.image_ids[slot - 1], frame);
}

const char *settings_read_saved_image(uint32_t expected, uint8_t slot, uint8_t *frame)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    const char *error = expected == revision ? read_locked(slot, frame) : "stale_revision";
    xSemaphoreGive(mutex);
    return error;
}

static const char *read_image(const panel_config_t *cfg, schedule_target_t target, uint8_t *frame)
{
    _Static_assert(DISPLAY_GRAY_BYTES == IMAGE_BYTES, "Check the saved image size");
    _Static_assert(sizeof(alpine) == IMAGE_BYTES, "Check the built-in image size");
    if (target == TARGET_BUILTIN) {
        memcpy(frame, alpine, sizeof(alpine));
        return NULL;
    }
    uint8_t slot = target - TARGET_IMAGE1 + 1;
    xSemaphoreTake(mutex, portMAX_DELAY);
    const char *error =
        cfg->image_ids[slot - 1] == active.image_ids[slot - 1] ? read_locked(slot, frame) : "stale_revision";
    xSemaphoreGive(mutex);
    return error;
}

const char *settings_render(const panel_config_t *cfg, schedule_target_t target, const weather_t *data, int today,
                            uint8_t *frame)
{
    if (!frame || (unsigned)target >= TARGET_COUNT) {
        return "render_failed";
    }
    if (scheduler_image(target)) {
        return read_image(cfg, target, frame);
    }
    bool rendered;
    if (target == TARGET_CALENDAR) {
        calendar_view_t month;
        if (!calendar_view(&month, today, &cfg->calendar)) {
            return "render_failed";
        }
        rendered = calendar_render(frame, DISPLAY_GRAY_BYTES, &month);
    } else {
        weather_view_t view;
        rendered = weather_view(&view, data, cfg->prefs) && dashboard_render(frame, DISPLAY_GRAY_BYTES, &view.forecast);
    }
    return rendered ? NULL : "render_failed";
}

static const char *prepare(uint32_t expected, const char *patch, uint8_t upload_slot, panel_config_t *cfg,
                           weather_t *data)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    bool current = revision == expected;
    if (current) {
        *cfg = active;
        if (data) {
            *data = cached;
        }
    }
    xSemaphoreGive(mutex);
    if (!current) {
        return "stale_revision";
    }
    esp_err_t err = config_apply(cfg, patch, upload_slot);
    return err == ESP_OK ? NULL : err == ESP_ERR_NO_MEM ? "unavailable" : "invalid_config";
}

const char *settings_preview(uint32_t expected, const char *patch, uint8_t *frame, bool *sample)
{
    panel_config_t cfg;
    weather_t data;
    const char *error = prepare(expected, patch, 0, &cfg, &data);
    if (!error) {
        schedule_target_t target = scheduler_manual_target(&cfg);
        int today = 0;
        *sample = false;
        if (target == TARGET_CALENDAR) {
            today = settings_today(&cfg);
            *sample = !today;
            if (*sample) {
                // Use a labelled date only in the preview, never on a cold boot.
                today = calendar_day(1797872400, "America/New_York");
            }
        } else if (target == TARGET_WEATHER) {
            *sample = !weather_current(data.updated, time(NULL)) || !weather_same_place(&data.location, &cfg.location);
            if (*sample) {
                data = weather_sample();
            }
            data.location = cfg.location;
        }
        error = settings_render(&cfg, target, &data, today, frame);
        if (error && !scheduler_image(target)) {
            error = "unavailable";
        }
    }
    if (!error && cfg.dark) {
        for (size_t i = 0; i < DISPLAY_GRAY_BYTES; ++i) {
            frame[i] ^= 0xff;
        }
    }
    mbedtls_platform_zeroize(&cfg, sizeof(cfg));
    return settings_revision() == expected ? error : "stale_revision";
}

static void activate(const panel_config_t *next, uint32_t *saved)
{
    if (!next->ssid[0] || !weather_same_place(&active.location, &next->location)) {
        cached = (weather_t){0};
    }
    active = *next;
    revision = revision == INT32_MAX ? 1 : revision + 1;
    if (saved) {
        *saved = revision;
    }
}

static const char *save(uint32_t expected, uint8_t slot, const char *patch, const uint8_t *pixels, uint32_t *saved)
{
    panel_config_t next;
    const char *error = prepare(expected, patch, slot, &next, NULL);
    if (!error && !next.ssid[0] && scheduler_needs_wifi(&next)) {
        error = "invalid_config";
    }
    if (!error) {
        xSemaphoreTake(mutex, portMAX_DELAY);
        if (expected != revision) {
            error = "stale_revision";
        } else if (pixels && (active.clear_pending & (1u << (slot - 1)))) {
            error = "image_io";
        } else if (pixels) {
            // The current slot stays intact until the verified replacement
            // and its settings can be selected in a single NVS commit.
            error = image_store_write(slot, active.image_ids[slot - 1], pixels, &next.image_ids[slot - 1]);
        } else if (next.schedule.mode == SCHEDULE_MANUAL && next.panel == PANEL_IMAGE &&
                   next.image_source == IMAGE_CUSTOM) {
            error = read_locked(next.image_slot, NULL);
        }
        if (!error && config_save(&next) != ESP_OK) {
            error = "unavailable";
        }
        if (!error) {
            activate(&next, saved);
        }
        xSemaphoreGive(mutex);
    }
    mbedtls_platform_zeroize(&next, sizeof(next));
    return error;
}

const char *settings_save(uint32_t expected, const char *patch, uint32_t *saved)
{
    return save(expected, 0, patch, NULL, saved);
}

const char *settings_save_image(uint32_t expected, uint8_t slot, const char *patch, const uint8_t *pixels,
                                uint32_t *saved)
{
    if (!slot || slot > IMAGE_SLOT_COUNT) {
        return "invalid_config";
    }
    return pixels ? save(expected, slot, patch, pixels, saved) : "image_missing";
}

static esp_err_t reset_profile(panel_config_t *next)
{
    uint8_t random[12];
    network_fill_random(random, sizeof(random));
    esp_err_t err = config_reset(next, true, random);
    mbedtls_platform_zeroize(random, sizeof(random));
    return err;
}

// A single delete touches only its own banks. Factory reset checks every pair
// before dropping any references, including slots with an abandoned first write.
static const char *clear(uint32_t expected, uint8_t slot, uint32_t *saved)
{
    xSemaphoreTake(mutex, portMAX_DELAY);
    if (expected != revision) {
        xSemaphoreGive(mutex);
        return "stale_revision";
    }
    bool reset = slot == 0;
    uint8_t mask = reset ? IMAGE_SLOT_MASK : 1u << (slot - 1);
    if (!reset && !active.image_ids[slot - 1] && !(active.clear_pending & mask)) {
        xSemaphoreGive(mutex);
        return "image_missing";
    }
    for (unsigned i = 0; i < IMAGE_SLOT_COUNT; ++i) {
        if (mask & (1u << i)) {
            const char *check = image_store_can_clear(i + 1);
            if (check) {
                xSemaphoreGive(mutex);
                return check;
            }
        }
    }
    panel_config_t next = active;
    if (!reset) {
        next.image_ids[slot - 1] = 0;
        next.clear_pending |= mask;
        if (slot == next.image_slot) {
            next.image_source = IMAGE_BUILTIN;
        }
    }
    const char *error = "unavailable";
    if ((reset ? reset_profile(&next) : config_save(&next)) == ESP_OK) {
        error = finish_clear(&next, mask);
        // Even a failed erase invalidates drafts referring to the old profile.
        activate(&next, saved);
        if (reset && error) {
            error = "reset_incomplete";
        }
    }
    mbedtls_platform_zeroize(&next, sizeof(next));
    xSemaphoreGive(mutex);
    return error;
}

const char *settings_clear_image(uint32_t expected, uint8_t slot, uint32_t *saved)
{
    return slot && slot <= IMAGE_SLOT_COUNT ? clear(expected, slot, saved) : "invalid_config";
}

const char *settings_reset(uint32_t expected, uint32_t *saved)
{
    return clear(expected, 0, saved);
}
