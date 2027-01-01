#include "content.h"

#include <string.h>

#include "inkpanel/settings.h"

#include "screen.h"

bool content_same(schedule_target_t target, const panel_config_t *a, const panel_config_t *b)
{
    if (a->dark != b->dark || a->rotate_180 != b->rotate_180) {
        return false;
    }
    if (scheduler_image(target)) {
        return target == TARGET_BUILTIN || a->image_ids[target - TARGET_IMAGE1] == b->image_ids[target - TARGET_IMAGE1];
    }
    if ((a->ssid[0] == 0) != (b->ssid[0] == 0)) {
        return false;
    }
    if (target == TARGET_COUNT) {
        return true;
    }
    if (target == TARGET_CALENDAR) {
        const calendar_options_t *x = &a->calendar, *y = &b->calendar;
        return x->monday_start == y->monday_start && x->count == y->count && !strcmp(x->timezone, y->timezone) &&
               !memcmp(x->events, y->events, x->count * sizeof(*x->events));
    }
    return weather_same_place(&a->location, &b->location) && !strcmp(a->location.name, b->location.name) &&
           a->prefs.fahrenheit == b->prefs.fahrenheit && a->prefs.clock_12h == b->prefs.clock_12h &&
           a->prefs.date_style == b->prefs.date_style;
}

bool content_select(content_state_t *state, const panel_config_t *cfg, int64_t now, int64_t utc, int today,
                    int64_t observation)
{
    unsigned ready = state->ready_images;
    if (utc && today) {
        ready |= 1u << TARGET_CALENDAR;
    }
    if (weather_current(observation, utc)) {
        ready |= 1u << TARGET_WEATHER;
    }
    scheduler_t *playback = &state->playback;
    schedule_target_t previous = playback->target;
    scheduler_step(playback, cfg, now, utc, ready);
    if (cfg->schedule.mode == SCHEDULE_MANUAL || (previous == playback->target && !state->reselect)) {
        return false;
    }

    // A temporary frame can cover several switches. Only the base target changes here.
    state->reselect = false;
    state->user_refresh = false;
    state->next_draw = now;
    state->calendar_date = 0;
    state->weather_due = true;
    state->draw_pending = false;
    state->unavailable_shown = false;
    state->image_retry = scheduler_image(playback->target) ? (now ? now : 1) : 0;
    state->schedule_notice = NULL;
    return true;
}

bool content_needs_forecast(const scheduler_t *playback, const schedule_config_t *plan)
{
    return plan->mode == SCHEDULE_DAILY ? playback->requested == TARGET_WEATHER
                                        : schedule_includes(plan, TARGET_WEATHER);
}

bool content_waits_for_image(const scheduler_t *playback, const schedule_config_t *plan)
{
    if (playback->target != TARGET_COUNT) {
        return false;
    }
    if (plan->mode == SCHEDULE_DAILY) {
        return scheduler_image(playback->requested);
    }
    return plan->mode == SCHEDULE_ROTATION && !schedule_includes(plan, TARGET_CALENDAR) &&
           !schedule_includes(plan, TARGET_WEATHER);
}

const char *content_wait_reason(const scheduler_t *playback, const panel_config_t *cfg, bool failed)
{
    const schedule_config_t *plan = &cfg->schedule;
    if (content_waits_for_image(playback, plan)) {
        return "Check image over USB";
    }
    if (!cfg->ssid[0]) {
        return "Wi-Fi not configured";
    }
    if (!content_needs_forecast(playback, plan) ||
        (plan->mode == SCHEDULE_ROTATION && schedule_includes(plan, TARGET_CALENDAR))) {
        return "Waiting for time sync";
    }
    return playback->quiet ? "Weather paused" : failed ? "Weather unavailable" : "Waiting for weather";
}

content_view_t content_panel(const content_state_t *state, const weather_t *weather)
{
    schedule_target_t target = state->playback.target;
    return (content_view_t){
        .kind = VIEW_PANEL,
        .target = target,
        .day = target == TARGET_CALENDAR ? state->calendar_date : 0,
        .observation = target == TARGET_WEATHER ? weather->updated : 0,
    };
}

display_options_t content_options(content_view_t view, const panel_config_t *cfg)
{
    if (view.kind == VIEW_SETUP || view.kind == VIEW_STATUS) {
        return (display_options_t){.mode = DISPLAY_FULL, .rotate_180 = cfg->rotate_180};
    }
    return (display_options_t){.mode = DISPLAY_AUTO, .dark = cfg->dark, .rotate_180 = cfg->rotate_180};
}

const char *content_render(content_view_t view, const panel_config_t *cfg, const weather_t *weather,
                           const char *hotspot, uint8_t *frame)
{
    switch (view.kind) {
    case VIEW_PANEL:
        return settings_render(cfg, view.target, weather, view.day, frame);
    case VIEW_STATUS:
        screen_status(frame, view.message);
        return NULL;
    case VIEW_SETUP:
        screen_setup(frame, hotspot, cfg->ap_password);
        return NULL;
    case VIEW_UNAVAILABLE: {
        weather_view_t last;
        bool dated = view.observation && weather_view(&last, weather, cfg->prefs);
        screen_weather_unavailable(frame, dated ? last.date : NULL, dated ? last.updated : NULL);
        return NULL;
    }
    default:
        return "render_failed";
    }
}
