#pragma once

#include <stdbool.h>

#define SCHEDULE_MAX_ENTRIES 8

typedef enum { SCHEDULE_MANUAL, SCHEDULE_DAILY, SCHEDULE_ROTATION } schedule_mode_t;
typedef enum {
    TARGET_WEATHER,
    TARGET_CALENDAR,
    TARGET_BUILTIN,
    TARGET_IMAGE1,
    TARGET_IMAGE2,
    TARGET_IMAGE3,
    TARGET_IMAGE4,
    TARGET_COUNT
} schedule_target_t;

typedef struct {
    int minute; // Local minutes since midnight.
    schedule_target_t target;
} schedule_entry_t;

typedef struct {
    schedule_mode_t mode;
    char zone[48];
    schedule_entry_t entries[SCHEDULE_MAX_ENTRIES];
    int count;
    schedule_target_t rotation[TARGET_COUNT];
    int rotation_count;
    int interval;               // Minutes per rotation target.
    int quiet_start, quiet_end; // Both -1 when disabled.
} schedule_config_t;

const char *schedule_target_name(schedule_target_t target);
struct cJSON;
bool schedule_read(schedule_config_t *cfg, const struct cJSON *obj);
// Manual mode has no scheduled targets.
bool schedule_includes(const schedule_config_t *cfg, schedule_target_t target);
// Local setup can stop automatic switching and move the plan to another time zone.
// Editing the plan itself stays on USB.
bool schedule_local_edit(const schedule_config_t *saved, const schedule_config_t *next);
