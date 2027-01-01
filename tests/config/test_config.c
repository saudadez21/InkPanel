#undef NDEBUG
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "bootloader_random.h"
#include "esp_random.h"
#include "cJSON.h"
#include "inkpanel/config.h"
#include "inkpanel/json_fields.h"
#include "nvs.h"

// Model the profile before and after a successful commit.
static char profile[JSON_FIELDS_MAX + 1], pending[JSON_FIELDS_MAX + 1];
static bool has_namespace, foreign_keys, entropy, radio;
static int writes;
static bool replaced, purging; // An earlier record remains in flash until it is purged.
static enum { NONE, OPEN, COUNT, QUERY, TYPE, READ, WRITE, COMMIT, PURGE } fault;

void bootloader_random_enable(void)
{
    assert(!radio && !entropy);
    entropy = true;
}

void bootloader_random_disable(void)
{
    assert(entropy);
    entropy = false;
}

void esp_fill_random(void *out, size_t length)
{
    assert(entropy != radio);
    memset(out, writes, length);
}

esp_err_t nvs_open(const char *name, int mode, nvs_handle_t *nvs)
{
    assert(!strcmp(name, "inkpanel"));
    if (fault == OPEN) {
        return ESP_FAIL;
    }
    if (mode == NVS_READONLY && !has_namespace) {
        return ESP_ERR_NVS_NOT_FOUND;
    }
    has_namespace = true;
    *nvs = mode + 1;
    return ESP_OK;
}

void nvs_close(nvs_handle_t nvs)
{
    assert(nvs == 1 || nvs == 2);
    pending[0] = 0;
}

esp_err_t nvs_get_used_entry_count(nvs_handle_t nvs, size_t *used)
{
    assert(nvs == 1 && !profile[0]);
    *used = foreign_keys;
    return fault == COUNT ? ESP_FAIL : ESP_OK;
}

esp_err_t nvs_get_str(nvs_handle_t nvs, const char *key, char *out, size_t *length)
{
    assert(nvs == 1 && !strcmp(key, "profile"));
    if (fault == TYPE) {
        return ESP_ERR_NVS_TYPE_MISMATCH;
    }
    if (fault == (out ? READ : QUERY)) {
        return ESP_FAIL;
    }
    if (!profile[0]) {
        return ESP_ERR_NVS_NOT_FOUND;
    }
    size_t size = strlen(profile) + 1;
    if (out) {
        assert(*length >= size);
        memcpy(out, profile, size);
    }
    *length = size;
    return ESP_OK;
}

esp_err_t nvs_set_str(nvs_handle_t nvs, const char *key, const char *text)
{
    assert(nvs == 2 && !strcmp(key, "profile") && !pending[0] && strlen(text) < sizeof(pending));
    if (fault == WRITE) {
        return ESP_FAIL;
    }
    strcpy(pending, text);
    return ESP_OK;
}

esp_err_t nvs_commit(nvs_handle_t nvs)
{
    assert(nvs == 2 && (pending[0] || purging));
    if (fault == COMMIT) {
        return ESP_FAIL;
    }
    if (purging) {
        replaced = purging = false;
        return ESP_OK;
    }
    replaced |= profile[0] != 0;
    strcpy(profile, pending);
    ++writes;
    return ESP_OK;
}

esp_err_t nvs_purge_all(nvs_handle_t nvs)
{
    assert(nvs == 2 && !pending[0]);
    if (fault == PURGE) {
        return ESP_FAIL;
    }
    purging = true;
    return ESP_OK;
}

static void expect_load_failure(const char *text, esp_err_t error)
{
    int count = writes;
    panel_config_t cfg;
    memset(&cfg, 0x57, sizeof(cfg));
    panel_config_t original;
    memcpy(&original, &cfg, sizeof(cfg));
    assert(strlen(text) < sizeof(profile));
    strcpy(profile, text);
    assert(config_load(&cfg) == error);
    assert(writes == count && !strcmp(profile, text) && !memcmp(&cfg, &original, sizeof(cfg)));
}

static void *no_memory(size_t size)
{
    (void)size;
    return NULL;
}

static bool patch_settings(panel_config_t *cfg, const char *json)
{
    return config_apply(cfg, json, 0) == ESP_OK;
}

static esp_err_t reset_profile(panel_config_t *cfg, bool pending_clear)
{
    uint8_t bytes[12];
    memset(bytes, writes, sizeof(bytes));
    return config_reset(cfg, pending_clear, bytes);
}

