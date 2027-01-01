#include "inkpanel/calendar.h"

#include <stdio.h>
#include <string.h>

#include "inkpanel/gray.h"

#include "generated/calendar.inc"

enum { MARGIN = 16, COLUMN = 180, EDGE = 384 };

static const char *const months[] = {"January", "February", "March",     "April",   "May",      "June",
                                     "July",    "August",   "September", "October", "November", "December"};
static const char *const days[] = {"Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"};

static void grid(uint8_t *frame, const calendar_view_t *v)
{
    int first = (v->weekday + 7 - v->monday_start - (v->today.day - 1) % 7) % 7;
    int rows = (first + v->month_days + 6) / 7;
    bool event = v->event.year != 0;
    // Five rows without an event match the rows of the forecast.
    int bottom = event ? 222 : 281;
    int pitch = (bottom - 86) / (rows - 1);
    if (pitch > 44)
        pitch = 44;
    int top = bottom - pitch * (rows - 1);
    if (top > 89)
        top = 89;

    for (int column = 0; column < 7; ++column) {
        int weekday = (column + v->monday_start) % 7;
        bool weekend = weekday == 0 || weekday == 6;
        int ink = weekend ? DARK : BLACK;
        int x = COLUMN + 9 + 31 * column;
        char text[12];
        snprintf(text, sizeof(text), "%.2s", days[weekday]);
        gray_label(frame, x, 57, text, weekend ? &font_small_strong : &font_small, ink, CENTER);
        for (int row = 0; row < rows; ++row) {
            int day = row * 7 + column - first + 1;
            int y = top + pitch * row;
            bool current = day > 0 && day <= v->month_days;
            bool today = day == v->today.day;
            bool target = event && day - v->today.day == v->remaining;
            // Of the months beside this one, show only the day of the event.
            if (!current && !target)
                continue;
            if (today || target)
                gray_sprite(frame, x - 13, y - 13, today ? &disc : &ring);
            snprintf(text, sizeof(text), "%d", current ? day : v->event.day);
            const face_t *font = today || weekend || !current ? &font_strong : &font_data;
            gray_label(frame, x, y + 6, text, font, today ? WHITE : current ? ink : DARK, CENTER);
            // An event today is always the target.
            if (current && !target && (v->event_days & (UINT32_C(1) << day)))
                gray_rect(frame, x - 1, y + 10, 3, 3, BLACK);
        }
    }
}

static void event_title(uint8_t *frame, const char *title, int room)
{
    static const face_t *const small[] = {&font_name_small, &font_small};
    char text[28];
    if (gray_width(&font_name, title) <= room) {
        gray_label(frame, COLUMN, 266, title, &font_name, BLACK, LEFT);
        return;
    }
    for (int i = 0; i < 2; ++i) {
        int at = gray_break(small[i], title, room);
        if (at) {
            snprintf(text, sizeof(text), "%.*s", at, title);
            gray_label(frame, COLUMN, 253, text, small[i], BLACK, LEFT);
            gray_label(frame, COLUMN, 270, title + at + 1, small[i], BLACK, LEFT);
            return;
        }
    }
    const face_t *font = gray_width(small[0], title) <= room ? small[0] : small[1];
    gray_fit(text, sizeof(text), font, title, room);
    gray_label(frame, COLUMN, 266, text, font, BLACK, LEFT);
}

static void countdown(uint8_t *frame, const calendar_view_t *v)
{
    char text[40];
    int n = v->remaining < 0 ? -v->remaining : v->remaining;
    int room;
    gray_rect(frame, COLUMN, 238, EDGE - COLUMN, 2, LIGHT);
    if (n) {
        int x = EDGE - gray_ink(&font_small, "days");
        gray_label(frame, x, 264, n == 1 ? "day" : "days", &font_small, BLACK, LEFT);
        gray_label(frame, x, 286, v->remaining < 0 ? "ago" : "left", &font_small, BLACK, LEFT);
        snprintf(text, sizeof(text), "%d", n);
        const face_t *font = gray_width(&font_count, text) <= 64 ? &font_count : &font_count_small;
        gray_label(frame, x - 7, 286, text, font, BLACK, RIGHT);
        room = x - 17 - gray_width(font, text) - COLUMN;
    } else {
        gray_label(frame, EDGE, 266, "Today", &font_name, BLACK, RIGHT);
        room = EDGE - gray_width(&font_name, "Today") - 12 - COLUMN;
    }

    char title[sizeof(v->title)];
    const char *start = v->title + strspn(v->title, " ");
    snprintf(title, sizeof(title), "%s", *start ? start : "Event");
    for (size_t end = strlen(title); end && title[end - 1] == ' '; --end) {
        title[end - 1] = 0;
    }
    event_title(frame, title, room);
    snprintf(text, sizeof(text), "%.3s %d, %d", months[v->event.month - 1], v->event.day, v->event.year);
    if (gray_ink(&font_small, text) > room)
        snprintf(text, sizeof(text), "%04d-%02d-%02d", v->event.year, v->event.month, v->event.day);
    gray_label(frame, COLUMN, 286, text, &font_small, BLACK, LEFT);
}

bool calendar_render(uint8_t *frame, size_t size, const calendar_view_t *v)
{
    if (!frame || size != DISPLAY_GRAY_BYTES || !v || v->today.month < 1 || v->today.month > 12 || v->month_days < 28 ||
        v->month_days > 31 || v->today.day < 1 || v->today.day > v->month_days || v->weekday < 0 || v->weekday > 6 ||
        (v->event.year && (v->event.month < 1 || v->event.month > 12 || v->title[sizeof(v->title) - 1] ||
                           v->remaining < -36524 || v->remaining > 36524))) {
        return false;
    }
    memset(frame, 0xff, size);
    char text[12];
    snprintf(text, sizeof(text), "%d", v->today.day);
    gray_label(frame, MARGIN, 88, text, &font_hero, BLACK, LEFT);
    gray_label(frame, MARGIN, 114, days[v->weekday], &font_name, BLACK, LEFT);
    gray_sprite(frame, 0, 140, &valley);
    gray_label(frame, COLUMN, 36, months[v->today.month - 1], &font_title, BLACK, LEFT);
    snprintf(text, sizeof(text), "%d", v->today.year);
    gray_label(frame, EDGE, 36, text, &font_year, DARK, RIGHT);
    gray_rect(frame, COLUMN, 66, EDGE - COLUMN, 1, BLACK);
    grid(frame, v);
    if (v->event.year)
        countdown(frame, v);
    return true;
}
