#include "profile.h"

#include <string.h>

#include "cJSON.h"
#include "inkpanel/json_fields.h"
#include "schedule_json.h"

// Raise the version whenever older firmware could misread a record, even if only
// the accepted values grow. An older record loads over the defaults, so a new
// field needs no conversion. Convert renamed or reinterpreted fields by version
// in read_record(). Keep a sample of each released version in test_config.c.
#define PROFILE_SCHEMA 13 // Accepts every IANA time zone.
#define OLDEST_SCHEMA 12
#define DEFAULT_HOST "inkpanel"
#define PROFILE_FIELDS 27
_Static_assert(PROFILE_FIELDS <= JSON_FIELDS_LIMIT, "Too many fields in the profile");
_Static_assert(CALENDAR_MAX_EVENTS == JSON_EVENTS_LIMIT, "Mismatched calendar limits");
_Static_assert(IMAGE_SLOT_COUNT > 0 && IMAGE_SLOT_COUNT <= 8, "The erase mask must fit in one byte");
_Static_assert(IMAGE_SLOT_COUNT == TARGET_COUNT - TARGET_IMAGE1, "Every image slot needs a schedule target");

void config_defaults(panel_config_t *out)
{
    *out = (panel_config_t){
        .panel = PANEL_IMAGE,
        .image_source = IMAGE_BUILTIN,
        .image_slot = 1,
        .calendar = {.timezone = "America/New_York"},
        .schedule =
            {.mode = SCHEDULE_MANUAL, .zone = "America/New_York", .interval = 30, .quiet_start = -1, .quiet_end = -1},
        .location = WEATHER_NEW_YORK,
        .interval = 60,
        .device_name = DEFAULT_HOST,
    };
}

const char *config_panel_name(panel_kind_t panel)
{
    return panel == PANEL_IMAGE ? "image" : panel == PANEL_CALENDAR ? "calendar" : "weather";
}

static bool printable(const char *s, size_t capacity, bool ascii)
{
    for (size_t i = 0; i < capacity; ++i) {
        unsigned char c = s[i];
        if (!c) {
            return true;
        }
        if (c < 32 || c == 127 || (ascii && c > 126)) {
            return false;
        }
    }
    return false;
}

static bool valid_calendar(const calendar_options_t *cal)
{
    if (!printable(cal->timezone, sizeof(cal->timezone), true) || !calendar_zone_valid(cal->timezone) ||
        cal->count < 0 || cal->count > CALENDAR_MAX_EVENTS) {
        return false;
    }
    for (int i = 0; i < cal->count; ++i) {
        const calendar_event_t *event = &cal->events[i];
        if (!printable(event->date, sizeof(event->date), true) || !calendar_date_valid(event->date) ||
            !printable(event->title, sizeof(event->title), true)) {
            return false;
        }
    }
    return true;
}

static bool valid_network(const panel_config_t *cfg)
{
    if (!printable(cfg->ssid, sizeof(cfg->ssid), false) || !printable(cfg->password, sizeof(cfg->password), false)) {
        return false;
    }
    size_t length = strlen(cfg->password);
    return !length || (cfg->ssid[0] && length >= 8 && length <= 63);
}

static bool valid_hostname(const char *name)
{
    size_t n = strspn(name, "abcdefghijklmnopqrstuvwxyz0123456789-");
    return n && n <= 24 && !name[n] && name[0] != '-' && name[n - 1] != '-';
}

static bool screen_interval_valid(int minutes)
{
    return minutes == 0 || minutes == 15 || minutes == 30 || minutes == 60 || minutes == 120 || minutes == 180;
}

static bool valid_preferences(const panel_config_t *cfg)
{
    if (!cfg || (unsigned)cfg->panel > PANEL_IMAGE || (unsigned)cfg->image_source > IMAGE_BUILTIN || !cfg->image_slot ||
        cfg->image_slot > IMAGE_SLOT_COUNT || !valid_network(cfg) ||
        !printable(cfg->device_name, sizeof(cfg->device_name), true) || !valid_hostname(cfg->device_name) ||
        !printable(cfg->ap_password, sizeof(cfg->ap_password), true) ||
        !printable(cfg->location.name, sizeof(cfg->location.name), true)) {
        return false;
    }
    size_t ap = strlen(cfg->ap_password);
    const char *alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    char url[WEATHER_URL_SIZE];
    return (!ap || (ap >= 10 && strspn(cfg->ap_password, alphabet) == ap)) &&
           cfg->location.name[strspn(cfg->location.name, " ")] && weather_url(url, sizeof(url), &cfg->location) &&
           schedule_config_valid(&cfg->schedule) && valid_calendar(&cfg->calendar) &&
           (unsigned)cfg->prefs.date_style <= DATE_ISO && cfg->interval >= 15 && cfg->interval <= 180 &&
           screen_interval_valid(cfg->screen_interval) && (!cfg->lan_setup || cfg->password[0]);
}