static void check_fields(void)
{
    char json[JSON_FIELDS_MAX + 2] = "{";
    for (int i = 0; i < JSON_FIELDS_LIMIT; ++i) {
        size_t used = strlen(json);
        snprintf(json + used, sizeof(json) - used, "%s\"k%d\":0", i ? "," : "", i);
    }
    size_t used = strlen(json);
    strcpy(json + used, "}");
    assert(json_fields_valid(json));
    strcpy(json + used, ",\"extra\":true}");
    assert(!json_fields_valid(json));
    strcpy(json, "{}");
    memset(json + 2, ' ', JSON_FIELDS_MAX - 1);
    json[JSON_FIELDS_MAX] = 0;
    assert(json_fields_valid(json));
    json[JSON_FIELDS_MAX] = ' ';
    json[JSON_FIELDS_MAX + 1] = 0;
    assert(!json_fields_valid(json));
    assert(json_fields_valid(" \t{\"a\":-3.14e+2,\"abc\":true,\"b\":\"\\ud800\\udc00\"}\n"));
    assert(!json_fields_valid("{\"a\":1,\"a\":false}"));
    assert(!json_fields_valid("{\"a\":\"\\u0000\"}"));
    assert(!json_fields_valid("{\"a\":\"\\ud800\"}"));
    assert(!json_fields_valid("{\"a\":\"\\udfff\"}"));
    assert(!json_fields_valid("{\"a\":\"\xf4\x90\x80\x80\"}"));
    assert(!json_fields_valid("{\"a\":\"\xc0\x80\"}"));
    assert(!json_fields_valid("{\"a\":{}}"));
    assert(!json_fields_valid("{\"a\":null}"));
    assert(!json_fields_valid("{\"a\":01}"));
    assert(!json_fields_valid("{\"a\":1e+}"));
    assert(!json_fields_valid("{\"a\":3.}"));
    assert(!json_fields_valid("{\"a\":1}{}"));
    assert(json_fields_valid("{\"calendarEvents\" : [ {\"title\":\"a,b\"}, {\"title\":\"x\"} ]}"));
    assert(!json_fields_valid("{\"other\":[{}]}"));
    assert(!json_fields_valid("{\"calendarEvents\":[{\"calendarEvents\":[]}]}"));
    assert(!json_fields_valid("{\"calendarEvents\":[{\"title\":1,\"title\":2}]}"));
    assert(!json_fields_valid("{\"calendarEvents\":[{},]}"));
    assert(!json_fields_valid("{\"calendarEvents\":[true]}"));
    assert(json_fields_valid("{\"schedule\":{\"entries\":[{\"at\":\"06:00\"}],\"rotation\":[\"calendar\"]}}"));
    assert(!json_fields_valid("{\"entries\":[]}"));
    assert(!json_fields_valid("{\"rotation\":[]}"));
    assert(!json_fields_valid("{\"schedule\":{\"schedule\":{}}}"));
    assert(!json_fields_valid("{\"schedule\":{\"rotation\":[],\"rotation\":[]}}"));
    assert(!json_fields_valid("{\"schedule\":{\"entries\":[{\"at\":1,\"at\":2}]}}"));
    assert(!json_fields_valid("{\"schedule\":{\"entries\":[{},{},{},{},{},{},{},{},{}]}}"));
    assert(!json_fields_valid("{\"schedule\":{\"rotation\":[1,2,3,4,5,6,7,8]}}"));
    assert(!json_fields_valid("{\"schedule\":{\"entries\":[1]}}"));
    assert(!json_fields_valid("{\"schedule\":{\"rotation\":[{}]}}"));
    assert(!json_fields_valid("{\"schedule\":{\"entries\":[{\"rotation\":[]}]}}"));
    assert(!json_fields_valid("{\"schedule\":{\"calendarEvents\":[]}}"));
    assert(!json_profile_valid("{\"schedule\":{\"imageIds\":[]}}"));
    assert(!json_fields_valid("{\"imageIds\":[1,2,3,4]}"));
    assert(json_profile_valid("{\"imageIds\":[1,2,3,4]}"));
    assert(!json_profile_valid("{\"imageIds\":[1,2,3,4,]}"));
    assert(!json_profile_valid("{\"imageIds\":[[]]}"));
    assert(!json_profile_valid("{\"imageIds\":[{}]}"));
    assert(!json_fields_valid(NULL));
}

static void check_bad_records(void)
{
    char valid[sizeof(profile)];
    strcpy(valid, profile);
    cJSON_Hooks hooks = {.malloc_fn = no_memory};
    cJSON_InitHooks(&hooks);
    panel_config_t cfg;
    config_defaults(&cfg);
    assert(config_apply(&cfg, "{\"dark\":true}", 0) == ESP_ERR_NO_MEM && !cfg.dark);
    assert(config_apply(&cfg, "{\"dark\":true,\"dark\":false}", 0) == ESP_ERR_INVALID_ARG);
    expect_load_failure(valid, ESP_ERR_NO_MEM);
    assert(config_recover() == ESP_ERR_INVALID_STATE);
    cJSON_InitHooks(NULL);
    expect_load_failure("not json", ESP_ERR_INVALID_RESPONSE);
    expect_load_failure("{}", ESP_ERR_INVALID_RESPONSE);
    expect_load_failure("{\"schema\":12,\"schema\":13}", ESP_ERR_INVALID_RESPONSE);
    expect_load_failure("{\"schema\":4.5}", ESP_ERR_INVALID_RESPONSE);
    expect_load_failure("{\"schema\":11}", ESP_ERR_INVALID_VERSION);
    expect_load_failure("{\"schema\":14}", ESP_ERR_NOT_SUPPORTED);
    expect_load_failure("{\"schema\":14,\"items\":[1,2]}", ESP_ERR_NOT_SUPPORTED);
    assert(config_recover() == ESP_ERR_INVALID_STATE);

    cJSON *record = cJSON_Parse(valid);
    assert(record && cJSON_GetArraySize(record) == 27);
    const cJSON *item;
    cJSON_ArrayForEach(item, record)
    {
        cJSON *copy = cJSON_Duplicate(record, true);
        cJSON_DeleteItemFromObjectCaseSensitive(copy, item->string);
        char *text = cJSON_PrintUnformatted(copy);
        expect_load_failure(text, ESP_ERR_INVALID_RESPONSE);
        free(text);
        cJSON_Delete(copy);
    }
    cJSON_Delete(record);
    const char *bad[] = {"\"dateStyle\":3",
                         "\"imageIds\":[1,2,3,-1]",
                         "\"imageIds\":[0,0,0]",
                         "\"imageIds\":[0,0,0,0,0]",
                         "\"imageIds\":[0,0,0,2147483648]",
                         "\"imageIds\":[0,1.5,0,0]",
                         "\"imageIds\":[0,0,false,0]",
                         "\"imageSlot\":0",
                         "\"imageSlot\":5",
                         "\"clearPending\":16",
                         "\"clearPending\":true",
                         "\"apPassword\":\"\"",
                         "\"imageSource\":\"bad\"",
                         "\"open\":true",
                         "\"interval\":1",
                         "\"mondayStart\":1",
                         "\"calendarZone\":\"unknown\"",
                         "\"calendarEvents\":true",
                         "\"schedule\":{}",
                         "\"schema\":99"};
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); ++i) {
        char change[100];
        snprintf(change, sizeof(change), "{%s}", bad[i]);
        cJSON *patch = cJSON_Parse(change);
        record = cJSON_Parse(valid);
        assert(
            cJSON_ReplaceItemInObjectCaseSensitive(record, patch->child->string, cJSON_Duplicate(patch->child, true)));
        char *text = cJSON_PrintUnformatted(record);
        expect_load_failure(text,
                            !strcmp(patch->child->string, "schema") ? ESP_ERR_NOT_SUPPORTED : ESP_ERR_INVALID_RESPONSE);
        free(text);
        cJSON_Delete(record);
        cJSON_Delete(patch);
    }
    for (fault = QUERY; fault <= READ; ++fault) {
        expect_load_failure(valid, fault == TYPE ? ESP_ERR_INVALID_VERSION : ESP_FAIL);
        assert(config_recover() == ESP_ERR_INVALID_STATE);
    }
    fault = NONE;
}

static void check_calendar_defaults(const panel_config_t *cfg)
{
    assert(cfg->panel == PANEL_IMAGE && !strcmp(cfg->calendar.timezone, "America/New_York"));
    assert(!cfg->calendar.count && !cfg->calendar.monday_start);
    assert(cfg->image_source == IMAGE_BUILTIN && cfg->image_slot == 1 && !cfg->clear_pending);
    for (int i = 0; i < IMAGE_SLOT_COUNT; ++i) {
        assert(!cfg->image_ids[i]);
    }
}

