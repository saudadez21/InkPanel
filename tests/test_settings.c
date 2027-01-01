// Exercise the same commit path through setup and USB.
#undef NDEBUG
#include <assert.h>
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "inkpanel/settings.h"
#include "weather/places.h"
#include "inkpanel/image_store.h"
#include "inkpanel/network.h"
#include "inkpanel/protocol.h"
#include "inkpanel/scheduler.h"
#include <time.h>

static bool synced;
static time_t now_utc = 1797872400;
network_status_t network_status(void)
{
    return (network_status_t){.time_synced = synced};
}

static bool locked, fail_write;
static bool fail_erase, fail_purge, fail_finish, incompatible;
static bool replaced; // An earlier record, with its passwords, is still in flash.
static uint8_t slots[IMAGE_SLOT_COUNT][2][IMAGE_BYTES];
static int erases, uploads, reads;
static int writes;
static panel_config_t stored;
typedef bool *SemaphoreHandle_t;
#define xSemaphoreCreateMutex() (&locked)
#define xSemaphoreTake(m, wait) (assert(!*(m)), *(m) = true)
#define xSemaphoreGive(m) (assert(*(m)), *(m) = false)
#define esp_random() (INT32_MAX - 2)
#define mbedtls_platform_zeroize(p, n) memset(p, 0, n)

esp_err_t config_save(const panel_config_t *next)
{
    assert(locked || stored.clear_pending);
    if (fail_write) {
        return ESP_FAIL;
    }
    stored = *next;
    replaced = true;
    ++writes;
    return ESP_OK;
}

esp_err_t config_purge(void)
{
    assert(stored.clear_pending && !stored.ssid[0] == !stored.password[0]);
    if (fail_purge) {
        return ESP_FAIL;
    }
    replaced = false;
    return ESP_OK;
}

void network_fill_random(void *out, size_t length)
{
    assert(locked && length == 12);
    memset(out, 0x78, length);
}

esp_err_t config_reset(panel_config_t *next, bool clear_pending, const uint8_t random[12])
{
    assert(random[0] == 0x78 && random[11] == 0x78);
    config_defaults(next);
    next->clear_pending = clear_pending ? IMAGE_SLOT_MASK : 0;
    return config_save(next);
}

const char *image_store_status(uint8_t slot, uint32_t id)
{
    assert(slot >= 1 && slot <= IMAGE_SLOT_COUNT);
    return id ? "ready" : "empty";
}

const char *image_store_read(uint8_t slot, uint32_t id, uint8_t *frame)
{
    assert(locked);
    ++reads;
    if (!id) {
        return "image_missing";
    }
    if (frame) {
        memcpy(frame, slots[slot - 1][id & 1], IMAGE_BYTES);
    }
    return NULL;
}

const char *image_store_write(uint8_t slot, uint32_t current, const uint8_t *frame, uint32_t *next)
{
    assert(locked && current == stored.image_ids[slot - 1]);
    ++uploads;
    *next = current + 1;
    memcpy(slots[slot - 1][*next & 1], frame, IMAGE_BYTES);
    return NULL;
}

const char *image_store_can_clear(uint8_t slot)
{
    assert(locked);
    assert(slot >= 1 && slot <= IMAGE_SLOT_COUNT);
    return incompatible ? "image_incompatible" : NULL;
}

const char *image_store_clear(uint8_t slot)
{
    assert((stored.clear_pending & (1u << (slot - 1))) && !stored.image_ids[slot - 1]);
    assert(stored.image_slot != slot || stored.image_source == IMAGE_BUILTIN);
    if (fail_erase) {
        return "image_io";
    }
    ++erases;
    memset(slots[slot - 1], 0xff, sizeof(slots[slot - 1]));
    fail_write = fail_finish;
    return NULL;
}

#define time(unused) now_utc
#include "settings.c"
#undef time

static protocol_state_t parser;
static const protocol_settings_t service = {
    .json = settings_json,
    .list_images = settings_images_json,
    .revision = settings_revision,
    .save = settings_save,
    .save_image = settings_save_image,
    .clear_image = settings_clear_image,
    .read_image = settings_read_saved_image,
    .reset = settings_reset,
};

static uint32_t reset_id(void)
{
    return 941;
}

static const char *command(const char *line)
{
    const protocol_info_t device = {.settings = &service, .new_reset_id = reset_id};
    protocol_status_t status = {0};
    static char response[PROTOCOL_RESPONSE_SIZE];
    while (*line) {
        assert(!protocol_feed(&parser, (uint8_t)*line++, &device, &status, response));
    }
    assert(protocol_feed(&parser, '\n', &device, &status, response));
    return response;
}

