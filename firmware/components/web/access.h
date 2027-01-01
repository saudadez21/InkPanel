#pragma once

#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define SETUP_HOST "192.168.4.1"

// Only the initial config read can omit the ID of this setup window.
static inline bool setup_session_matches(const char *header, const char *id, bool read)
{
    return *header ? !strcmp(header, id) : read;
}

static inline bool setup_revision_matches(const char *header, uint32_t revision)
{
    char expected[11];
    snprintf(expected, sizeof(expected), "%" PRIu32, revision);
    return revision && !strcmp(header, expected);
}

static inline bool setup_request_allowed(const char *address, const char *host, const char *origin)
{
    if (!address || !*address) {
        return false;
    }
    size_t n = strlen(address);
    return !strncmp(host, address, n) && (!host[n] || !strcmp(host + n, ":80")) &&
           (!origin[0] || (!strncmp(origin, "http://", 7) && !strcmp(origin + 7, address)));
}

static inline bool lan_request_allowed(const char *ip, const char *name, const char *host, const char *origin)
{
    return setup_request_allowed(ip, host, origin) || setup_request_allowed(name, host, origin);
}

// A LAN session can fill an empty slot. Only the local hotspot can replace a photo.
static inline bool setup_upload_allowed(bool lan, bool occupied, bool replace)
{
    return occupied == replace && (!lan || !replace);
}

static inline bool web_field_allowed(const char *key, bool lan)
{
    static const char *const preferences[] = {
        "panel",     "imageSource", "imageSlot", "calendarZone", "calendarEvents", "mondayStart",
        "name",      "timezone",    "latitude",  "longitude",    "fahrenheit",     "clock12",
        "dateStyle", "dark",        "rotate180", "interval",     "screenInterval"};
    for (size_t i = 0; i < sizeof(preferences) / sizeof(*preferences); ++i) {
        if (!strcmp(key, preferences[i])) {
            return true;
        }
    }
    return !lan &&
           (!strcmp(key, "ssid") || !strcmp(key, "open") || !strcmp(key, "password") || !strcmp(key, "apPassword"));
}

static inline uint32_t setup_remaining_ms(uint32_t last_activity, uint32_t now)
{
    const uint32_t timeout = 5 * 60 * 1000;
    uint32_t elapsed = now - last_activity;
    return elapsed < timeout ? timeout - elapsed : 0;
}

static inline bool setup_idle(uint32_t last_activity, uint32_t now)
{
    return !setup_remaining_ms(last_activity, now);
}

typedef struct {
    uint32_t activity;
    bool replying, closing;
    int64_t reply_until;
} setup_timer_t;

static inline void setup_replied(setup_timer_t *timer, int64_t now, bool close)
{
    timer->replying = false;
    timer->closing |= close;
    timer->reply_until = now + 650;
}

static inline int64_t setup_deadline(const setup_timer_t *timer, int64_t now, bool current)
{
    if (timer->replying) {
        return INT64_MAX;
    }
    if (timer->closing || !current) {
        return timer->reply_until;
    }
    return now + setup_remaining_ms(timer->activity, now);
}