bool profile_valid(const panel_config_t *cfg)
{
    if (!valid_preferences(cfg) || !cfg->ap_password[0] || cfg->clear_pending > IMAGE_SLOT_MASK) {
        return false;
    }
    for (int i = 0; i < IMAGE_SLOT_COUNT; ++i) {
        if (cfg->image_ids[i] > INT32_MAX || ((cfg->clear_pending & (1u << i)) && cfg->image_ids[i])) {
            return false;
        }
    }
    // A new custom image draft gets its reference only after a verified write.
    return cfg->schedule.mode != SCHEDULE_MANUAL || cfg->panel != PANEL_IMAGE || cfg->image_source == IMAGE_BUILTIN ||
           cfg->image_ids[cfg->image_slot - 1];
}

static bool copy_string(const cJSON *value, char *dest, size_t capacity)
{
    const char *s = cJSON_GetStringValue(value);
    if (!s || strlen(s) >= capacity) {
        return false;
    }
    memset(dest, 0, capacity);
    memcpy(dest, s, strlen(s));
    return true;
}

static bool integer(const cJSON *value, int min, int max)
{
    return cJSON_IsNumber(value) && value->valueint == value->valuedouble && value->valueint >= min &&
           value->valueint <= max;
}

static bool read_events(calendar_options_t *cal, const cJSON *list)
{
    if (!cJSON_IsArray(list) || cJSON_GetArraySize(list) > CALENDAR_MAX_EVENTS) {
        return false;
    }
    memset(cal->events, 0, sizeof(cal->events));
    cal->count = 0;
    const cJSON *row;
    cJSON_ArrayForEach(row, list)
    {
        calendar_event_t *event = &cal->events[cal->count++];
        const cJSON *yearly = cJSON_GetObjectItemCaseSensitive(row, "yearly");
        if (!cJSON_IsObject(row) || cJSON_GetArraySize(row) != 3 || !cJSON_IsBool(yearly) ||
            !copy_string(cJSON_GetObjectItemCaseSensitive(row, "title"), event->title, sizeof(event->title)) ||
            !copy_string(cJSON_GetObjectItemCaseSensitive(row, "date"), event->date, sizeof(event->date))) {
            return false;
        }
        event->yearly = cJSON_IsTrue(yearly);
    }
    return true;
}