// Replace a selected image with a black frame. Disconnect after each possible
// acknowledgement, including the last one before image.save.
static uint32_t interrupted_uploads(uint32_t rev, const uint8_t *original)
{
    enum { CHUNK = 400 };
    static const uint8_t black[IMAGE_BYTES];
    uint8_t pixels[IMAGE_BYTES];
    int old_uploads = uploads, old_writes = writes;
    uint32_t id = stored.image_ids[3];
    unsigned blocks = (IMAGE_BYTES + CHUNK - 1) / CHUNK;
    for (unsigned cut = 1; cut <= blocks + 1; ++cut) {
        char line[PROTOCOL_REQUEST_MAX + 1];
        for (unsigned offset = 0; offset < cut * CHUNK && offset < IMAGE_BYTES; offset += CHUNK) {
            char frame[32] = "";
            if (offset) {
                snprintf(frame, sizeof(frame), ",\"frame\":%" PRIu32, parser.frame);
            }
            int bytes = IMAGE_BYTES - offset < CHUNK ? IMAGE_BYTES - offset : CHUNK;
            snprintf(line, sizeof(line),
                     "{\"v\":1,\"id\":1,\"op\":\"transfer.write\",\"revision\":%" PRIu32
                     ",\"offset\":%u%s,\"data\":\"%0*d\"}",
                     rev, offset, frame, 2 * bytes, 0);
            assert(strstr(command(line), "\"ok\":true") && parser.uploaded == offset + bytes);
        }
        snprintf(line, sizeof(line),
                 "{\"v\":1,\"id\":2,\"op\":\"image.save\",\"slot\":4,\"revision\":%" PRIu32 ",\"frame\":%" PRIu32
                 ",\"crc32\":\"%08" PRIx32 "\"}",
                 rev, parser.frame, image_crc32(black, IMAGE_BYTES));
        if (cut <= blocks) {
            protocol_disconnect(&parser);
            assert(!parser.pixels && !parser.uploaded);
            assert(strstr(command(line), "stale_frame") && uploads == old_uploads);
        } else {
            // All bytes reach the other bank, but the profile commit fails.
            fail_write = true;
            assert(strstr(command(line), "unavailable") && uploads == old_uploads + 1);
            fail_write = false;
        }
        assert(settings_revision() == rev && writes == old_writes && stored.image_ids[3] == id);
        assert(!settings_read_saved_image(rev, 4, pixels) && !memcmp(pixels, original, IMAGE_BYTES));
    }
    panel_config_t reboot = stored;
    rev = settings_init(&reboot);
    assert(!settings_render(&reboot, scheduler_manual_target(&reboot), NULL, 0, pixels));
    assert(!memcmp(pixels, original, IMAGE_BYTES));
    return rev;
}

static void check_gray_levels(const uint8_t *pixels)
{
    unsigned levels = 0;
    for (size_t i = 0; i < DISPLAY_GRAY_BYTES; ++i) {
        for (int shift = 0; shift < 8; shift += 2) {
            levels |= 1u << ((pixels[i] >> shift) & 3);
        }
    }
    assert(levels == 15);
}

