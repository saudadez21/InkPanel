#undef NDEBUG
#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "inkpanel/calendar.h"
#include "inkpanel/display.h"

static bool single_event(calendar_view_t *view, int day, const char *date, bool yearly)
{
    calendar_options_t calendar = {.count = 1};
    calendar.events[0].yearly = yearly;
    snprintf(calendar.events[0].date, sizeof(calendar.events[0].date), "%s", date);
    return calendar_view(view, day, &calendar);
}

static void days(void)
{
    calendar_view_t v;
    assert(!calendar_day(0, "UTC"));
    assert(!calendar_day(1797872400, "Europe/Nowhere") && calendar_minute(1797872400, "Europe/Nowhere") == -1);
    assert(!calendar_zone_valid(NULL) && !calendar_zone_valid("") && !calendar_zone_valid("auto"));
    assert(!calendar_zone_valid("europe/london") && calendar_zone_valid("Europe/London"));
    assert(calendar_date_valid("2000-02-29") && calendar_date_valid("2099-12-31"));
    assert(!calendar_date_valid("2100-02-29") && !calendar_date_valid("2026-02-29"));
    assert(!calendar_date_valid("2026-12-00") && !calendar_date_valid("2026-04-31"));
    assert(!calendar_date_valid("2026-2-1") && !calendar_date_valid("2026-01-01 "));
    assert(!single_event(&v, 0, "", false) && !single_event(&v, 36526, "", false));
    assert(!single_event(&v, 1, "2026-12-32", false));
    int index = 0;
    for (int year = 2000; year < 2100; ++year) {
        static const int lengths[] = {31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31};
        for (int month = 1; month <= 12; ++month) {
            int count = lengths[month - 1] + (month == 2 && year % 4 == 0);
            for (int d = 1; d <= count; ++d) {
                char event[16];
                snprintf(event, sizeof(event), "%04d-%02d-%02d", year, month, d);
                int day = calendar_day(946684800 + index * 86400LL, "UTC");
                assert(day == index + 1 && single_event(&v, day, event, false));
                assert(v.today.year == year && v.today.month == month && v.today.day == d);
                assert(v.weekday == (6 + index) % 7 && v.month_days == count);
                assert(v.event.year == year && v.remaining == 0);
                ++index;
            }
        }
    }
    assert(index == 36525);
    assert(single_event(&v, 1, "2099-12-31", false) && v.remaining == 36524);
    assert(single_event(&v, 36525, "2000-01-01", false) && v.remaining == -36524);
}

static void yearly(void)
{
    calendar_view_t v;
    assert(!single_event(&v, 1, "", true));
    assert(!single_event(&v, 1, "2001-02-29", true));
    assert(single_event(&v, 1, "2099-12-31", true) && v.remaining == 36524);
    assert(single_event(&v, 366, "2000-01-01", true) && v.remaining == 1);
    assert(single_event(&v, 367, "2000-01-01", true) && v.remaining == 0);
    assert(single_event(&v, 368, "2000-01-01", true) && v.remaining == 364);

    // Follow the same saved date across every supported February and March.
    int jan1 = 1;
    for (int year = 2000; year < 2100; ++year) {
        int anniversary = jan1 + 58 + (year % 4 == 0);
        assert(single_event(&v, anniversary - 1, "2000-02-29", true) && v.remaining == 1);
        assert(single_event(&v, anniversary, "2000-02-29", true) && v.remaining == 0);
        assert(v.event.year == year && v.event.month == 2 && v.event.day == 28 + (year % 4 == 0));
        assert(v.event_days == (1u << v.today.day));
        assert(single_event(&v, anniversary + 1, "2000-02-29", true) && v.event.year == year + 1);
        assert(!v.event_days);
        jan1 += 365 + (year % 4 == 0);
    }
    assert(single_event(&v, 36525, "2000-02-29", true) && v.event.year == 2100 && v.event.day == 28 &&
           v.remaining == 59);
    assert(single_event(&v, 36525, "2000-03-01", true) && v.remaining == 60);
}