static bool read_field(panel_config_t *cfg, const cJSON *item)
{
    const char *key = item->string;
    if (!strcmp(key, "ssid")) {
        return copy_string(item, cfg->ssid, sizeof(cfg->ssid));
    } else if (!strcmp(key, "apPassword")) {
        return copy_string(item, cfg->ap_password, sizeof(cfg->ap_password));
    } else if (!strcmp(key, "password")) {
        return copy_string(item, cfg->password, sizeof(cfg->password));
    } else if (!strcmp(key, "panel") && cJSON_IsString(item)) {
        if (!strcmp(item->valuestring, "weather")) {
            cfg->panel = PANEL_WEATHER;
        } else if (!strcmp(item->valuestring, "calendar")) {
            cfg->panel = PANEL_CALENDAR;
        } else if (!strcmp(item->valuestring, "image")) {
            cfg->panel = PANEL_IMAGE;
        } else {
            return false;
        }
    } else if (!strcmp(key, "imageSource") && cJSON_IsString(item)) {
        if (!strcmp(item->valuestring, "custom")) {
            cfg->image_source = IMAGE_CUSTOM;
        } else if (!strcmp(item->valuestring, "builtin")) {
            cfg->image_source = IMAGE_BUILTIN;
        } else {
            return false;
        }
    } else if (!strcmp(key, "imageSlot") && integer(item, 1, IMAGE_SLOT_COUNT)) {
        cfg->image_slot = (uint8_t)item->valueint;
    } else if (!strcmp(key, "schedule")) {
        return schedule_read(&cfg->schedule, item);
    } else if (!strcmp(key, "calendarZone")) {
        return copy_string(item, cfg->calendar.timezone, sizeof(cfg->calendar.timezone));
    } else if (!strcmp(key, "calendarEvents")) {
        return read_events(&cfg->calendar, item);
    } else if (!strcmp(key, "mondayStart") && cJSON_IsBool(item)) {
        cfg->calendar.monday_start = cJSON_IsTrue(item);
    } else if (!strcmp(key, "name")) {
        return copy_string(item, cfg->location.name, sizeof(cfg->location.name));
    } else if (!strcmp(key, "timezone")) {
        return copy_string(item, cfg->location.timezone, sizeof(cfg->location.timezone));
    } else if (!strcmp(key, "latitude") && cJSON_IsNumber(item)) {
        cfg->location.latitude = item->valuedouble;
    } else if (!strcmp(key, "longitude") && cJSON_IsNumber(item)) {
        cfg->location.longitude = item->valuedouble;
    } else if (!strcmp(key, "fahrenheit") && cJSON_IsBool(item)) {
        cfg->prefs.fahrenheit = cJSON_IsTrue(item);
    } else if (!strcmp(key, "clock12") && cJSON_IsBool(item)) {
        cfg->prefs.clock_12h = cJSON_IsTrue(item);
    } else if (!strcmp(key, "dateStyle") && integer(item, DATE_DAY_MONTH, DATE_ISO)) {
        cfg->prefs.date_style = (date_style_t)item->valueint;
    } else if (!strcmp(key, "dark") && cJSON_IsBool(item)) {
        cfg->dark = cJSON_IsTrue(item);
    } else if (!strcmp(key, "rotate180") && cJSON_IsBool(item)) {
        cfg->rotate_180 = cJSON_IsTrue(item);
    } else if (!strcmp(key, "interval") && integer(item, 15, 180)) {
        cfg->interval = item->valueint;
    } else if (!strcmp(key, "screenInterval") && integer(item, 0, 180)) {
        cfg->screen_interval = item->valueint;
    } else if (!strcmp(key, "deviceName")) {
        return copy_string(item, cfg->device_name, sizeof(cfg->device_name));
    } else if (!strcmp(key, "lanSetup") && cJSON_IsBool(item)) {
        cfg->lan_setup = cJSON_IsTrue(item);
    } else {
        return false;
    }
    return true;
}

static bool apply_patch(panel_config_t *next, const cJSON *obj, bool network_only)
{
    const cJSON *open = cJSON_GetObjectItemCaseSensitive(obj, "open");
    const cJSON *password = cJSON_GetObjectItemCaseSensitive(obj, "password");
    const cJSON *ssid = cJSON_GetObjectItemCaseSensitive(obj, "ssid");
    if ((open && !cJSON_IsBool(open)) || (ssid && !cJSON_IsString(ssid))) {
        return false;
    }
    bool changed = ssid && strcmp(ssid->valuestring, next->ssid);
    bool replacing = cJSON_IsString(password) && password->valuestring[0];
    if ((changed && !replacing && !cJSON_IsTrue(open)) || (replacing && cJSON_IsTrue(open))) {
        return false;
    }
    bool disable_lan = next->lan_setup &&
                       (changed || cJSON_IsTrue(open) || (replacing && strcmp(password->valuestring, next->password)));
    const cJSON *item;
    cJSON_ArrayForEach(item, obj)
    {
        if (item == open) {
            continue;
        }
        if (network_only && item != ssid && item != password) {
            return false;
        }
        if ((item == password || !strcmp(item->string, "apPassword")) && cJSON_IsString(item) &&
            !item->valuestring[0]) {
            continue; // A blank form field keeps the saved secret.
        }
        if (!read_field(next, item)) {
            return false;
        }
    }
    if (cJSON_IsTrue(open)) {
        memset(next->password, 0, sizeof(next->password));
    }
    if (next->ssid[0] && cJSON_IsFalse(open) && !next->password[0]) {
        return false;
    }
    if (network_only) {
        return next->ssid[0] && valid_network(next);
    }
    if (disable_lan) {
        next->lan_setup = false;
    }
    return valid_preferences(next);
}