int main(void)
{
    static uint8_t ref[DISPLAY_GRAY_BYTES], pixels[DISPLAY_GRAY_BYTES];
    bool sample;
    uint32_t saved = 0;
    panel_config_t initial, actual;
    config_defaults(&initial);
    initial.panel = PANEL_WEATHER;
    initial.location = PAPERHAVEN;
    memcpy(initial.ap_password, "SETUPSECRET", sizeof("SETUPSECRET"));
    assert(settings_revision() == 0);
    uint32_t first = settings_init(&initial);
    assert(first == INT32_MAX - 1);
    assert(!settings_preview(first, "{\"dateStyle\":0}", ref, &sample) && sample);
    check_gray_levels(ref);
    assert(!strcmp(settings_save(first, "{}", &saved), "invalid_config"));
    assert(!strcmp(settings_preview(first, "{\"dateStyle\":1,\"dateStyle\":2}", pixels, &sample), "invalid_config"));
    assert(!strcmp(settings_preview(first, "{\"dateStyle\":4}", pixels, &sample), "invalid_config"));
    assert(!strcmp(settings_save(first, "{\"ssid\":\"Lab\",\"open\":true,\"dateStyle\":3}", &saved), "invalid_config"));
    assert(!strcmp(settings_save(first, "{\"password\":\"word\\u0000\"}", &saved), "invalid_config"));
    assert(!strcmp(settings_preview(first, "{\"dateStyle\":[]}", pixels, &sample), "invalid_config"));
    assert(!writes && !saved && !locked);

    // The HTTP preview applies the theme and stays upright.
    const char *draft = "{\"dateStyle\":1,\"dark\":true,\"rotate180\":true}";
    assert(!settings_preview(first, draft, pixels, &sample) && sample);
    assert(!settings_preview(first, "{\"dateStyle\":1}", ref, &sample));
    for (int i = 0; i < DISPLAY_GRAY_BYTES; ++i) {
        assert((ref[i] ^ pixels[i]) == 255);
    }
    assert(!writes && !locked);
    const char *wifi = "{\"ssid\":\"Workshop\",\"password\":\"TestSecret\",\"dateStyle\":2}";
    fail_write = true;
    assert(!strcmp(settings_save(first, wifi, &saved), "unavailable"));
    assert(!writes && !saved && settings_read(&actual) == first && !actual.ssid[0]);
    fail_write = false;
    assert(!settings_save(first, wifi, &saved) && saved == INT32_MAX);
    assert(writes == 1 && stored.prefs.date_style == DATE_ISO);
    // The HTTP save won. Even a valid USB edit from the same snapshot must fail.
    assert(
        strstr(command("{\"id\":3,\"v\":1,\"op\":\"config.set\",\"revision\":2147483646,\"patch\":{\"dateStyle\":1}}"),
               "stale_revision"));
    assert(stored.prefs.date_style == DATE_ISO && settings_revision() == saved);
    const char *readback = command("{\"id\":4,\"v\":1,\"op\":\"config.get\"}");
    assert(strstr(readback, "Workshop") && !strstr(readback, "password") && !strstr(readback, "apPassword"));
    assert(!strstr(readback, "TestSecret") && !strstr(readback, "SETUPSECRET"));
    assert(writes == 1 && !locked);
    weather_t observation = weather_sample();
    observation.location = initial.location;
    observation.updated = now_utc;
    observation.current = -3;
    assert(!settings_cache(first, &observation));
    assert(settings_cache(saved, &observation));
    --observation.updated;
    assert(!settings_cache(saved, &observation));
    ++observation.updated;
    assert(!settings_preview(saved, "{}", pixels, &sample) && !sample);
    assert(!settings_render(&stored, TARGET_WEATHER, &observation, 0, ref) && !memcmp(pixels, ref, DISPLAY_GRAY_BYTES));
    now_utc += WEATHER_CACHE_SECONDS - 1;
    assert(!settings_preview(saved, "{}", pixels, &sample) && !sample && !memcmp(pixels, ref, DISPLAY_GRAY_BYTES));
    ++now_utc;
    assert(!settings_preview(saved, "{}", pixels, &sample) && sample);
    assert(!settings_cache(saved, &observation));
    now_utc = observation.updated - 1;
    assert(!settings_preview(saved, "{}", pixels, &sample) && sample);
    now_utc = observation.updated;
    assert(!settings_preview(saved, "{\"name\":\"Renamed\"}", pixels, &sample) && !sample);
    assert(!settings_preview(saved, "{\"latitude\":5}", pixels, &sample) && sample);
    assert(!settings_preview(saved, "{}", pixels, &sample) && !sample && writes == 1);
    assert(strstr(command("{\"id\":5,\"v\":1,\"op\":\"config.set\",\"revision\":2147483647,"
                          "\"patch\":{\"latitude\":5}}"),
                  "\"saved\":true"));
    assert(settings_read(&actual) == 1 && actual.location.latitude == 5);
    assert(!settings_preview(1, "{}", pixels, &sample) && sample);
    assert(!strcmp(actual.password, "TestSecret") && !strcmp(actual.ap_password, "SETUPSECRET"));
    assert(!settings_cache(saved, &observation) && !settings_cache(1, &observation));
    assert(!strcmp(settings_preview(saved, "{}", pixels, &sample), "stale_revision"));
    assert(!strcmp(settings_reset(saved, &saved), "stale_revision"));
    assert(!strcmp(settings_save(saved, draft, &first), "stale_revision"));
    assert(writes == 2 && stored.location.latitude == 5 && stored.prefs.date_style == DATE_ISO);
    const char *reset = "{\"id\":7,\"v\":1,\"op\":\"system.reset\",\"revision\":1,\"confirm\":941}";
    assert(strstr(command(reset), "confirmation_expired") && writes == 2);
    assert(strstr(command("{\"id\":6,\"v\":1,\"op\":\"system.reset.prepare\",\"revision\":1}"), "\"reset_id\":941"));
    assert(strstr(command(reset), "\"revision\":2,\"saved\":true"));
    assert(writes == 4 && erases == IMAGE_SLOT_COUNT);
    assert(settings_read(&actual) == 2 && !actual.ssid[0] && !locked);

    // Calendar previews can use a labelled sample date. A cold display cannot.
    const char *calendar = "{\"panel\":\"calendar\",\"calendarEvents\":[{\"title\":\"New Year\","
                           "\"date\":\"2026-01-01\",\"yearly\":true}]}";
    assert(!settings_preview(2, calendar, pixels, &sample) && sample);
    assert(!settings_today(&actual));
    assert(settings_read(&actual) == 2 && actual.panel == PANEL_IMAGE && actual.image_source == IMAGE_BUILTIN);
    assert(!settings_save(2, wifi, &saved));
    assert(!settings_save(saved, calendar, &saved));
    assert(settings_read(&actual) == saved && actual.panel == PANEL_CALENDAR && actual.prefs.date_style == DATE_ISO);
    assert(!strcmp(settings_render(&actual, TARGET_CALENDAR, NULL, 0, ref), "render_failed"));
    readback = command("{\"id\":9,\"v\":1,\"op\":\"config.get\"}");
    assert(strstr(readback, "\"panel\":\"calendar\"") && strstr(readback, "\"yearly\":true"));
    assert(strstr(readback, "\"date\":\"2026-01-01\"") && strstr(readback, "\"mondayStart\":false"));
    synced = true;
    assert(settings_today(&actual));
    assert(!settings_render(&actual, TARGET_CALENDAR, NULL, settings_today(&actual), ref));
    assert(!memcmp(pixels, ref, DISPLAY_GRAY_BYTES));
    assert(!settings_preview(saved, "{\"calendarEvents\":[]}", pixels, &sample) && !sample);
    assert(memcmp(pixels, ref, DISPLAY_GRAY_BYTES));
    assert(!settings_preview(saved,
                             "{\"calendarEvents\":[{\"date\":\"2027-01-01\",\"yearly\":false,\"title\":\"New Year\"}]}",
                             pixels, &sample));
    assert(!memcmp(pixels, ref, DISPLAY_GRAY_BYTES));

    // Changing the first weekday alters the preview without changing the saved calendar.
    const char *monday = "{\"mondayStart\":true}";
    assert(!settings_preview(saved, monday, pixels, &sample) && !sample);
    assert(memcmp(pixels, ref, DISPLAY_GRAY_BYTES));
    check_gray_levels(pixels);
    assert(!settings_preview(saved, "{\"mondayStart\":true,\"dark\":true}", ref, &sample));
    for (size_t i = 0; i < DISPLAY_GRAY_BYTES; ++i) {
        assert((ref[i] ^ pixels[i]) == 255);
    }
    assert(!settings_preview(saved, "{\"mondayStart\":true,\"calendarEvents\":[]}", ref, &sample));
    assert(memcmp(pixels, ref, DISPLAY_GRAY_BYTES));
    assert(settings_read(&actual) == saved && !actual.calendar.monday_start);
    actual.calendar.monday_start = true;
    assert(!settings_render(&actual, TARGET_CALENDAR, NULL, settings_today(&actual), ref));
    assert(!memcmp(pixels, ref, DISPLAY_GRAY_BYTES));

    // Calendar depends only on local time, regardless of forecast availability.
    observation.location = actual.location;
    observation.updated = now_utc;
    assert(settings_cache(saved, &observation));
    assert(!settings_preview(saved, monday, pixels, &sample) && !sample && !memcmp(pixels, ref, DISPLAY_GRAY_BYTES));
    now_utc += WEATHER_CACHE_SECONDS;
    assert(!settings_preview(saved, monday, pixels, &sample) && !sample && !memcmp(pixels, ref, DISPLAY_GRAY_BYTES));
    now_utc = 1797915600; // Midnight in New York.
    assert(!settings_preview(saved, monday, pixels, &sample) && !sample && memcmp(pixels, ref, DISPLAY_GRAY_BYTES));
    observation.updated = now_utc;
    assert(settings_cache(saved, &observation));
    assert(!settings_preview(saved, "{\"panel\":\"weather\"}", pixels, &sample) && !sample);
    assert(!settings_render(&actual, TARGET_WEATHER, &observation, 0, ref));
    assert(!memcmp(pixels, ref, DISPLAY_GRAY_BYTES));
    assert(!settings_save(saved, "{\"panel\":\"weather\"}", &saved));
    assert(settings_read(&actual) == saved && actual.panel == PANEL_WEATHER && actual.prefs.date_style == DATE_ISO);
    assert(!strcmp(actual.calendar.events[0].title, "New Year") && !strcmp(actual.password, "TestSecret"));
    assert(!locked && writes == 7);

    const char *image = "{\"panel\":\"image\",\"imageSource\":\"custom\",\"imageSlot\":1}";
    assert(!strcmp(settings_save(saved, image, &saved), "image_missing"));
    assert(!strcmp(settings_clear_image(saved, 1, &saved), "image_missing"));
    assert(!strcmp(settings_preview(saved, image, pixels, &sample), "image_missing"));
    assert(!strcmp(settings_save_image(saved, 1, "{\"panel\":\"weather\"}", ref, &saved), "invalid_config"));
    assert(!strcmp(settings_save_image(saved, 1, "{\"dark\":true}", ref, &saved), "invalid_config"));
    assert(!strcmp(settings_read_saved_image(saved, 1, pixels), "image_missing"));
    memset(ref, 0xb3, sizeof(ref));
    ref[IMAGE_BYTES - 1] = 0x1b;
    uint32_t prior = saved;
    assert(!settings_save_image(saved, 1, "{}", ref, &saved));
    assert(stored.panel == PANEL_WEATHER && stored.image_ids[0] == 1 && !strcmp(stored.ssid, "Workshop"));
    assert(!strcmp(settings_read_saved_image(prior, 1, pixels), "stale_revision"));
    assert(!settings_read_saved_image(saved, 1, pixels) && !memcmp(ref, pixels, IMAGE_BYTES));
    assert(!settings_save(saved, image, &saved));
    assert(stored.panel == PANEL_IMAGE && stored.image_ids[0] == 1);
    assert(!settings_preview(saved, "{}", pixels, &sample) && !sample && !memcmp(pixels, ref, IMAGE_BYTES));
    check_gray_levels(pixels);
    assert(!settings_preview(saved, "{\"dark\":true}", pixels, &sample) && pixels[0] == 0x4c &&
           pixels[IMAGE_BYTES - 1] == 0xe4);
    assert(strstr(command("{\"id\":1,\"v\":1,\"op\":\"config.get\"}"), "\"images\":[\"ready\""));
    assert(!settings_save(saved, "{\"panel\":\"weather\"}", &saved));
    assert(stored.image_ids[0] == 1 && stored.prefs.date_style == DATE_ISO && !strcmp(stored.password, "TestSecret"));
    assert(!settings_save(saved, image, &saved));
    uint32_t before = saved;
    incompatible = true;
    assert(!strcmp(settings_clear_image(saved, 1, &saved), "image_incompatible"));
    assert(!strcmp(settings_reset(saved, &saved), "image_incompatible"));
    assert(settings_revision() == before && stored.image_ids[0] == 1);
    incompatible = false;
    fail_write = true;
    assert(!strcmp(settings_save_image(saved, 1, image, pixels, &saved), "unavailable"));
    assert(!strcmp(settings_clear_image(saved, 1, &saved), "unavailable"));
    assert(stored.image_ids[0] == 1 && settings_revision() == before && erases == IMAGE_SLOT_COUNT);
    assert(!settings_render(&stored, TARGET_IMAGE1, NULL, 0, pixels) && !memcmp(pixels, ref, IMAGE_BYTES));
    fail_write = false;
    actual = stored;
    memset(ref, 0x25, sizeof(ref));
    assert(!settings_save_image(saved, 1, image, ref, &saved) && stored.image_ids[0] == 2);
    assert(!strcmp(settings_render(&actual, TARGET_IMAGE1, NULL, 0, pixels), "stale_revision"));
    assert(!strcmp(settings_clear_image(before, 1, &saved), "stale_revision"));
    assert(!settings_clear_image(saved, 1, &saved) && erases == IMAGE_SLOT_COUNT + 1);
    assert(!stored.image_ids[0] && stored.panel == PANEL_IMAGE && stored.image_source == IMAGE_BUILTIN &&
           !strcmp(stored.password, "TestSecret") && !strcmp(stored.calendar.events[0].title, "New Year"));

    // A new board needs no network for its first image, even on the next boot.
    assert(!settings_reset(saved, &saved));
    assert(!settings_save_image(saved, 1, "{}", ref, &saved) && !stored.ssid[0] && stored.panel == PANEL_IMAGE &&
           stored.image_source == IMAGE_BUILTIN);
    assert(!settings_save(saved, image, &saved));
    initial = stored;
    saved = settings_init(&initial);
    assert(saved && stored.panel == PANEL_IMAGE &&
           !settings_render(&initial, scheduler_manual_target(&initial), NULL, 0, pixels));
    assert(!memcmp(pixels, ref, IMAGE_BYTES));
    assert(!strcmp(settings_save(saved, "{\"panel\":\"weather\"}", &saved), "invalid_config"));
    fail_erase = true;
    assert(!strcmp(settings_reset(saved, &saved), "reset_incomplete"));
    assert(stored.clear_pending && stored.panel == PANEL_IMAGE && stored.image_source == IMAGE_BUILTIN);
    assert(settings_revision() == saved);
    assert(!strcmp(settings_read_saved_image(saved, 1, ref), "image_io"));
    assert(!strcmp(settings_save_image(settings_revision(), 1, image, ref, &saved), "image_io"));
    fail_erase = false;
    initial = stored;
    saved = settings_init(&initial);
    assert(saved && !stored.clear_pending && !initial.clear_pending && !stored.image_ids[0]);
    assert(!settings_save_image(saved, 1, image, ref, &saved));
    // Old passwords must be gone before a reset counts as complete, even if it resumes at boot.
    fail_purge = true;
    assert(!strcmp(settings_reset(saved, &saved), "reset_incomplete"));
    assert(stored.clear_pending == IMAGE_SLOT_MASK && !stored.ssid[0] && replaced);
    fail_purge = false;
    fail_finish = true;
    initial = stored;
    assert(settings_init(&initial) && stored.clear_pending && !replaced);
    fail_finish = fail_write = false;
    saved = settings_init(&initial);
    assert(saved && !stored.clear_pending);
    assert(!settings_save_image(saved, 1, image, ref, &saved));
    fail_finish = true;
    assert(!strcmp(settings_clear_image(saved, 1, &saved), "unavailable"));
    assert(stored.clear_pending && !stored.image_ids[0]);
    fail_finish = fail_write = false;
    initial = stored;
    assert(settings_init(&initial) && !stored.clear_pending && !stored.image_ids[0] && !locked);

    // Built-in works with no network or photo. It needs neither slot, even on restart.
    const char *builtin = "{\"panel\":\"image\",\"imageSource\":\"builtin\"}";
    reads = uploads = erases = 0;
    saved = settings_revision();
    assert(!strcmp(settings_save_image(saved, 1, builtin, ref, &saved), "invalid_config"));
    assert(!settings_preview(saved, builtin, pixels, &sample) && !sample);
    check_gray_levels(pixels);
    const uint32_t landscape_crc = 0xe72de0c0u;
    assert(image_crc32(pixels, IMAGE_BYTES) == landscape_crc);
    assert(!settings_save(saved, builtin, &saved));
    assert(stored.panel == PANEL_IMAGE && stored.image_source == IMAGE_BUILTIN && !stored.ssid[0] &&
           !stored.image_ids[0]);
    initial = stored;
    saved = settings_init(&initial);
    assert(saved && !settings_render(&initial, scheduler_manual_target(&initial), NULL, 0, ref));
    assert(!memcmp(pixels, ref, IMAGE_BYTES));
    assert(!settings_preview(saved, "{\"dark\":true}", pixels, &sample) && !sample);
    for (int i = 0; i < IMAGE_BYTES; ++i) {
        assert((ref[i] ^ pixels[i]) == 255);
    }
    assert(!reads && !uploads && !erases);
    assert(!strcmp(settings_save(saved, image, &saved), "image_missing"));
    assert(!strcmp(settings_clear_image(saved, 1, &saved), "image_missing"));
    assert(stored.image_source == IMAGE_BUILTIN);

    // A stored upload leaves Built-in selected. Readback returns the original
    // bytes even when the display is dark and rotated.
    assert(!uploads && stored.image_source == IMAGE_BUILTIN);
    memset(ref, 0x62, sizeof(ref));
    assert(!settings_save_image(saved, 1, " { } ", ref, &saved));
    assert(stored.image_source == IMAGE_BUILTIN && stored.image_ids[0] == 1);
    assert(!settings_save(saved, "{\"dark\":true,\"rotate180\":true}", &saved));
    char read_image[128];
    snprintf(read_image, sizeof(read_image),
             "{\"id\":11,\"v\":1,\"op\":\"image.read\",\"slot\":1,\"revision\":%" PRIu32 "}", saved);
    assert(strstr(command(read_image), "\"bytes\":30000") && !memcmp(parser.pixels, ref, IMAGE_BYTES));
    assert(!settings_save(saved, "{\"dark\":false,\"rotate180\":false}", &saved));
    readback = command("{\"id\":6,\"v\":1,\"op\":\"config.get\"}");
    assert(strstr(readback, "\"imageSource\":\"builtin\"") && strstr(readback, "\"images\":[\"ready\""));
    assert(stored.image_ids[0] == 1 && !settings_preview(saved, image, pixels, &sample));
    assert(!memcmp(pixels, ref, IMAGE_BYTES) && stored.image_source == IMAGE_BUILTIN);
    assert(!settings_save(saved, image, &saved));
    assert(stored.image_source == IMAGE_CUSTOM && stored.image_ids[0] == 1 && uploads == 1 && !erases);
    assert(!settings_save(saved, builtin, &saved));
    assert(!strcmp(settings_save_image(saved, 1, "{\"panel\":\"image\"}", ref, &saved), "invalid_config"));
    assert(!settings_save_image(saved, 1, image, ref, &saved));
    assert(stored.image_source == IMAGE_CUSTOM && stored.image_ids[0] == 2);
    assert(!settings_save(saved, builtin, &saved));
    assert(!settings_clear_image(saved, 1, &saved) && erases == 1 && !stored.image_ids[0]);
    assert(stored.panel == PANEL_IMAGE && stored.image_source == IMAGE_BUILTIN);
    assert(!settings_render(&stored, TARGET_BUILTIN, NULL, 0, pixels) &&
           image_crc32(pixels, IMAGE_BYTES) == landscape_crc);
    assert(!settings_reset(saved, &saved) && stored.panel == PANEL_IMAGE && stored.image_source == IMAGE_BUILTIN);

    // Same generation number, independent slots. A preview does not change selection.
    memset(ref, 0x22, IMAGE_BYTES);
    assert(!settings_save_image(saved, 2, "{}", ref, &saved));
    const char *fourth = "{\"panel\":\"image\",\"imageSource\":\"custom\",\"imageSlot\":4}";
    memset(ref, 0x44, IMAGE_BYTES);
    assert(!strcmp(settings_save_image(saved, 3, fourth, ref, &saved), "invalid_config"));
    assert(!settings_save_image(saved, 4, fourth, ref, &saved));
    assert(stored.image_slot == 4 && stored.image_ids[3] == stored.image_ids[1]);
    readback = command("{\"id\":12,\"v\":1,\"op\":\"image.list\"}");
    assert(strstr(readback, "\"images\":[\"empty\",\"ready\",\"empty\",\"ready\"]"));
    assert(!strstr(readback, "settings"));
    assert(!settings_preview(saved, "{\"imageSlot\":2}", pixels, &sample) && pixels[0] == 0x22);

    // Scheduled targets use the same snapshot and leave the manual selection intact.
    assert(settings_read(&actual) == saved && scheduler_manual_target(&actual) == TARGET_IMAGE4);
    assert(!settings_render(&actual, TARGET_IMAGE2, NULL, 0, pixels) && pixels[0] == 0x22);
    assert(!settings_render(&actual, TARGET_BUILTIN, NULL, 0, pixels) &&
           image_crc32(pixels, IMAGE_BYTES) == landscape_crc);
    assert(!settings_preview(saved, "{\"panel\":\"calendar\"}", pixels, &sample) && !sample);
    uint32_t calendar_crc = image_crc32(pixels, DISPLAY_GRAY_BYTES);
    assert(!settings_render(&actual, TARGET_CALENDAR, NULL, settings_today(&actual), pixels));
    assert(image_crc32(pixels, DISPLAY_GRAY_BYTES) == calendar_crc);
    assert(!strcmp(settings_render(&actual, TARGET_COUNT, NULL, 0, pixels), "render_failed"));
    assert(!strcmp(settings_render(&actual, TARGET_IMAGE3, NULL, 0, pixels), "image_missing"));
    assert(scheduler_manual_target(&actual) == TARGET_IMAGE4 && settings_revision() == saved);
    assert(!settings_render(&actual, scheduler_manual_target(&actual), NULL, 0, pixels));
    assert(!memcmp(pixels, ref, IMAGE_BYTES));
    assert(!strcmp(settings_save(saved, "{\"imageSlot\":3}", &saved), "image_missing"));
    assert(!strcmp(settings_clear_image(saved, 0, &saved), "invalid_config"));
    assert(!strcmp(settings_save_image(saved, 5, "{}", ref, &saved), "invalid_config"));
    assert(!strcmp(settings_read_saved_image(saved, 0, pixels), "invalid_config"));
    saved = interrupted_uploads(saved, ref);
    // An interrupted delete in another slot cannot remove or block slot 4.
    fail_erase = true;
    assert(!strcmp(settings_clear_image(saved, 2, &saved), "image_io"));
    assert(stored.clear_pending == 2 && !stored.image_ids[1] && stored.image_slot == 4);
    assert(!strcmp(settings_read_saved_image(saved, 2, pixels), "image_io"));
    assert(!settings_read_saved_image(saved, 4, pixels) && pixels[0] == 0x44);
    assert(!settings_save_image(saved, 3, "{}", ref, &saved));
    fail_erase = false;
    initial = stored;
    saved = settings_init(&initial);
    assert(!stored.clear_pending && stored.image_source == IMAGE_CUSTOM && stored.image_slot == 4);
    assert(!settings_render(&stored, scheduler_manual_target(&stored), NULL, 0, pixels) &&
           !memcmp(pixels, ref, IMAGE_BYTES));
    assert(!settings_clear_image(saved, 4, &saved) && stored.image_source == IMAGE_BUILTIN);
    assert(stored.image_slot == 4 && stored.image_ids[2] && !stored.image_ids[3]);
    assert(!settings_reset(saved, &saved));
    assert(stored.image_slot == 1 && !stored.image_ids[2] && !stored.clear_pending);

    const char *offline_rotation = "{\"schedule\":{\"mode\":\"rotation\",\"zone\":\"America/New_York\","
                                   "\"entries\":[],\"rotation\":[\"calendar\",\"image4\",\"builtin\"],"
                                   "\"quietStart\":\"\",\"quietEnd\":\"\",\"interval\":15}}";
    assert(!settings_save(saved, offline_rotation, &saved));
    assert(stored.schedule.mode == SCHEDULE_ROTATION && !stored.ssid[0]);
    assert(!strcmp(settings_save(saved,
                                 "{\"schedule\":{\"mode\":\"schedule\",\"zone\":\"America/New_York\","
                                 "\"entries\":[{\"at\":\"06:30\",\"target\":\"builtin\"}],\"rotation\":[],"
                                 "\"quietStart\":\"\",\"quietEnd\":\"\",\"interval\":30}}",
                                 &saved),
                   "invalid_config"));
    assert(!settings_reset(saved, &saved) && stored.schedule.mode == SCHEDULE_MANUAL);

    // Escaped display strings still fit in a single USB response.
    initial = stored;
    memset(initial.ssid, '"', sizeof(initial.ssid) - 1);
    memset(initial.location.name, '"', sizeof(initial.location.name) - 1);
    memset(initial.location.timezone, 'A', sizeof(initial.location.timezone) - 1);
    initial.schedule.count = SCHEDULE_MAX_ENTRIES;
    initial.schedule.rotation_count = TARGET_COUNT;
    for (int i = 0; i < SCHEDULE_MAX_ENTRIES; ++i) {
        initial.schedule.entries[i] = (schedule_entry_t){i, TARGET_CALENDAR};
    }
    for (int i = 0; i < TARGET_COUNT; ++i) {
        initial.schedule.rotation[i] = i;
    }
    initial.calendar.count = CALENDAR_MAX_EVENTS;
    for (int i = 0; i < initial.calendar.count; ++i) {
        calendar_event_t *event = &initial.calendar.events[i];
        memset(event->title, '"', sizeof(event->title) - 1);
        strcpy(event->date, "2028-02-29");
        event->yearly = true;
    }
    assert(settings_init(&initial));
    readback = command("{\"id\":2147483647,\"v\":1,\"op\":\"config.get\"}");
    assert(strstr(readback, "\"yearly\":true") && strlen(readback) < PROTOCOL_RESPONSE_SIZE);
}