static void midnight(void)
{
    const char *ny = "America/New_York";
    calendar_view_t v;
    assert(single_event(&v, calendar_day(1797872400, ny), "2027-01-01", false) && v.remaining == 11);
    assert(single_event(&v, calendar_day(1797915600 - 1, ny), "2026-12-22", false) && v.remaining == 1);
    assert(single_event(&v, calendar_day(1797915600, ny), "2026-12-22", false) && !v.remaining);
    assert(single_event(&v, calendar_day(1797915600 - 1, ny), "2020-12-21", true) && !v.remaining);
    assert(single_event(&v, calendar_day(1797915600, ny), "2020-12-21", true) && v.remaining == 364);
    // The following local midnight occurs 23 hours after the one in March, 25 in November.
    int march = calendar_day(1772946000, ny);
    int november = calendar_day(1793505600, ny);
    assert(calendar_day(1773028799, ny) == march && calendar_day(1773028800, ny) == march + 1);
    assert(calendar_day(1793595599, ny) == november && calendar_day(1793595600, ny) == november + 1);
    assert(calendar_day(1773028800, "America/Chicago") == march);
    assert(calendar_day(1773032400, "America/Chicago") == march + 1);
    assert(calendar_day(1773036000, "America/Denver") == march + 1);
    assert(calendar_day(1773036000, "America/Phoenix") == march);
    assert(calendar_day(1773039600, "America/Los_Angeles") == march + 1);
    assert(calendar_day(1773043200, "America/Anchorage") == march + 1);
    assert(calendar_day(1773046800, "America/Adak") == march + 1);
    assert(calendar_day(1773046800, "Pacific/Honolulu") == march);
    assert(calendar_day(1773050400, "Pacific/Honolulu") == march + 1);
    assert(single_event(&v, calendar_day(1835452799, "Asia/Shanghai"), "2028-03-01", false) && v.remaining == 1);
    assert(single_event(&v, calendar_day(1835452800, "Asia/Shanghai"), "2028-03-01", false) && v.remaining == 0);
    assert(single_event(&v, calendar_day(1835452799, "Asia/Tokyo"), "2028-02-29", false) && v.remaining == -1);
}

static void multiple(void)
{
    calendar_view_t v;
    int today = calendar_day(1797872400, "America/New_York"); // December 21, 2026
    calendar_options_t calendar = {
        .monday_start = true,
        .count = CALENDAR_MAX_EVENTS,
        .events =
            {
                {"Winter break", "2026-12-25", false},
                {"New Year", "2000-01-01", true},
                {"Birthday", "2008-12-13", true},
                {"Final exam", "2026-12-23", false},
                {"Last class", "2026-12-23", false},
                {"School starts", "2027-01-04", false},
                {"Registration", "2027-12-22", true},
                {"Meeting", "2026-12-31", false},
            },
    };
    assert(calendar_view(&v, today, &calendar));
    assert(v.monday_start && v.weekday == 1);
    assert(!strcmp(v.title, "Final exam") && v.remaining == 2);
    // Same-day events share a marker. The yearly December 22 event has yet to start.
    const uint32_t markers = (1u << 13) | (1u << 23) | (1u << 25) | (1u << 31);
    assert(v.event_days == markers);
    assert(calendar_view(&v, today + 2, &calendar) && v.remaining == 0 && !strcmp(v.title, "Final exam"));
    assert(calendar_view(&v, today + 3, &calendar) && v.remaining == 1 && !strcmp(v.title, "Winter break"));
    assert(calendar_view(&v, today + 10, &calendar) && v.remaining == 0 && !strcmp(v.title, "Meeting"));
    assert(calendar_view(&v, today + 11, &calendar) && v.remaining == 0 && !strcmp(v.title, "New Year"));
    assert(v.event_days == ((1u << 1) | (1u << 4)));
    assert(calendar_view(&v, today + 12, &calendar) && v.remaining == 2 && !strcmp(v.title, "School starts"));
    assert(calendar_view(&v, today + 15, &calendar) && !strcmp(v.title, "Birthday"));
    assert(v.event.year == 2027 && v.event.month == 12 && v.event.day == 13);

    calendar.events[0] = (calendar_event_t){"Most recent", "2026-12-20", false};
    calendar.events[1] = (calendar_event_t){"Also yesterday", "2026-12-20", false};
    calendar.events[2] = (calendar_event_t){"Older", "2026-12-01", false};
    calendar.count = 3;
    assert(calendar_view(&v, today, &calendar) && v.remaining == -1 && !strcmp(v.title, "Most recent"));
    calendar.events[2] = (calendar_event_t){"New Year", "2027-01-01", false};
    assert(calendar_view(&v, today, &calendar) && v.remaining == 11 && !strcmp(v.title, "New Year"));
    assert(v.event_days == (1u << 20));
    calendar.count = 0;
    assert(calendar_view(&v, today, &calendar) && !v.event.year && !v.title[0] && !v.event_days);

    calendar.count = CALENDAR_MAX_EVENTS + 1;
    assert(!calendar_view(&v, today, &calendar));
    calendar.count = -1;
    assert(!calendar_view(&v, today, &calendar));
    assert(!calendar_view(&v, today, NULL));
}

static int count_shade(const uint8_t *frame, int shade, int x, int y, int w, int h)
{
    int count = 0;
    for (int row = y; row < y + h; ++row) {
        for (int col = x; col < x + w; ++col) {
            uint8_t packed = frame[(row * DISPLAY_WIDTH + col) / 4];
            count += ((packed >> (6 - 2 * (col % 4))) & 3) == shade;
        }
    }
    return count;
}