static void check_unsupported_profile(void)
{
    char original[sizeof(profile)];
    strcpy(original, profile);
    cJSON *record = cJSON_Parse(profile);
    assert(record && cJSON_ReplaceItemInObjectCaseSensitive(record, "schema", cJSON_CreateNumber(11)));
    assert(cJSON_AddStringToObject(record, "obsolete", "unused"));
    char *text = cJSON_PrintUnformatted(record);
    assert(text);
    const int before = writes;
    expect_load_failure(text, ESP_ERR_INVALID_VERSION);
    assert(config_recover() == ESP_ERR_INVALID_STATE && writes == before && !strcmp(profile, text));
    free(text);
    cJSON_Delete(record);
    strcpy(profile, original);
}

// Written by 0.1.0-dev.50. Never regenerate it with newer code.
static const char schema_12[] =
    "{\"ssid\":\"Workshop\",\"open\":false,\"name\":\"Chicago\",\"latitude\":41.88,\"longitude\":-87.63,"
    "\"timezone\":\"America/Chicago\",\"fahrenheit\":true,\"clock12\":true,\"dateStyle\":2,\"dark\":true,"
    "\"rotate180\":true,\"interval\":60,\"screenInterval\":120,\"lanSetup\":true,"
    "\"deviceName\":\"living-room\",\"schedule\":{\"mode\":\"schedule\",\"zone\":\"America/Denver\","
    "\"interval\":15,\"quietStart\":\"22:30\",\"quietEnd\":\"06:00\",\"entries\":[{\"at\":\"06:30\","
    "\"target\":\"weather\"},{\"at\":\"19:00\",\"target\":\"image3\"}],\"rotation\":[\"builtin\","
    "\"calendar\"]},\"calendarZone\":\"Asia/Tokyo\",\"mondayStart\":true,"
    "\"calendarEvents\":[{\"title\":\"Leap day\",\"date\":\"2028-02-29\",\"yearly\":true}],\"imageSlot\":3,"
    "\"imageSource\":\"custom\",\"schema\":12,\"panel\":\"calendar\",\"password\":\"sample-pass\","
    "\"apPassword\":\"Test00000000\",\"clearPending\":2,\"imageIds\":[0,0,7,0]}";

static void check_upgrade(void)
{
    char original[sizeof(profile)];
    strcpy(original, profile);
    strcpy(profile, schema_12);
    const int before = writes;
    panel_config_t cfg, saved;
    assert(config_load(&cfg) == ESP_OK && writes == before && !strcmp(profile, schema_12));
    assert(config_save(&cfg) == ESP_OK && strstr(profile, "\"schema\":13"));
    assert(config_load(&saved) == ESP_OK && saved.image_ids[2] == 7 && saved.clear_pending == 2);
    cJSON *old = cJSON_Parse(schema_12), *next = cJSON_Parse(profile);
    cJSON_DeleteItemFromObjectCaseSensitive(old, "schema");
    cJSON_DeleteItemFromObjectCaseSensitive(next, "schema");
    assert(cJSON_Compare(old, next, true));

    // A field introduced after the record was saved starts at its default.
    cJSON_DeleteItemFromObjectCaseSensitive(old, "screenInterval");
    assert(cJSON_AddNumberToObject(old, "schema", 12));
    char *text = cJSON_PrintUnformatted(old);
    strcpy(profile, text);
    assert(config_load(&saved) == ESP_OK && !saved.screen_interval && !strcmp(saved.ssid, "Workshop"));
    free(text);
    assert(cJSON_AddBoolToObject(old, "unknown", true));
    text = cJSON_PrintUnformatted(old);
    expect_load_failure(text, ESP_ERR_INVALID_RESPONSE);
    free(text);
    cJSON_Delete(old);
    cJSON_Delete(next);
    strcpy(profile, original);
}