esp_err_t config_apply(panel_config_t *in_out, const char *json, uint8_t upload_slot)
{
    if (!in_out || upload_slot > IMAGE_SLOT_COUNT || !json_fields_valid(json)) {
        return ESP_ERR_INVALID_ARG;
    }
    cJSON *obj = cJSON_ParseWithOpts(json, NULL, true);
    if (!obj) {
        return ESP_ERR_NO_MEM;
    }
    panel_config_t next = *in_out;
    // An empty upload patch stores only. Selecting the new image must be explicit,
    // even if an image is already on screen.
    bool ok = apply_patch(&next, obj, false);
    if (ok && upload_slot && obj->child) {
        ok = cJSON_GetObjectItemCaseSensitive(obj, "panel") && next.panel == PANEL_IMAGE &&
             cJSON_GetObjectItemCaseSensitive(obj, "imageSource") && next.image_source == IMAGE_CUSTOM &&
             cJSON_GetObjectItemCaseSensitive(obj, "imageSlot") && next.image_slot == upload_slot;
    }
    cJSON_Delete(obj);
    if (ok) {
        *in_out = next;
    }
    return ok ? ESP_OK : ESP_ERR_INVALID_ARG;
}

esp_err_t config_network_draft(panel_config_t *in_out, const char *json)
{
    if (!in_out || !json_fields_valid(json)) {
        return ESP_ERR_INVALID_ARG;
    }
    cJSON *obj = cJSON_ParseWithOpts(json, NULL, true);
    if (!obj) {
        return ESP_ERR_NO_MEM;
    }
    panel_config_t next = *in_out;
    bool ok = apply_patch(&next, obj, true);
    cJSON *password = cJSON_GetObjectItemCaseSensitive(obj, "password");
    if (cJSON_IsString(password)) {
        memset(password->valuestring, 0, strlen(password->valuestring));
    }
    cJSON_Delete(obj);
    if (ok) {
        *in_out = next;
    }
    memset(&next, 0, sizeof(next));
    return ok ? ESP_OK : ESP_ERR_INVALID_ARG;
}

static esp_err_t read_record(panel_config_t *cfg, const cJSON *obj, bool valid_fields)
{
    const cJSON *version = cJSON_GetObjectItemCaseSensitive(obj, "schema");
    if (!integer(version, 1, INT32_MAX)) {
        return ESP_ERR_INVALID_RESPONSE;
    }
    // A newer schema may contain more fields or nested values.
    if (version->valueint > PROFILE_SCHEMA) {
        return ESP_ERR_NOT_SUPPORTED;
    }
    if (!valid_fields) {
        return ESP_ERR_INVALID_RESPONSE;
    }
    if (version->valueint < OLDEST_SCHEMA) {
        return ESP_ERR_INVALID_VERSION;
    }
    int count = cJSON_GetArraySize(obj);
    bool complete = version->valueint == PROFILE_SCHEMA ? count == PROFILE_FIELDS : count <= PROFILE_FIELDS;
    const cJSON *images = cJSON_GetObjectItemCaseSensitive(obj, "imageIds");
    const cJSON *clear = cJSON_GetObjectItemCaseSensitive(obj, "clearPending");
    const cJSON *open = cJSON_GetObjectItemCaseSensitive(obj, "open");
    if (!complete || !cJSON_IsArray(images) || cJSON_GetArraySize(images) != IMAGE_SLOT_COUNT ||
        !integer(clear, 0, IMAGE_SLOT_MASK) || !cJSON_IsBool(open)) {
        return ESP_ERR_INVALID_RESPONSE;
    }
    cfg->clear_pending = (uint8_t)clear->valueint;
    const cJSON *item;
    size_t index = 0;
    cJSON_ArrayForEach(item, images)
    {
        if (!integer(item, 0, INT32_MAX)) {
            return ESP_ERR_INVALID_RESPONSE;
        }
        cfg->image_ids[index++] = (uint32_t)item->valueint;
    }
    cJSON_ArrayForEach(item, obj)
    {
        if (item != version && item != images && item != clear && item != open && !read_field(cfg, item)) {
            return ESP_ERR_INVALID_RESPONSE;
        }
    }
    bool open_network = cfg->ssid[0] && !cfg->password[0];
    return profile_valid(cfg) && open_network == cJSON_IsTrue(open) ? ESP_OK : ESP_ERR_INVALID_RESPONSE;
}

esp_err_t profile_read(panel_config_t *out, const char *json)
{
    bool valid_fields = json_profile_valid(json);
    cJSON *obj = json ? cJSON_ParseWithOpts(json, NULL, true) : NULL;
    if (!obj) {
        return valid_fields ? ESP_ERR_NO_MEM : ESP_ERR_INVALID_RESPONSE;
    }
    panel_config_t next;
    config_defaults(&next);
    esp_err_t err = read_record(&next, obj, valid_fields);
    cJSON_Delete(obj);
    if (err == ESP_OK) {
        *out = next;
    }
    return err;
}

