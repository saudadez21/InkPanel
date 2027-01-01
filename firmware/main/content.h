#pragma once

#include "inkpanel/display.h"
#include "inkpanel/scheduler.h"

typedef enum { VIEW_UNKNOWN, VIEW_PANEL, VIEW_PUSH, VIEW_SETUP, VIEW_STATUS, VIEW_UNAVAILABLE } view_kind_t;

// Identifies content without retaining a framebuffer, a credential or a settings copy.
typedef struct {
    view_kind_t kind;
    uint32_t revision;
    schedule_target_t target; // Only for VIEW_PANEL.
    int day;
    int64_t observation;
    uint32_t push_frame;
    const char *message; // Static status text.
} content_view_t;

typedef struct {
    scheduler_t playback;
    content_view_t desired, displayed;
    uint32_t desired_id; // Zero while waiting for a new target to become drawable.
    unsigned ready_images;
    bool reselect, user_refresh;
    const char *schedule_notice;

    int64_t next_draw, image_retry, recheck_images_at, show_offline, startup_until;
    bool draw_pending, unavailable_shown, image_retried;
    unsigned notices;
    int64_t weather_drawn_at;
    bool weather_due;
    int calendar_date;
} content_state_t;

// Compare only preferences visible on this target. The caller handles target and plan changes.
bool content_same(schedule_target_t target, const panel_config_t *a, const panel_config_t *b);

// True if an automatic plan needs to present a new base target.
bool content_select(content_state_t *state, const panel_config_t *cfg, int64_t now, int64_t utc, int today,
                    int64_t observation);
bool content_needs_forecast(const scheduler_t *playback, const schedule_config_t *plan);
bool content_waits_for_image(const scheduler_t *playback, const schedule_config_t *plan);
const char *content_wait_reason(const scheduler_t *playback, const panel_config_t *cfg, bool failed);

content_view_t content_panel(const content_state_t *state, const weather_t *weather);
display_options_t content_options(content_view_t view, const panel_config_t *cfg);
const char *content_render(content_view_t view, const panel_config_t *cfg, const weather_t *weather,
                           const char *hotspot, uint8_t *frame);