static void check_image(void)
{
    panel_config_t cfg, saved;
    assert(config_load(&cfg) == ESP_OK && !cfg.ssid[0]);
    // The built-in image needs neither a network nor a saved photo.
    assert(patch_settings(&cfg, "{\"panel\":\"image\",\"imageSource\":\"builtin\"}"));
    assert(config_save(&cfg) == ESP_OK);
    assert(config_load(&saved) == ESP_OK && saved.panel == PANEL_IMAGE && !saved.ssid[0]);
    assert(saved.image_source == IMAGE_BUILTIN && !saved.image_ids[0]);
    char *public = config_json(&saved);
    assert(public && strstr(public, "\"imageSource\":\"builtin\"") && !strstr(public, "imageId"));
    free(public);
    assert(patch_settings(&cfg, "{\"panel\":\"weather\"}"));
    assert(config_save(&cfg) == ESP_OK && config_load(&saved) == ESP_OK);
    assert(saved.panel == PANEL_WEATHER && saved.image_source == IMAGE_BUILTIN);
    assert(patch_settings(&cfg, "{\"imageSource\":\"custom\"}"));
    assert(config_save(&cfg) == ESP_OK);
    assert(patch_settings(&cfg, "{\"panel\":\"image\",\"dark\":true}"));
    assert(!cfg.image_ids[0] && config_save(&cfg) == ESP_ERR_INVALID_ARG);
    assert(config_load(&saved) == ESP_OK && saved.panel == PANEL_WEATHER);

    // Uploading to another slot must leave the selection intact unless explicitly changed.
    assert(config_apply(&cfg, "{}", 4) == ESP_OK && cfg.image_slot == 1);
    const char *select_last = "{\"panel\":\"image\",\"imageSource\":\"custom\",\"imageSlot\":4}";
    assert(config_apply(&cfg, select_last, 5) == ESP_ERR_INVALID_ARG);
    assert(config_apply(&cfg, select_last, 2) == ESP_ERR_INVALID_ARG);
    assert(config_apply(&cfg, "{\"panel\":\"image\",\"imageSource\":\"custom\"}", 1) == ESP_ERR_INVALID_ARG);
    assert(config_apply(&cfg, "{\"panel\":\"image\",\"imageSlot\":1}", 1) == ESP_ERR_INVALID_ARG);
    assert(config_apply(&cfg, "{\"imageSource\":\"custom\",\"imageSlot\":1}", 1) == ESP_ERR_INVALID_ARG);
    assert(cfg.image_slot == 1);
    assert(config_apply(&cfg, select_last, 4) == ESP_OK && cfg.image_slot == 4);
    cfg.image_ids[0] = 2;
    assert(config_save(&cfg) == ESP_ERR_INVALID_ARG);
    cfg.image_ids[3] = 42;
    assert(config_save(&cfg) == ESP_OK && config_load(&saved) == ESP_OK);
    assert(saved.image_slot == 4 && saved.image_ids[3] == 42 && saved.image_ids[0] == 2);
    cfg.clear_pending = 8;
    assert(config_save(&cfg) == ESP_ERR_INVALID_ARG);
    cfg.clear_pending = 2;
    assert(config_save(&cfg) == ESP_OK && config_load(&saved) == ESP_OK && saved.clear_pending == 2);
    cfg.clear_pending = 0;
    cfg.image_ids[3] = 0;
    assert(patch_settings(&cfg, "{\"imageSlot\":1}"));

    // Only the settings service can supply or clear the image references.
    assert(!patch_settings(&cfg, "{\"imageIds\":[0,0,0,0]}"));
    assert(!patch_settings(&cfg, "{\"imageId\":1}"));
    assert(!patch_settings(&cfg, "{\"clearPending\":true}"));
    assert(!patch_settings(&cfg, "{\"image\":\"ready\"}"));
    cfg.image_ids[0] = UINT32_MAX;
    assert(config_save(&cfg) == ESP_ERR_INVALID_ARG);
    cfg.image_ids[0] = INT32_MAX;
    assert(config_save(&cfg) == ESP_OK);
    int before_load = writes;
    assert(strstr(profile, "imageSource") && config_load(&saved) == ESP_OK);
    assert(writes == before_load && saved.image_source == IMAGE_CUSTOM && !saved.ssid[0] && saved.dark);
    assert(saved.panel == PANEL_IMAGE && saved.image_ids[0] == INT32_MAX && !saved.clear_pending);
    public = config_json(&saved);
    assert(public && !strstr(public, "imageId") && !strstr(public, "clearPending") && !strstr(public, "2147483647"));
    assert(strstr(public, "\"imageSource\":\"custom\""));
    free(public);

    assert(patch_settings(&saved, "{\"imageSource\":\"builtin\"}"));
    assert(config_save(&saved) == ESP_OK && config_load(&cfg) == ESP_OK);
    assert(cfg.image_source == IMAGE_BUILTIN && cfg.image_ids[0] == INT32_MAX && cfg.dark);
    assert(patch_settings(&cfg, "{\"imageSource\":\"custom\"}"));
    assert(config_save(&cfg) == ESP_OK);
    assert(config_load(&saved) == ESP_OK && saved.image_source == IMAGE_CUSTOM && saved.image_ids[0] == INT32_MAX);

    assert(patch_settings(&saved,
                          "{\"ssid\":\"Workshop\",\"password\":\"sample-pass\",\"panel\":\"calendar\","
                          "\"calendarEvents\":[{\"date\":\"2028-02-29\",\"title\":\"Leap day\",\"yearly\":true}]}"));
    assert(config_save(&saved) == ESP_OK && config_load(&cfg) == ESP_OK);
    assert(cfg.panel == PANEL_CALENDAR && cfg.image_ids[0] == INT32_MAX);
    check_unsupported_profile();
    assert(patch_settings(&cfg, "{\"panel\":\"image\"}"));
    assert(!strcmp(cfg.password, "sample-pass") && cfg.calendar.count == 1 &&
           !strcmp(cfg.calendar.events[0].title, "Leap day"));
    assert(patch_settings(&cfg, "{\"panel\":\"weather\"}"));
    cfg.clear_pending = 1;
    assert(config_save(&cfg) == ESP_ERR_INVALID_ARG);
    cfg.image_ids[0] = 0;
    assert(config_save(&cfg) == ESP_OK && config_load(&saved) == ESP_OK);
    assert(saved.clear_pending && !saved.image_ids[0] && !strcmp(saved.ssid, "Workshop"));
    saved.clear_pending = 0;
    assert(config_save(&saved) == ESP_OK);

    // Reset replaces the old profile and records that image erasure must resume after a reboot.
    assert(reset_profile(&saved, true) == ESP_OK && config_load(&cfg) == ESP_OK);
    assert(cfg.clear_pending == IMAGE_SLOT_MASK && !cfg.ssid[0] && !cfg.image_ids[0] && cfg.panel == PANEL_IMAGE &&
           cfg.image_source == IMAGE_BUILTIN);
    assert(!strcmp(cfg.ap_password, saved.ap_password));
    cfg.clear_pending = 0;
    assert(config_save(&cfg) == ESP_OK && strstr(profile, "clearPending"));
}

