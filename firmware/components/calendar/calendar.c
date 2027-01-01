#include "inkpanel/calendar.h"

#include <stdlib.h>
#include <string.h>

#define EPOCH_2000 INT64_C(946684800)
#define CALENDAR_DAYS 36525 // 2000 through 2099.

// Local wall-clock time of a yearly change. Week 5 is the last one in the month.
typedef struct {
    int8_t month, week, weekday; // Sunday is zero.
    int16_t minute;              // Can fall on a neighboring day.
} change_t;

// An explicitly dated change; the recurring rule takes over after the last one.
typedef struct {
    uint32_t at; // UTC seconds since 2000.
    int16_t before, after;
} transition_t;

// UTC offsets in minutes. A fixed offset has no start month.
typedef struct {
    int16_t standard, daylight;
    change_t start, end;
    const transition_t *changes;
    unsigned count;
} rule_t;

typedef struct {
    const char *name;
    uint8_t rule;
} zone_t;

#include "generated/zones.inc"

static int compare_zone(const void *name, const void *zone)
{
    return strcmp(name, ((const zone_t *)zone)->name);
}

static const rule_t *find_rule(const char *name)
{
    const zone_t *zone =
        name ? bsearch(name, zones, sizeof(zones) / sizeof(zones[0]), sizeof(zones[0]), compare_zone) : NULL;
    return zone ? &rules[zone->rule] : NULL;
}

bool calendar_zone_valid(const char *zone)
{
    return find_rule(zone) != NULL;
}

