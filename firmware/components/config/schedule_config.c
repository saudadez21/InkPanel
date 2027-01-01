#include "schedule_json.h"

#include <stdio.h>
#include <string.h>

#include "inkpanel/calendar.h"
#include "inkpanel/json_fields.h"

_Static_assert(JSON_ENTRIES_LIMIT == SCHEDULE_MAX_ENTRIES, "Mismatched schedule limits");
_Static_assert(JSON_ROTATION_LIMIT == TARGET_COUNT, "Mismatched rotation limits");

static const char *const modes[] = {"manual", "schedule", "rotation"};
static const char *const targets[] = {"weather", "calendar", "builtin", "image1", "image2", "image3", "image4"};

const char *schedule_target_name(schedule_target_t target)
{
    return (unsigned)target < TARGET_COUNT ? targets[target] : NULL;
}

bool schedule_includes(const schedule_config_t *cfg, schedule_target_t target)
{
    if (cfg->mode == SCHEDULE_DAILY) {
        for (int i = 0; i < cfg->count; ++i) {
            if (cfg->entries[i].target == target) {
                return true;
            }
        }
    } else if (cfg->mode == SCHEDULE_ROTATION) {
        for (int i = 0; i < cfg->rotation_count; ++i) {
            if (cfg->rotation[i] == target) {
                return true;
            }
        }
    }
    return false;
}

static bool valid_quiet(int start, int end)
{
    return (start == -1 && end == -1) || (start >= 0 && start < 1440 && end >= 0 && end < 1440 && start != end);
}

bool schedule_local_edit(const schedule_config_t *saved, const schedule_config_t *next)
{
    schedule_config_t allowed = *saved;
    memcpy(allowed.zone, next->zone, sizeof(allowed.zone));
    if (next->mode == SCHEDULE_MANUAL) {
        allowed.mode = SCHEDULE_MANUAL;
    }
    return !memcmp(&allowed, next, sizeof(allowed));
}

bool schedule_config_valid(const schedule_config_t *cfg)
{
    int min = cfg->interval;
    if ((unsigned)cfg->mode > SCHEDULE_ROTATION || !memchr(cfg->zone, 0, sizeof(cfg->zone)) ||
        !calendar_zone_valid(cfg->zone) || (min != 15 && min != 30 && min != 60 && min != 120 && min != 180) ||
        !valid_quiet(cfg->quiet_start, cfg->quiet_end) || cfg->count < 0 || cfg->count > SCHEDULE_MAX_ENTRIES ||
        cfg->rotation_count < 0 || cfg->rotation_count > TARGET_COUNT || (cfg->mode == SCHEDULE_DAILY && !cfg->count) ||
        (cfg->mode == SCHEDULE_ROTATION && !cfg->rotation_count)) {
        return false;
    }
    int previous = -1;
    for (int i = 0; i < cfg->count; ++i) {
        schedule_entry_t entry = cfg->entries[i];
        if ((unsigned)entry.target >= TARGET_COUNT || entry.minute <= previous || entry.minute >= 1440) {
            return false;
        }
        previous = entry.minute;
    }
    bool seen[TARGET_COUNT] = {false};
    for (int i = 0; i < cfg->rotation_count; ++i) {
        schedule_target_t target = cfg->rotation[i];
        if ((unsigned)target >= TARGET_COUNT || seen[target]) {
            return false;
        }
        seen[target] = true;
    }
    return true;
}

static int lookup(const cJSON *item, const char *const names[], int count)
{
    const char *name = cJSON_GetStringValue(item);
    for (int i = 0; name && i < count; ++i) {
        if (!strcmp(name, names[i])) {
            return i;
        }
    }
    return -1;
}

// Only quiet hours accept an empty time (-1). Malformed times return -2.
static int minute_of_day(const cJSON *item)
{
    const char *s = cJSON_GetStringValue(item);
    if (s && !*s) {
        return -1;
    }
    if (!s || strlen(s) != 5 || s[2] != ':' || strspn(s, "0123456789") != 2 || strspn(s + 3, "0123456789") != 2) {
        return -2;
    }
    int hour = (s[0] - '0') * 10 + (s[1] - '0');
    int minute = (s[3] - '0') * 10 + (s[4] - '0');
    return hour < 24 && minute < 60 ? hour * 60 + minute : -2;
}