static void check_schedule(void)
{
    panel_config_t initial, saved;
    assert(config_load(&initial) == ESP_OK && initial.schedule.mode == SCHEDULE_MANUAL);
    assert(!initial.schedule.count && !initial.schedule.rotation_count && initial.schedule.interval == 30 &&
           !strcmp(initial.schedule.zone, "America/New_York") && initial.schedule.quiet_start == -1 &&
           initial.schedule.quiet_end == -1);
    panel_config_t cfg = initial;
    const char *daily = "{\"schedule\":{\"mode\":\"schedule\",\"zone\":\"UTC\",\"interval\":15,"
                        "\"quietStart\":\"22:30\",\"quietEnd\":\"06:00\","
                        "\"entries\":[{\"at\":\"00:00\",\"target\":\"weather\"},{\"at\":\"06:30\","
                        "\"target\":\"image4\"},{\"at\":\"23:59\",\"target\":\"weather\"}],"
                        "\"rotation\":[\"builtin\",\"calendar\",\"image1\"]}}";
    assert(patch_settings(&cfg, daily));
    const schedule_config_t *s = &cfg.schedule;
    assert(s->mode == SCHEDULE_DAILY && !strcmp(s->zone, "UTC") && s->interval == 15);
    assert(s->quiet_start == 1350 && s->quiet_end == 360 && s->count == 3 && s->rotation_count == 3);
    assert(s->entries[0].minute == 0 && s->entries[1].minute == 390 && s->entries[2].minute == 1439);
    assert(schedule_includes(s, TARGET_IMAGE4) && !schedule_includes(s, TARGET_CALENDAR));
    assert(!strcmp(schedule_target_name(s->entries[2].target), "weather") && !schedule_target_name(TARGET_COUNT));
    assert(config_network_draft(&cfg, daily) == ESP_ERR_INVALID_ARG);
    assert(patch_settings(&cfg, "{\"imageSource\":\"custom\",\"imageSlot\":2}"));
    assert(!cfg.image_ids[1] && config_save(&cfg) == ESP_OK && config_load(&saved) == ESP_OK);
    assert(!memcmp(&saved.schedule, s, sizeof(*s)));
    saved.schedule.mode = SCHEDULE_MANUAL;
    assert(!schedule_includes(&saved.schedule, TARGET_WEATHER) && config_save(&saved) == ESP_ERR_INVALID_ARG);

    // Replace one field of a complete, otherwise valid schedule. No failure may alter the draft.
    const char *bad[] = {
        "\"mode\":\"daily\"",
        "\"mode\":1",
        "\"zone\":\"Unknown\"",
        "\"interval\":0",
        "\"interval\":20",
        "\"interval\":30.5",
        "\"quietStart\":\"\"",
        "\"quietEnd\":\"22:30\"",
        "\"quietStart\":\"04:60\"",
        "\"quietEnd\":\"6:00\"",
        "\"rotation\":[\"image1\",\"image1\"]",
        "\"rotation\":[\"image5\"]",
        "\"rotation\":[true]",
        "\"entries\":[]",
        "\"entries\":[{\"at\":\"24:00\",\"target\":\"weather\"}]",
        "\"entries\":[{\"at\":\"\",\"target\":\"weather\"}]",
        "\"entries\":[{\"at\":\"00:00\",\"extra\":true}]",
        "\"entries\":[{\"at\":\"00:00\",\"target\":\"weather\",\"extra\":0}]",
        "\"entries\":[{\"at\":\"00:00\",\"target\":\"image0\"}]",
        "\"entries\":[{\"at\":\"12:00\",\"target\":\"calendar\"},{\"at\":\"12:00\",\"target\":\"builtin\"}]",
        "\"entries\":[{\"at\":\"18:00\",\"target\":\"weather\"},{\"at\":\"06:30\",\"target\":\"weather\"}]",
    };
    memcpy(&saved, &cfg, sizeof(cfg));
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); ++i) {
        char field[160];
        snprintf(field, sizeof(field), "{%s}", bad[i]);
        cJSON *patch = cJSON_Parse(daily);
        cJSON *change = cJSON_Parse(field);
        assert(change && cJSON_ReplaceItemInObjectCaseSensitive(patch->child, change->child->string,
                                                                cJSON_Duplicate(change->child, true)));
        char *json = cJSON_PrintUnformatted(patch);
        assert(json && !patch_settings(&cfg, json) && !memcmp(&cfg, &saved, sizeof(cfg)));
        free(json);
        cJSON_Delete(change);
        cJSON_Delete(patch);
    }
    assert(!patch_settings(&cfg, "{\"schedule\":{\"mode\":\"manual\"}}"));
    assert(patch_settings(&cfg, "{\"calendarZone\":\"Asia/Tokyo\",\"mondayStart\":true}"));
    const char *rotation =
        "{\"schedule\":{\"mode\":\"rotation\",\"zone\":\"Asia/Shanghai\",\"interval\":120,"
        "\"quietStart\":\"\",\"quietEnd\":\"\",\"entries\":[],\"rotation\":[\"calendar\",\"builtin\"]}}";
    assert(patch_settings(&cfg, rotation));
    assert(!s->count && s->interval == 120 && s->quiet_start == -1 && s->quiet_end == -1);
    assert(schedule_includes(s, TARGET_CALENDAR) && !schedule_includes(s, TARGET_IMAGE4));
    assert(config_save(&cfg) == ESP_OK && config_load(&saved) == ESP_OK);
    assert(!memcmp(&saved.schedule, s, sizeof(*s)));
    // Local setup can stop a plan or move it to another zone, and nothing else.
    schedule_config_t local = *s;
    memset(local.zone, 0, sizeof(local.zone));
    strcpy(local.zone, "UTC");
    assert(schedule_local_edit(s, s) && schedule_local_edit(s, &local));
    local.mode = SCHEDULE_MANUAL;
    assert(schedule_local_edit(s, &local) && !schedule_local_edit(&local, s));
    local.interval = 60;
    assert(!schedule_local_edit(s, &local));
    local = *s;
    local.mode = SCHEDULE_DAILY;
    assert(!schedule_local_edit(s, &local));
    local = *s;
    local.quiet_start = 60;
    assert(!schedule_local_edit(s, &local));
    saved.schedule.rotation_count = 0;
    assert(config_save(&saved) == ESP_ERR_INVALID_ARG);
    assert(config_save(&initial) == ESP_OK);
}

// Compare fields individually because the compiler can insert padding before count.
static void check_calendar_round_trip(const calendar_options_t *expected, const calendar_options_t *actual)
{
    assert(!strcmp(actual->timezone, expected->timezone));
    assert(actual->monday_start == expected->monday_start);
    assert(actual->count == expected->count);
    for (int i = 0; i < expected->count; ++i) {
        assert(!strcmp(actual->events[i].title, expected->events[i].title));
        assert(!strcmp(actual->events[i].date, expected->events[i].date));
        assert(actual->events[i].yearly == expected->events[i].yearly);
    }
}