static void markers(void)
{
    static uint8_t frame[DISPLAY_GRAY_BYTES];
    calendar_view_t v;
    calendar_options_t calendar = {
        .count = 2,
        .events = {{"Birthday", "2008-12-13", true}, {"Exam", "2026-12-23", false}},
    };
    int left = 189;
    int right = 375;
    int row = 188;
    int monday = calendar_day(1797872400, "America/New_York");
    assert(calendar_view(&v, monday, &calendar));
    assert(calendar_render(frame, sizeof(frame), &v));
    // Weekends are gray, in the heading and in the month.
    assert(!count_shade(frame, 0, left - 10, 46, 20, 14));
    assert(count_shade(frame, 1, left - 10, 46, 20, 14) > 10);
    assert(count_shade(frame, 0, 220 - 10, 46, 20, 14) > 10);
    assert(!count_shade(frame, 0, left - 12, row - 9, 25, 18) && !count_shade(frame, 0, right - 12, row - 9, 25, 18));
    assert(count_shade(frame, 1, left - 12, row - 9, 25, 18) > 10);  // Sunday 20th
    assert(count_shade(frame, 1, right - 12, row - 9, 25, 18) > 10); // Saturday 26th
    assert(count_shade(frame, 0, left - 2, 163, 5, 5) == 9);         // 13th, event dot
    assert(count_shade(frame, 0, 220 - 14, row - 14, 29, 29) > 350); // 21st, today
    int exam = 282;
    assert(count_shade(frame, 1, exam - 14, row - 14, 29, 7) > 10); // 23rd, ring
    assert(count_shade(frame, 0, exam - 14, row - 14, 29, 29) < 250);

    calendar.monday_start = true;
    assert(calendar_view(&v, monday + 2, &calendar));
    assert(calendar_render(frame, sizeof(frame), &v));
    // Monday first. The Sunday dot moves to the far right, and today needs none for its event.
    assert(count_shade(frame, 0, left - 10, 46, 20, 14) > 10);
    assert(!count_shade(frame, 0, right - 10, 46, 20, 14));
    assert(count_shade(frame, 0, right - 2, 129, 5, 5) == 9);
    exam = 251;
    assert(count_shade(frame, 0, exam - 14, row - 14, 29, 29) > 350);
    assert(!count_shade(frame, 3, exam - 2, row + 8, 5, 4));

    // Friday, January 1 only appears after the end of December when it is selected.
    assert(single_event(&v, monday, "2027-01-02", false));
    int friday = 344;
    int last = 222;
    assert(calendar_render(frame, sizeof(frame), &v));
    assert(count_shade(frame, 3, friday - 14, last - 14, 29, 29) == 29 * 29);
    assert(single_event(&v, monday, "2027-01-01", false));
    assert(calendar_render(frame, sizeof(frame), &v));
    assert(!count_shade(frame, 0, friday - 14, last - 14, 29, 29));
    assert(count_shade(frame, 1, friday - 14, last - 14, 29, 7) > 10);
    assert(count_shade(frame, 1, friday - 7, last - 8, 15, 17) > 10);
}

static void render(void)
{
    static uint8_t guarded[DISPLAY_GRAY_BYTES + 2];
    uint8_t *frame = guarded + 1;
    calendar_view_t v;
    assert(single_event(&v, 1, "2099-12-31", false));
    assert(!calendar_render(NULL, DISPLAY_GRAY_BYTES, &v));
    assert(!calendar_render(frame, DISPLAY_GRAY_BYTES, NULL));
    assert(!calendar_render(frame, DISPLAY_BYTES, &v));
    assert(calendar_render(frame, DISPLAY_GRAY_BYTES, &v));
    for (int shade = 0; shade < 4; ++shade) {
        assert(count_shade(frame, shade, 0, 0, DISPLAY_WIDTH, DISPLAY_HEIGHT) > 100);
    }
    calendar_options_t calendar = {
        .count = 1,
        .events = {{"WWWWWWWWWWWWWWWWWWWWWWWW", "2000-05-31", false}},
    };
    // Includes September, six-row months, today's target and the largest possible labels.
    for (int i = 1; i <= 366; ++i) {
        calendar.monday_start = i % 2;
        assert(calendar_view(&v, i, &calendar));
        assert(calendar_render(frame, DISPLAY_GRAY_BYTES, &v));
        assert(!guarded[0] && !guarded[DISPLAY_GRAY_BYTES + 1]);
        for (int y = 0; y < DISPLAY_HEIGHT; ++y) {
            const uint8_t *row = frame + y * (DISPLAY_WIDTH / 4);
            assert(row[DISPLAY_WIDTH / 4 - 1] == 255);
            if (y < 140) {
                assert(row[0] == 255);
            }
        }
        assert(calendar_view(&v, i, &(calendar_options_t){0}));
        assert(calendar_render(frame, DISPLAY_GRAY_BYTES, &v));
        assert(!guarded[0] && !guarded[DISPLAY_GRAY_BYTES + 1]);
    }
}

// Report local time for each zone and instant on standard input.
static void local_times(void)
{
    char zone[48];
    long long utc;
    while (scanf("%47s %lld", zone, &utc) == 2) {
        printf("%d %d %d\n", calendar_utc_offset(utc, zone, -1), calendar_day(utc, zone), calendar_minute(utc, zone));
    }
}

int main(int argc, char **argv)
{
    (void)argv;
    if (argc > 1) {
        local_times();
        return 0;
    }
    days();
    yearly();
    midnight();
    multiple();
    markers();
    render();
    return 0;
}