bool schedule_read(schedule_config_t *cfg, const cJSON *obj)
{
    const char *zone = cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(obj, "zone"));
    const cJSON *interval = cJSON_GetObjectItemCaseSensitive(obj, "interval");
    const cJSON *entries = cJSON_GetObjectItemCaseSensitive(obj, "entries");
    const cJSON *rotation = cJSON_GetObjectItemCaseSensitive(obj, "rotation");
    if (!cJSON_IsObject(obj) || cJSON_GetArraySize(obj) != 7 || !zone || strlen(zone) >= sizeof(cfg->zone) ||
        !cJSON_IsNumber(interval) || interval->valueint != interval->valuedouble || !cJSON_IsArray(entries) ||
        cJSON_GetArraySize(entries) > SCHEDULE_MAX_ENTRIES || !cJSON_IsArray(rotation) ||
        cJSON_GetArraySize(rotation) > TARGET_COUNT) {
        return false;
    }
    *cfg = (schedule_config_t){
        .mode = (schedule_mode_t)lookup(cJSON_GetObjectItemCaseSensitive(obj, "mode"), modes, SCHEDULE_ROTATION + 1),
        .interval = interval->valueint,
        .quiet_start = minute_of_day(cJSON_GetObjectItemCaseSensitive(obj, "quietStart")),
        .quiet_end = minute_of_day(cJSON_GetObjectItemCaseSensitive(obj, "quietEnd")),
    };
    memcpy(cfg->zone, zone, strlen(zone));
    const cJSON *item;
    cJSON_ArrayForEach(item, entries)
    {
        if (!cJSON_IsObject(item) || cJSON_GetArraySize(item) != 2) {
            return false;
        }
        schedule_entry_t *entry = &cfg->entries[cfg->count++];
        entry->minute = minute_of_day(cJSON_GetObjectItemCaseSensitive(item, "at"));
        entry->target =
            (schedule_target_t)lookup(cJSON_GetObjectItemCaseSensitive(item, "target"), targets, TARGET_COUNT);
    }
    cJSON_ArrayForEach(item, rotation)
    {
        cfg->rotation[cfg->rotation_count++] = (schedule_target_t)lookup(item, targets, TARGET_COUNT);
    }
    return schedule_config_valid(cfg);
}

static bool add_time(cJSON *obj, const char *key, int minute)
{
    char text[6] = "";
    if (minute >= 0 && snprintf(text, sizeof(text), "%02d:%02d", minute / 60, minute % 60) != 5) {
        return false;
    }
    return cJSON_AddStringToObject(obj, key, text) != NULL;
}

bool schedule_add(cJSON *parent, const schedule_config_t *cfg)
{
    if (!schedule_config_valid(cfg)) {
        return false;
    }
    cJSON *obj = cJSON_AddObjectToObject(parent, "schedule");
    if (!obj || !cJSON_AddStringToObject(obj, "mode", modes[cfg->mode]) ||
        !cJSON_AddStringToObject(obj, "zone", cfg->zone) || !cJSON_AddNumberToObject(obj, "interval", cfg->interval) ||
        !add_time(obj, "quietStart", cfg->quiet_start) || !add_time(obj, "quietEnd", cfg->quiet_end)) {
        return false;
    }
    cJSON *entries = cJSON_AddArrayToObject(obj, "entries");
    cJSON *rotation = cJSON_AddArrayToObject(obj, "rotation");
    if (!entries || !rotation) {
        return false;
    }
    for (int i = 0; i < cfg->count; ++i) {
        schedule_entry_t entry = cfg->entries[i];
        cJSON *row = cJSON_CreateObject();
        if (!cJSON_AddItemToArray(entries, row)) {
            cJSON_Delete(row);
            return false;
        }
        if (!add_time(row, "at", entry.minute) || !cJSON_AddStringToObject(row, "target", targets[entry.target])) {
            return false;
        }
    }
    for (int i = 0; i < cfg->rotation_count; ++i) {
        cJSON *item = cJSON_CreateString(targets[cfg->rotation[i]]);
        if (!cJSON_AddItemToArray(rotation, item)) {
            cJSON_Delete(item);
            return false;
        }
    }
    return true;
}