static void check_calendar(void)
{
    panel_config_t cfg, saved;
    assert(config_load(&cfg) == ESP_OK);
    check_calendar_defaults(&cfg);
    assert(strstr(profile, "\"panel\"") && strstr(profile, "\"calendarZone\""));

    assert(patch_settings(&cfg, "{\"panel\":\"calendar\",\"calendarEvents\":[{\"date\":\"2028-02-29\","
                                "\"title\":\"\",\"yearly\":false}]}"));
    assert(cfg.panel == PANEL_CALENDAR && cfg.calendar.count == 1 && !cfg.calendar.events[0].title[0]);
    const char *bad[] = {
        "{\"panel\":\"Calendar\"}",
        "{\"panel\":0}",
        "{\"panel\":\"weather\",\"panel\":\"calendar\"}",
        "{\"calendarZone\":\"America/Unknown\"}",
        "{\"calendarZone\":null}",
        "{\"unknownSetting\":true}",
        "{\"mondayStart\":\"true\"}",
        "{\"mondayStart\":1}",
        "{\"calendarEvents\":0}",
        "{\"calendarEvents\":[{}]}",
        "{\"calendarEvents\":[{\"date\":\"2028-02-29\",\"title\":\"Exam\"}]}",
        "{\"calendarEvents\":[{\"date\":\"2028-02-29\",\"yearly\":true}]}",
        "{\"calendarEvents\":[{\"date\":\"\",\"title\":\"Exam\",\"yearly\":false}]}",
        "{\"calendarEvents\":[{\"date\":\"2027-02-29\",\"title\":\"Exam\",\"yearly\":true}]}",
        "{\"calendarEvents\":[{\"date\":\"2028-02-29\",\"title\":\"Exam\",\"yearly\":1}]}",
        "{\"calendarEvents\":[{\"date\":\"2028-02-29\",\"title\":\"Exam\",\"yearly\":false,\"id\":1}]}",
        "{\"calendarEvents\":[{\"date\":\"2028-02-29\",\"title\":\"Exam\",\"yearly\":true,\"yearly\":false}]}",
        "{\"calendarEvents\":[{\"date\":\"2028-02-29\",\"title\":\"1234567890123456789012345\",\"yearly\":false}]}",
        "{\"calendarEvents\":[{\"date\":\"2028-02-29\",\"title\":\"bad\\nline\",\"yearly\":false}]}",
        "{\"calendarEvents\":[{\"date\":\"2028-02-29\",\"title\":\"caf\\u00e9\",\"yearly\":false}]}",
        "{\"calendarEvents\":[{\"date\":\"2028-02-29\",\"title\":\"bad\\u0000end\",\"yearly\":false}]}",
        "{\"mondayStart\":true,\"calendarEvents\":[{\"date\":\"2028-02-29\",\"title\":\"Exam\",\"yearly\":true},{}]}",
    };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); ++i) {
        memcpy(&saved, &cfg, sizeof(cfg));
        assert(!patch_settings(&cfg, bad[i]) && !memcmp(&saved, &cfg, sizeof(cfg)));
    }
    assert(patch_settings(&cfg, "{\"mondayStart\":true,\"calendarEvents\":["
                                "{\"title\":\"123456789012345678901234\",\"yearly\":true,\"date\":\"2028-02-29\"},"
                                "{\"title\":\"Exam\",\"date\":\"2028-02-29\",\"yearly\":false}]}"));
    assert(config_save(&cfg) == ESP_OK);
    assert(config_load(&saved) == ESP_OK && saved.panel == PANEL_CALENDAR);
    check_calendar_round_trip(&cfg.calendar, &saved.calendar);
    assert(saved.calendar.monday_start && saved.calendar.count == 2);
    assert(saved.calendar.events[0].yearly && !strcmp(saved.calendar.events[1].title, "Exam"));
    assert(!strcmp(saved.calendar.timezone, "America/New_York") && !strcmp(saved.ap_password, cfg.ap_password));
    char *public = config_json(&saved);
    assert(public && !strstr(public, "\"panel\"") && !strstr(public, "\"schema\""));
    assert(!strstr(public, cfg.ap_password));
    assert(strstr(public, "\"mondayStart\":true") && strstr(public, "\"calendarEvents\":["));
    assert(strstr(public, "\"calendarZone\":\"America/New_York\"") && strstr(public, saved.calendar.events[0].title) &&
           strstr(public, saved.calendar.events[0].date));
    free(public);

    // Switching panels preserves independent time zones and preferences.
    assert(patch_settings(&cfg,
                          "{\"timezone\":\"Asia/Tokyo\",\"panel\":\"weather\",\"dateStyle\":1,\"fahrenheit\":true}"));
    assert(config_save(&cfg) == ESP_OK && config_load(&saved) == ESP_OK);
    assert(saved.panel == PANEL_WEATHER && saved.calendar.monday_start &&
           !strcmp(saved.calendar.events[0].date, "2028-02-29"));
    assert(saved.calendar.events[0].yearly);
    assert(patch_settings(&saved, "{\"panel\":\"calendar\"}"));
    assert(!strcmp(saved.calendar.timezone, "America/New_York") && !strcmp(saved.location.timezone, "Asia/Tokyo"));
    assert(patch_settings(&saved, "{\"calendarZone\":\"Asia/Tokyo\"}"));
    assert(patch_settings(&saved, "{\"panel\":\"weather\"}"));
    assert(saved.prefs.date_style == DATE_MONTH_DAY && saved.prefs.fahrenheit);
    assert(!strcmp(saved.calendar.timezone, "Asia/Tokyo") &&
           !strcmp(saved.calendar.events[0].title, cfg.calendar.events[0].title));
    assert(patch_settings(&saved, "{\"calendarEvents\":[]}"));
    assert(config_save(&saved) == ESP_OK && config_load(&cfg) == ESP_OK && cfg.panel == PANEL_WEATHER);
    assert(!strcmp(cfg.calendar.timezone, "Asia/Tokyo") && cfg.calendar.monday_start && !cfg.calendar.count);
    assert(!saved.calendar.events[0].title[0] && !saved.calendar.events[0].date[0]);

    // Worst-case quoting expands both the event list and network strings on disk.
    saved.calendar.count = CALENDAR_MAX_EVENTS;
    for (int i = 0; i < saved.calendar.count; ++i) {
        strcpy(saved.calendar.events[i].date, "2099-12-31");
        memset(saved.calendar.events[i].title, '"', 24);
    }
    memset(saved.ssid, '"', 32);
    memset(saved.password, '\\', 63);
    memset(saved.location.name, '"', 63);
    memset(saved.location.timezone, 'A', sizeof(saved.location.timezone) - 1);
    saved.location.latitude = saved.location.longitude = -1.2345678901234567e-100;
    strcpy(saved.calendar.timezone, "America/Los_Angeles");
    saved.interval = saved.screen_interval = 180;
    memset(saved.device_name, 'a', 24);
    for (int i = 0; i < IMAGE_SLOT_COUNT; ++i) {
        saved.image_ids[i] = INT32_MAX;
    }
    saved.image_slot = IMAGE_SLOT_COUNT;
    saved.schedule.count = SCHEDULE_MAX_ENTRIES;
    for (int i = 0; i < saved.schedule.count; ++i) {
        saved.schedule.entries[i] = (schedule_entry_t){.minute = i * 60, .target = TARGET_CALENDAR};
    }
    saved.schedule.rotation_count = TARGET_COUNT;
    for (int i = 0; i < TARGET_COUNT; ++i) {
        saved.schedule.rotation[i] = (schedule_target_t)i;
    }
    saved.schedule.quiet_start = 0;
    saved.schedule.quiet_end = 420;
    assert(config_save(&saved) == ESP_OK && config_load(&cfg) == ESP_OK);
    assert(!memcmp(&cfg.schedule, &saved.schedule, sizeof(saved.schedule)));
    assert(cfg.calendar.count == 8);
    check_calendar_round_trip(&saved.calendar, &cfg.calendar);
    assert(!memcmp(saved.image_ids, cfg.image_ids, sizeof(cfg.image_ids)) && cfg.image_slot == IMAGE_SLOT_COUNT);
    assert(strlen(profile) <= JSON_FIELDS_MAX);
    cJSON *data = cJSON_Parse(profile);
    cJSON *events = cJSON_DetachItemFromObjectCaseSensitive(data, "calendarEvents");
    assert(events && cJSON_AddItemToArray(events, cJSON_Duplicate(events->child, true)));
    cJSON_Delete(data);
    cJSON *patch = cJSON_CreateObject();
    assert(cJSON_AddItemToObject(patch, "calendarEvents", events));
    char *too_many = cJSON_PrintUnformatted(patch);
    assert(!patch_settings(&saved, too_many));
    free(too_many);
    cJSON_Delete(patch);
    assert(patch_settings(&cfg, "{\"calendarEvents\":[]}"));
    assert(patch_settings(&cfg, "{\"calendarZone\":\"America/New_York\"}"));
    assert(config_save(&cfg) == ESP_OK && strstr(profile, "\"panel\""));
}

