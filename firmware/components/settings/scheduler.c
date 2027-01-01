#include "inkpanel/scheduler.h"

bool scheduler_needs_clock(const schedule_config_t *plan)
{
    return plan->mode == SCHEDULE_DAILY || (plan->quiet_start >= 0 && plan->quiet_start != plan->quiet_end);
}

bool scheduler_needs_wifi(const panel_config_t *cfg)
{
    const schedule_config_t *plan = &cfg->schedule;
    if (scheduler_needs_clock(plan)) {
        return true;
    }
    if (plan->mode == SCHEDULE_ROTATION) {
        for (int i = 0; i < plan->rotation_count; ++i) {
            if (scheduler_image(plan->rotation[i])) {
                return false;
            }
        }
        return true;
    }
    return cfg->panel != PANEL_IMAGE;
}

schedule_target_t scheduler_manual_target(const panel_config_t *cfg)
{
    if (cfg->panel == PANEL_WEATHER) {
        return TARGET_WEATHER;
    }
    if (cfg->panel == PANEL_CALENDAR) {
        return TARGET_CALENDAR;
    }
    return cfg->image_source == IMAGE_CUSTOM && cfg->image_slot ? TARGET_IMAGE1 + cfg->image_slot - 1 : TARGET_BUILTIN;
}

static bool in_quiet_hours(const schedule_config_t *plan, int minute)
{
    int start = plan->quiet_start, end = plan->quiet_end;
    if (minute < 0 || start < 0 || start == end) {
        return false;
    }
    return start < end ? minute >= start && minute < end : minute >= start || minute < end;
}

// Compare upcoming local times using the current UTC offset. If a clock
// transition comes first, reselect at that instant, including skipped hours.
static int64_t next_local(int64_t utc, const char *zone, int minute, int64_t limit)
{
    int offset = calendar_utc_offset(utc, zone, 0);
    int seconds = minute * 60 - (int)((utc + offset) % 86400);
    if (seconds <= 0) {
        seconds += 86400;
    }
    if (seconds >= limit) {
        return limit;
    }
    if (calendar_utc_offset(utc + seconds, zone, 0) != offset) {
        int lo = 0;
        while (seconds - lo > 1) {
            int mid = (lo + seconds) / 2;
            if (calendar_utc_offset(utc + mid, zone, 0) == offset) {
                lo = mid;
            } else {
                seconds = mid;
            }
        }
    }
    return seconds;
}

int64_t scheduler_deadline(const scheduler_t *state, const panel_config_t *cfg, int64_t now_ms, int64_t utc)
{
    const schedule_config_t *plan = &cfg->schedule;
    int64_t next = INT64_MAX;
    if (plan->mode == SCHEDULE_ROTATION && state->target != TARGET_COUNT && !state->quiet) {
        next = state->checked_ms + (int64_t)plan->interval * 60000 - state->elapsed_ms;
    }
    if (!utc) {
        return next;
    }
    int64_t seconds = INT64_MAX;
    if (plan->mode == SCHEDULE_DAILY) {
        for (int i = 0; i < plan->count; ++i) {
            seconds = next_local(utc, plan->zone, plan->entries[i].minute, seconds);
        }
    }
    if (plan->quiet_start >= 0 && plan->quiet_start != plan->quiet_end) {
        seconds = next_local(utc, plan->zone, plan->quiet_start, seconds);
        seconds = next_local(utc, plan->zone, plan->quiet_end, seconds);
    }
    if (state->target == TARGET_CALENDAR) {
        seconds = next_local(utc, cfg->calendar.timezone, 0, seconds);
    }
    if (seconds != INT64_MAX && now_ms + seconds * 1000 < next) {
        next = now_ms + seconds * 1000;
    }
    return next;
}

static schedule_target_t rotate(scheduler_t *state, const schedule_config_t *plan, unsigned ready)
{
    schedule_target_t choices[TARGET_COUNT];
    int count = 0, current = -1, next = -1;
    for (int i = 0; i < plan->rotation_count; ++i) {
        schedule_target_t item = plan->rotation[i];
        if (item == state->target) {
            next = count;
            if (ready & (1u << item)) {
                current = count;
            }
        }
        if (ready & (1u << item)) {
            choices[count++] = item;
        }
    }
    if (current < 0) {
        state->elapsed_ms = 0;
        return count ? choices[next < 0 || next >= count ? 0 : next] : TARGET_COUNT;
    }
    int64_t period = (int64_t)plan->interval * 60000;
    int64_t steps = state->elapsed_ms / period;
    state->elapsed_ms %= period;
    return choices[(current + steps) % count];
}

void scheduler_step(scheduler_t *state, const panel_config_t *cfg, int64_t now_ms, int64_t utc, unsigned ready)
{
    const schedule_config_t *plan = &cfg->schedule;
    int minute = utc && scheduler_needs_clock(plan) ? calendar_minute(utc, plan->zone) : -1;
    bool paused = state->quiet;
    state->quiet = in_quiet_hours(plan, minute);
    int64_t delta = now_ms - state->checked_ms;
    state->checked_ms = now_ms;
    if (plan->mode == SCHEDULE_MANUAL) {
        state->target = scheduler_manual_target(cfg);
    } else if (plan->mode == SCHEDULE_DAILY) {
        state->requested = TARGET_COUNT;
        if (minute < 0) {
            state->target = TARGET_COUNT;
            return;
        }
        int i = plan->count - 1;
        while (i > 0 && plan->entries[i].minute > minute) {
            --i;
        }
        if (plan->entries[i].minute > minute) {
            i = plan->count - 1;
        }
        state->requested = plan->entries[i].target;
        // Keep an already displayed forecast through quiet hours even if its
        // cache expires. An explicit switch to another entry still takes priority.
        if (state->quiet && state->target == TARGET_WEATHER && state->requested == TARGET_WEATHER) {
            return;
        }
        if (ready & (1u << state->requested)) {
            state->target = state->requested;
        } else if (!(ready & (1u << state->target))) {
            state->target = TARGET_COUNT;
        }
    } else {
        // The elapsed interval belongs to the state before this boundary.
        if (!paused && state->target != TARGET_COUNT) {
            state->elapsed_ms += delta;
        }
        if (!state->quiet || state->target == TARGET_COUNT ||
            (state->target >= TARGET_IMAGE1 && !(ready & (1u << state->target)))) {
            state->target = rotate(state, plan, ready);
        }
    }
}