static bool add_events(cJSON *obj, const calendar_options_t *cal)
{
    cJSON *list = cJSON_AddArrayToObject(obj, "calendarEvents");
    if (!list || cal->count < 0 || cal->count > CALENDAR_MAX_EVENTS) {
        return false;
    }
    for (int i = 0; i < cal->count; ++i) {
        const calendar_event_t *event = &cal->events[i];
        cJSON *row = cJSON_CreateObject();
        if (!cJSON_AddItemToArray(list, row)) {
            cJSON_Delete(row);
            return false;
        }
        if (!cJSON_AddStringToObject(row, "title", event->title) ||
            !cJSON_AddStringToObject(row, "date", event->date) ||
            !cJSON_AddBoolToObject(row, "yearly", event->yearly)) {
            return false;
        }
    }
    return true;
}

static cJSON *make_fields(const panel_config_t *cfg, bool stored)
{
    cJSON *obj = cJSON_CreateObject();
    bool ok = obj && cJSON_AddStringToObject(obj, "ssid", cfg->ssid) &&
              cJSON_AddBoolToObject(obj, "open", cfg->ssid[0] && !cfg->password[0]) &&
              cJSON_AddStringToObject(obj, "name", cfg->location.name) &&
              cJSON_AddNumberToObject(obj, "latitude", cfg->location.latitude) &&
              cJSON_AddNumberToObject(obj, "longitude", cfg->location.longitude) &&
              cJSON_AddStringToObject(obj, "timezone", cfg->location.timezone) &&
              cJSON_AddBoolToObject(obj, "fahrenheit", cfg->prefs.fahrenheit) &&
              cJSON_AddBoolToObject(obj, "clock12", cfg->prefs.clock_12h) &&
              cJSON_AddNumberToObject(obj, "dateStyle", cfg->prefs.date_style) &&
              cJSON_AddBoolToObject(obj, "dark", cfg->dark) &&
              cJSON_AddBoolToObject(obj, "rotate180", cfg->rotate_180) &&
              cJSON_AddNumberToObject(obj, "interval", cfg->interval) &&
              cJSON_AddNumberToObject(obj, "screenInterval", cfg->screen_interval) &&
              cJSON_AddBoolToObject(obj, "lanSetup", cfg->lan_setup) &&
              cJSON_AddStringToObject(obj, "deviceName", cfg->device_name);
    const calendar_options_t *cal = &cfg->calendar;
    ok = ok && schedule_add(obj, &cfg->schedule) && cJSON_AddStringToObject(obj, "calendarZone", cal->timezone) &&
         cJSON_AddBoolToObject(obj, "mondayStart", cal->monday_start) && add_events(obj, cal) &&
         cJSON_AddNumberToObject(obj, "imageSlot", cfg->image_slot) &&
         cJSON_AddStringToObject(obj, "imageSource", cfg->image_source == IMAGE_BUILTIN ? "builtin" : "custom");
    if (stored) {
        ok = ok && cJSON_AddNumberToObject(obj, "schema", PROFILE_SCHEMA) &&
             cJSON_AddStringToObject(obj, "panel", config_panel_name(cfg->panel)) &&
             cJSON_AddStringToObject(obj, "password", cfg->password) &&
             cJSON_AddStringToObject(obj, "apPassword", cfg->ap_password) &&
             cJSON_AddNumberToObject(obj, "clearPending", cfg->clear_pending);
        cJSON *images = ok ? cJSON_AddArrayToObject(obj, "imageIds") : NULL;
        ok = images != NULL;
        for (int i = 0; ok && i < IMAGE_SLOT_COUNT; ++i) {
            ok = cJSON_AddItemToArray(images, cJSON_CreateNumber(cfg->image_ids[i]));
        }
    }
    if (!ok) {
        cJSON_Delete(obj);
        return NULL;
    }
    return obj;
}

struct cJSON *config_public_fields(const panel_config_t *cfg)
{
    return cfg ? make_fields(cfg, false) : NULL;
}

static char *print_fields(cJSON *obj)
{
    char *text = obj ? cJSON_PrintUnformatted(obj) : NULL;
    cJSON_Delete(obj);
    return text;
}

char *config_json(const panel_config_t *cfg)
{
    return print_fields(config_public_fields(cfg));
}

char *profile_write(const panel_config_t *cfg)
{
    return print_fields(make_fields(cfg, true));
}