static void print_defaults(const panel_config_t *cfg)
{
    char *settings = config_json(cfg);
    assert(settings && !cfg->image_ids[0] && !strstr(settings, "apPassword"));
    printf("{\"panel\":\"%s\",\"images\":[\"empty\",\"empty\",\"empty\",\"empty\"],\"settings\":%s}\n",
           config_panel_name(cfg->panel), settings);
    free(settings);
}

int main(void)
{
    panel_config_t cfg, saved;
    fault = OPEN;
    assert(config_load(&cfg) == ESP_FAIL);
    fault = NONE;
    assert(config_load(&cfg) == ESP_ERR_NOT_FOUND && !has_namespace);
    has_namespace = true;
    fault = COUNT;
    assert(config_load(&cfg) == ESP_FAIL);
    fault = NONE;
    foreign_keys = true;
    assert(config_load(&cfg) == ESP_ERR_INVALID_VERSION);
    foreign_keys = false;
    assert(config_load(&cfg) == ESP_ERR_NOT_FOUND && !writes);
    fault = COMMIT;
    assert(config_provision(&cfg) == ESP_FAIL && !entropy && !writes);
    fault = NONE;
    assert(config_provision(&cfg) == ESP_OK && !entropy && writes == 1);
    print_defaults(&cfg);
    assert(strstr(profile, "\"schema\":13") && strstr(profile, "\"dateStyle\":0"));
    check_fields();
    check_bad_records();
    assert(!cfg.ssid[0] && strlen(cfg.ap_password) == 12 && !strcmp(cfg.location.name, "New York"));
    assert(!cfg.prefs.fahrenheit && !cfg.rotate_180 && cfg.prefs.date_style == DATE_DAY_MONTH && cfg.interval == 30 &&
           cfg.screen_interval == 0);
    assert(!cfg.lan_setup);
    check_calendar_defaults(&cfg);
    assert(!cfg.dark && !cfg.rotate_180);
    assert(config_network_draft(&cfg, "{}") == ESP_ERR_INVALID_ARG);
    assert(config_network_draft(&cfg, "{\"ssid\":\"New\"}") == ESP_ERR_INVALID_ARG);
    assert(config_network_draft(&cfg, "{\"ssid\":\"New\",\"open\":true,\"panel\":\"image\"}") == ESP_ERR_INVALID_ARG);
    assert(config_network_draft(&cfg, "{\"ssid\":\"New\",\"open\":true,\"apPassword\":\"Secret12345\"}") ==
           ESP_ERR_INVALID_ARG);
    assert(!cfg.ssid[0] && cfg.panel == PANEL_IMAGE && writes == 1);
    saved = cfg;
    assert(config_network_draft(&saved, "{\"ssid\":\"New\",\"password\":\"Secret123\",\"latitude\":41}") ==
           ESP_ERR_INVALID_ARG);
    assert(config_network_draft(&saved, "{\"ssid\":\"New\",\"open\":true,\"timezone\":\"UTC\"}") ==
           ESP_ERR_INVALID_ARG);
    assert(!saved.ssid[0] && !saved.password[0]);
    // A network check has no dependency on a weather or calendar draft.
    saved.location.name[0] = 0;
    assert(config_network_draft(&saved, "{\"ssid\":\"New\",\"password\":\"Secret123\"}") == ESP_OK);
    assert(config_network_draft(&saved, "{\"ssid\":\"New\",\"open\":false}") == ESP_OK);
    assert(!strcmp(saved.password, "Secret123") && !saved.location.name[0] && saved.panel == PANEL_IMAGE &&
           writes == 1);
    assert(config_network_draft(&saved, "{\"ssid\":\"Other\",\"open\":true}") == ESP_OK && !saved.password[0]);
    assert(!patch_settings(&cfg, "{\"lanSetup\":true}"));
    assert(config_load(&saved) == ESP_OK && !strcmp(cfg.ap_password, saved.ap_password) && writes == 1);
    radio = true;
    assert(reset_profile(&saved, false) == ESP_OK && strcmp(saved.ap_password, cfg.ap_password));
    print_defaults(&saved);
    radio = false;

    assert(patch_settings(&cfg, "{\"ssid\":\"Workshop\",\"password\":\"sample-pass\",\"apPassword\":\"Test00000000\","
                                "\"lanSetup\":true}"));
    assert(patch_settings(&cfg, "{\"deviceName\":\"living-room\"}"));
    assert(patch_settings(
        &cfg, "{\"dateStyle\":2,\"clock12\":true,\"fahrenheit\":true,\"interval\":15,\"screenInterval\":60}"));
    assert(patch_settings(&cfg, "{\"rotate180\":true}"));
    // A location import sets only the four existing fields, with no device-side rounding.
    assert(patch_settings(&cfg, "{\"latitude\":43.212345,\"longitude\":-86.543219,"
                                "\"timezone\":\"America/Chicago\",\"name\":\"Inkport NW\"}"));
    assert(patch_settings(&cfg, "{\"password\":\"\",\"apPassword\":\"\"}"));
    assert(config_save(&cfg) == ESP_OK && config_load(&saved) == ESP_OK);
    assert(!strcmp(saved.device_name, "living-room"));
    assert(saved.lan_setup);
    assert(saved.location.latitude == 43.212345 && saved.location.longitude == -86.543219);
    assert(!strcmp(saved.location.name, "Inkport NW") && !strcmp(saved.location.timezone, "America/Chicago"));
    assert(!strcmp(saved.password, "sample-pass") && !strcmp(saved.ap_password, "Test00000000"));
    assert(saved.prefs.date_style == DATE_ISO && saved.prefs.clock_12h && saved.prefs.fahrenheit &&
           saved.interval == 15 && saved.screen_interval == 60);
    assert(saved.rotate_180);
    assert(patch_settings(&cfg, "{\"rotate180\":false}") && !cfg.rotate_180);
    char *public = config_json(&saved);
    assert(public && strstr(public, "Workshop") && !strstr(public, "password") && !strstr(public, "apPassword"));
    assert(!strstr(public, cfg.password) && !strstr(public, cfg.ap_password));
    assert(strstr(public, "\"lanSetup\":true") && strstr(public, "\"deviceName\":\"living-room\""));
    free(public);

    const char *bad[] = {
        "{\"ssid\":\"Other\"}",
        "{\"ssid\":\"Other\",\"open\":false}",
        "{\"password\":\"short\"}",
        "{\"apPassword\":\"123456789!\"}",
        "{\"mode\":0}",
        "{\"dark\":1}",
        "{\"schema\":2}",
        "{\"imageSource\":\"Builtin\"}",
        "{\"imageSource\":1}",
        "{\"imageSlot\":0}",
        "{\"imageSlot\":5}",
        "{\"imageSlot\":1.5}",
        "{\"imageSlot\":true}",
        "{\"imageSlot\":\"2\"}",
        "{\"imageSlot\":257}",
        "{\"imageSource\":null}",
        "{\"imageSource\":\"custom\",\"imageSource\":\"builtin\"}",
        "{\"name\":\"  \"}",
        "{\"latitude\":95}",
        "{\"longitude\":-180.000001}",
        "{\"timezone\":\"UTC&extra\"}",
        "{\"interval\":10}",
        "{\"interval\":20.1}",
        "{\"screenInterval\":20}",
        "{\"screenInterval\":true}",
        "{\"screenInterval\":-1}",
        "{\"deviceName\":\"-bad\"}",
        "{\"deviceName\":\"bad.\"}",
        "{\"deviceName\":\"UPPER\"}",
        "{\"lanSetup\":1}",
        "{\"name\":\"City\\u0000name\"}",
        "{\"dateStyle\":3}",
        "{\"dateStyle\":4}",
        "{\"dateStyle\":-1}",
        "{\"dateStyle\":5}",
        "{\"dateStyle\":257}",
        "{\"dateStyle\":1.5}",
        "{\"dateStyle\":\"1\"}",
        "{\"dateStyle\":0,\"dateStyle\":1}",
        "{\"dark\":true}junk",
    };
    for (size_t i = 0; i < sizeof(bad) / sizeof(bad[0]); ++i) {
        memcpy(&saved, &cfg, sizeof(cfg));
        assert(!patch_settings(&cfg, bad[i]) && !memcmp(&saved, &cfg, sizeof(cfg)));
    }
    assert(patch_settings(&cfg, "{\"ssid\":\"Workshop\"}"));
    assert(cfg.lan_setup);
    panel_config_t updated = cfg;
    assert(patch_settings(&updated, "{\"password\":\"another-password\"}"));
    assert(!updated.lan_setup);
    assert(patch_settings(&cfg, "{\"ssid\":\"Other\",\"open\":true,\"lanSetup\":true}") && !cfg.password[0]);
    assert(!cfg.lan_setup);
    assert(!patch_settings(&cfg, "{\"lanSetup\":true}") && !cfg.lan_setup);
    assert(!patch_settings(&cfg, "{\"lanSetup\":true,\"open\":true,\"ssid\":\"Another\"}") && !cfg.lan_setup);
    assert(config_save(&cfg) == ESP_OK && config_load(&saved) == ESP_OK && !saved.password[0]);
    assert(!saved.rotate_180);
    assert(!saved.lan_setup);

    int before = writes;
    cfg.prefs.date_style = (date_style_t)3;
    assert(config_save(&cfg) == ESP_ERR_INVALID_ARG && writes == before);
    assert(config_load(&cfg) == ESP_OK);
    radio = true;
    for (fault = WRITE; fault <= COMMIT; ++fault) {
        assert(reset_profile(&saved, false) == ESP_FAIL && writes == before);
        assert(!strcmp(saved.ap_password, cfg.ap_password) && !strcmp(saved.ssid, cfg.ssid));
        assert(config_load(&saved) == ESP_OK && !strcmp(saved.ap_password, cfg.ap_password));
    }
    fault = NONE;
    assert(reset_profile(&saved, false) == ESP_OK && !saved.ssid[0] && !saved.password[0]);
    assert(!saved.rotate_180);
    assert(!saved.lan_setup);
    assert(strcmp(saved.ap_password, cfg.ap_password));
    assert(config_load(&cfg) == ESP_OK && !cfg.ssid[0] && !strcmp(cfg.ap_password, saved.ap_password));

    check_upgrade();
    check_image();
    check_schedule();
    check_calendar();

    // Reinstalling while preserving NVS encounters the same damage on every boot.
    radio = false;
    before = writes;
    assert(config_recover() == ESP_ERR_INVALID_STATE);
    strcpy(profile, "{\"schema\":14}");
    assert(config_recover() == ESP_ERR_INVALID_STATE && writes == before);
    strcpy(profile, "{\"schema\":11}");
    assert(config_recover() == ESP_ERR_INVALID_STATE && writes == before);
    strcpy(profile, "broken");
    assert(config_load(&cfg) == ESP_ERR_INVALID_RESPONSE && writes == before);
    assert(config_load(&cfg) == ESP_ERR_INVALID_RESPONSE && writes == before);
    fault = READ;
    assert(config_recover() == ESP_ERR_INVALID_STATE && writes == before);
    fault = COMMIT;
    assert(config_recover() == ESP_FAIL && writes == before && !entropy);
    fault = PURGE;
    replaced = true;
    assert(config_recover() == ESP_FAIL && writes == before + 1 && replaced);
    fault = NONE;
    assert(config_purge() == ESP_OK && !replaced && writes == before + 1);
    strcpy(profile, "broken");
    before = writes;
    assert(config_recover() == ESP_OK && writes == before + 1 && !entropy && !replaced);
    assert(config_load(&cfg) == ESP_OK && !cfg.ssid[0] && !cfg.image_ids[0] && strlen(cfg.ap_password) == 12);
    assert(config_recover() == ESP_ERR_INVALID_STATE && writes == before + 1);
    return 0;
}
