#include "push.h"

#include <stdlib.h>

#include "app.h"
#include "inkpanel/clock.h"
#include "freertos/FreeRTOS.h"

enum { UPDATE_INTERVAL_MS = 180000 };
static portMUX_TYPE mux = portMUX_INITIALIZER_UNLOCKED;
static protocol_push_t result = {.state = "idle"};
static push_action_t pending;
static uint8_t *staged;
static bool resume_on_finish;
static int64_t duration, expires, next_update;
static uint32_t applied_revision;

protocol_push_t push_status(void)
{
    portENTER_CRITICAL(&mux);
    protocol_push_t status = result;
    portEXIT_CRITICAL(&mux);
    return status;
}

bool push_holds_screen(void)
{
    portENTER_CRITICAL(&mux);
    bool held = result.active || pending == PUSH_SHOW || expires;
    portEXIT_CRITICAL(&mux);
    return held;
}

static const char *submit_push(push_action_t action, uint32_t revision, uint32_t frame, uint32_t ttl_s, uint8_t *pixels,
                               uint32_t *retry)
{
    int64_t now = inkpanel_millis();
    const char *error = NULL;
    portENTER_CRITICAL(&mux);
    if (!applied_revision || pending || (revision && revision != applied_revision)) {
        *retry = 1000;
        error = "busy";
    } else if (action == PUSH_RESUME && (!result.active || result.frame != frame)) {
        error = "stale_frame";
    } else if (action == PUSH_REFRESH && result.active) {
        error = "push_active";
    } else if (action != PUSH_RESUME && now < next_update) {
        *retry = next_update - now;
        error = "busy";
    } else {
        pending = action;
        if (action == PUSH_SHOW) {
            result = (protocol_push_t){.frame = frame, .state = "queued"};
            staged = pixels;
            resume_on_finish = false;
            duration = (int64_t)ttl_s * 1000;
        }
    }
    portEXIT_CRITICAL(&mux);
    if (!error) {
        app_wake();
    }
    return error;
}

const char *push_show(uint32_t revision, uint32_t frame, uint32_t ttl_s, uint8_t *pixels, uint32_t *retry)
{
    return submit_push(PUSH_SHOW, revision, frame, ttl_s, pixels, retry);
}

const char *push_resume(uint32_t frame, uint32_t *retry)
{
    return submit_push(PUSH_RESUME, 0, frame, 0, NULL, retry);
}

const char *push_refresh(uint32_t *retry)
{
    return submit_push(PUSH_REFRESH, 0, 0, 0, NULL, retry);
}

void push_enable(uint32_t revision)
{
    portENTER_CRITICAL(&mux);
    applied_revision = revision;
    portEXIT_CRITICAL(&mux);
}

int64_t push_deadline(void)
{
    portENTER_CRITICAL(&mux);
    int64_t deadline = pending == PUSH_SHOW || !expires ? INT64_MAX : expires;
    portEXIT_CRITICAL(&mux);
    return deadline;
}

// A visible settings change or the hotspot takes precedence over a queued frame.
void push_stop(void)
{
    portENTER_CRITICAL(&mux);
    applied_revision = 0;
    expires = 0;
    uint8_t *discard = staged;
    staged = NULL;
    if (pending == PUSH_SHOW) {
        result.state = "failed";
    }
    pending = PUSH_NONE;
    result.active = false;
    portEXIT_CRITICAL(&mux);
    free(discard);
}

push_action_t push_take(int64_t now, bool tap, bool display_busy, uint8_t **pixels)
{
    portENTER_CRITICAL(&mux);
    push_action_t action = pending;
    if (action == PUSH_SHOW) {
        // Keep the slot reserved through completion, including across a USB disconnect.
        resume_on_finish |= tap;
        if (display_busy || !staged) {
            action = PUSH_NONE;
        } else {
            *pixels = staged;
            staged = NULL;
            result.state = "refreshing";
        }
    } else {
        if ((result.active && (action == PUSH_RESUME || tap)) || (expires && now >= expires)) {
            expires = 0;
            result.active = false;
            action = PUSH_RESUME;
        } else if (action == PUSH_REFRESH) {
            next_update = now + UPDATE_INTERVAL_MS;
        } else if (tap) {
            action = PUSH_TAP;
        }
        pending = PUSH_NONE;
    }
    portEXIT_CRITICAL(&mux);
    return action;
}

void push_finish(uint32_t frame, int64_t now, bool success, bool attempted)
{
    portENTER_CRITICAL(&mux);
    // Cancellation changes the command result, not the physical cooldown.
    if (attempted) {
        next_update = now + UPDATE_INTERVAL_MS;
    }
    if (pending != PUSH_SHOW || staged || result.frame != frame) {
        portEXIT_CRITICAL(&mux);
        return;
    }
    result.active = success;
    result.state = !success ? "failed" : attempted ? "shown" : "skipped";
    // A failed waveform may have cleared the panel. Restore once after settling.
    expires = !success ? now + UPDATE_INTERVAL_MS : duration ? now + duration : 0;
    pending = success && resume_on_finish ? PUSH_RESUME : PUSH_NONE;
    portEXIT_CRITICAL(&mux);
}
