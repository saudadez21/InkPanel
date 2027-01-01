#pragma once

#include "inkpanel/config.h"

typedef struct {
    schedule_target_t target;    // TARGET_COUNT while waiting for usable content.
    schedule_target_t requested; // Current daily entry, even when unavailable.
    bool quiet;
    int64_t checked_ms;
    int64_t elapsed_ms;
} scheduler_t;

bool scheduler_needs_clock(const schedule_config_t *plan);
bool scheduler_needs_wifi(const panel_config_t *cfg);
schedule_target_t scheduler_manual_target(const panel_config_t *cfg);

static inline bool scheduler_image(schedule_target_t target)
{
    return target >= TARGET_BUILTIN && target < TARGET_COUNT;
}

// UTC is zero until time sync. Rotation uses only monotonic elapsed time.
void scheduler_step(scheduler_t *state, const panel_config_t *cfg, int64_t now_ms, int64_t utc, unsigned ready);

// Next rotation, daily entry, quiet boundary or calendar midnight, in monotonic ms.
// Recompute on every clock sync. INT64_MAX means no scheduled change.
int64_t scheduler_deadline(const scheduler_t *state, const panel_config_t *cfg, int64_t now_ms, int64_t utc);