static int month_length(int year, int month)
{
    static const int days[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
    // A yearly event viewed in 2099 can point into 2100.
    bool leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    return days[month - 1] + (month == 2 && leap);
}

// The years preceding any occurrence through 2100 contain no skipped leap years.
static int ordinal(calendar_date_t date)
{
    int years = date.year - 2000;
    int days = 365 * years + (years + 3) / 4 + date.day;
    for (int m = 1; m < date.month; ++m) {
        days += month_length(date.year, m);
    }
    return days;
}

static calendar_date_t civil_date(int day)
{
    int year = 2000 + (day - 1) / 1461 * 4;
    day = (day - 1) % 1461 + 1;
    while (day > 365 + (year % 4 == 0)) {
        day -= 365 + (year % 4 == 0);
        ++year;
    }
    int month = 1;
    while (day > month_length(year, month)) {
        day -= month_length(year, month++);
    }
    return (calendar_date_t){year, month, day};
}

static int weekday(int day)
{
    return (day + 5) % 7;
}

static bool parse_date(const char *s, calendar_date_t *out)
{
    if (!s || strlen(s) != 10 || s[4] != '-' || s[7] != '-') {
        return false;
    }
    int value[3] = {0};
    for (int i = 0; i < 10; ++i) {
        if (i == 4 || i == 7) {
            continue;
        }
        if (s[i] < '0' || s[i] > '9') {
            return false;
        }
        int j = i < 4 ? 0 : i < 7 ? 1 : 2;
        value[j] = 10 * value[j] + s[i] - '0';
    }
    *out = (calendar_date_t){value[0], value[1], value[2]};
    return out->year >= 2000 && out->year <= 2099 && out->month >= 1 && out->month <= 12 && out->day >= 1 &&
           out->day <= month_length(out->year, out->month);
}

bool calendar_date_valid(const char *date)
{
    calendar_date_t parsed;
    return parse_date(date, &parsed);
}

// Seconds since 2000-01-01 UTC, given the offset in force before the change.
static int64_t change_time(int year, const change_t *change, int offset)
{
    int first = ordinal((calendar_date_t){year, change->month, 1});
    int day = first + (change->weekday - weekday(first) + 7) % 7 + (change->week - 1) * 7;
    if (day >= first + month_length(year, change->month)) {
        day -= 7;
    }
    return ((day - 1) * 1440LL + change->minute - offset) * 60;
}

// Convert seconds since 2000-01-01 UTC and return the offset in seconds. When
// clocks go back, hold the second before the change until local time passes it.
static int local_time(int64_t now, const rule_t *rule, int64_t *local)
{
    if (rule->count && now >= rule->changes[0].at) {
        const transition_t *last = &rule->changes[rule->count - 1];
        // A final backward change still owns its repeated hour.
        int fold = (last->before - last->after) * 60;
        if (now <= last->at || now - last->at < fold) {
            const transition_t *change = rule->changes;
            while (change < last && now >= change[1].at) {
                ++change;
            }
            *local = now + change->after * 60;
            int64_t before = (int64_t)change->at + change->before * 60;
            if (*local < before) {
                *local = before - 1;
            }
            return change->after * 60;
        }
    }
    int offset = rule->standard;
    *local = now + offset * 60;
    if (!rule->start.month || *local < 0 || *local >= CALENDAR_DAYS * 86400LL) {
        return offset * 60;
    }
    int year = civil_date((int)(*local / 86400) + 1).year;
    int64_t start = change_time(year, &rule->start, rule->standard);
    int64_t end = change_time(year, &rule->end, rule->daylight);
    // South of the equator, daylight time spans the new year.
    bool daylight = start < end ? now >= start && now < end : now >= start || now < end;
    int64_t changed = daylight ? start : end;
    int64_t before = changed + (daylight ? rule->standard : rule->daylight) * 60;
    offset = daylight ? rule->daylight : rule->standard;
    *local = now + offset * 60;
    if (now >= changed && *local < before) {
        *local = before - 1;
    }
    return offset * 60;
}

int calendar_utc_offset(int64_t utc, const char *zone, int fallback)
{
    const rule_t *rule = find_rule(zone);
    int64_t local;
    return rule ? local_time(utc - EPOCH_2000, rule, &local) : fallback;
}

int calendar_day(int64_t utc, const char *zone)
{
    const rule_t *rule = find_rule(zone);
    int64_t local = -1;
    if (rule) {
        local_time(utc - EPOCH_2000, rule, &local);
    }
    return local < 0 || local >= CALENDAR_DAYS * 86400LL ? 0 : (int)(local / 86400) + 1;
}

int calendar_minute(int64_t utc, const char *zone)
{
    const rule_t *rule = find_rule(zone);
    int64_t local = -1;
    if (rule) {
        local_time(utc - EPOCH_2000, rule, &local);
    }
    return local < 0 ? -1 : (int)(local % 86400 / 60);
}

static calendar_date_t anniversary(calendar_date_t first, int year)
{
    first.year = year;
    if (first.day > month_length(year, first.month)) {
        first.day = 28;
    }
    return first;
}

bool calendar_view(calendar_view_t *out, int day, const calendar_options_t *options)
{
    if (!out || day < 1 || day > CALENDAR_DAYS || !options || options->count < 0 ||
        options->count > CALENDAR_MAX_EVENTS) {
        return false;
    }
    calendar_date_t today = civil_date(day);
    *out = (calendar_view_t){
        .today = today,
        .weekday = weekday(day),
        .month_days = month_length(today.year, today.month),
        .monday_start = options->monday_start,
    };
    for (int i = 0; i < options->count; ++i) {
        const calendar_event_t *event = &options->events[i];
        calendar_date_t first;
        if (event->date[10] || !parse_date(event->date, &first)) {
            return false;
        }
        // Keep this month's marker even after a birthday advances to next year.
        calendar_date_t occurrence = event->yearly && first.year <= today.year ? anniversary(first, today.year) : first;
        if (occurrence.year == today.year && occurrence.month == today.month) {
            out->event_days |= UINT32_C(1) << occurrence.day;
        }
        int remaining = ordinal(occurrence) - day;
        if (event->yearly && remaining < 0) {
            occurrence = anniversary(first, today.year + 1);
            remaining = ordinal(occurrence) - day;
        }
        // Any upcoming date beats a past one. Strict comparisons keep ties in list order.
        bool closer = out->remaining < 0 ? remaining > out->remaining : remaining >= 0 && remaining < out->remaining;
        if (i == 0 || closer) {
            out->event = occurrence;
            out->remaining = remaining;
            memcpy(out->title, event->title, sizeof(out->title) - 1);
        }
    }
    return true;
}
