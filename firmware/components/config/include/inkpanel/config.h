#pragma once

#include <stdint.h>

#include "inkpanel/calendar.h"
#include "inkpanel/image_store.h"
#include "inkpanel/schedule_config.h"
#include "inkpanel/weather.h"

typedef enum { PANEL_WEATHER, PANEL_CALENDAR, PANEL_IMAGE } panel_kind_t;
typedef enum { IMAGE_CUSTOM, IMAGE_BUILTIN } image_source_t;
enum { PANEL_SSID_SIZE = 33, PANEL_PASSWORD_SIZE = 65 };

typedef struct {
    char ssid[PANEL_SSID_SIZE], password[PANEL_PASSWORD_SIZE], ap_password[13];
    panel_kind_t panel;
    image_source_t image_source;
    uint8_t image_slot;    // One-based custom slot, retained while showing the built-in image.
    uint8_t clear_pending; // Bit i marks an interrupted erase of slot i + 1.
    uint32_t image_ids[IMAGE_SLOT_COUNT];
    calendar_options_t calendar;
    schedule_config_t schedule;
    weather_location_t location;
    weather_preferences_t prefs;
    bool dark, rotate_180;
    int interval;        // Minutes between weather requests.
    int screen_interval; // Minimum minutes between automatic weather draws, 0 for automatic.
    char device_name[25];
    bool lan_setup;
} panel_config_t;

void config_defaults(panel_config_t *out);
const char *config_panel_name(panel_kind_t panel);
// Apply a partial update atomically. Blank password fields keep existing passwords.
// Pass slot zero for settings. An upload leaves preferences unchanged or selects its own slot.
esp_err_t config_apply(panel_config_t *in_out, const char *json, uint8_t upload_slot);
// Only ssid, password and open are accepted for a temporary network check.
esp_err_t config_network_draft(panel_config_t *in_out, const char *json);
// The settings service adds the selected panel separately. Neither password is included.
// Caller frees the result.
char *config_json(const panel_config_t *cfg);
// Build the same redacted fields for a transport response. Caller owns the object.
struct cJSON *config_public_fields(const panel_config_t *cfg);

// Read-only. Only ESP_ERR_NOT_FOUND means a blank InkPanel namespace.
// ESP_ERR_INVALID_RESPONSE identifies a damaged record.
esp_err_t config_load(panel_config_t *out);
// Provision only on first boot, before Wi-Fi and ADC startup.
esp_err_t config_provision(panel_config_t *out);
// USB confirmation required. Available only before radio startup.
esp_err_t config_recover(void);
esp_err_t config_save(const panel_config_t *cfg);
// Overwrite replaced records, which can still hold old passwords. Keeps the current one.
esp_err_t config_purge(void);
// Supply fresh entropy for the new setup password, including during offline USB resets.
esp_err_t config_reset(panel_config_t *out, bool clear_pending, const uint8_t random[12]);
