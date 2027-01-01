#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define CALENDAR_MAX_EVENTS 8

typedef struct {
    char title[25], date[11];
    bool yearly;
} calendar_event_t;

typedef struct {
    char timezone[48];
    bool monday_start;
    int count;
    calendar_event_t events[CALENDAR_MAX_EVENTS];
} calendar_options_t;

typedef struct {
    int year, month, day;
} calendar_date_t;

typedef struct {
    calendar_date_t today, event;
    int weekday; // Sunday is zero.
    int month_days;
    bool monday_start;
    uint32_t event_days; // Bit d marks day d of the displayed month, including past occurrences.
    char title[25];
    int remaining; // Negative for past events. An empty event has year zero.
} calendar_view_t;

// Any IANA time zone name, including older aliases.
bool calendar_zone_valid(const char *zone);
bool calendar_date_valid(const char *date);
// Offset in seconds at this instant. Unknown zones use the forecast's offset.
int calendar_utc_offset(int64_t utc, const char *zone, int fallback);
// Civil days 1..36525 cover 2000..2099. Zero means date unavailable.
int calendar_day(int64_t utc, const char *zone);
// Minutes since local midnight, or -1 for an unknown zone. A repeated hour stays
// at the last minute before the clocks went back, so a daily time occurs once.
int calendar_minute(int64_t utc, const char *zone);
// Select today or the next event in list order, falling back to the most recent past event.
bool calendar_view(calendar_view_t *out, int day, const calendar_options_t *options);
// Four gray levels, 0 black to 3 white, packed most significant pair first.
bool calendar_render(uint8_t *frame, size_t size, const calendar_view_t *view);
