#define _CRT_SECURE_NO_WARNINGS
#undef NDEBUG
#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "calendar_sample.h"
#include "generated/alpine.inc"
#include "panel.h"
#include "samples.h"

static uint8_t guarded[DISPLAY_GRAY_BYTES + 2 * DISPLAY_STRIDE];
static uint8_t *const frame = guarded + DISPLAY_STRIDE;
static uint8_t visible[DISPLAY_GRAY_BYTES];

// Keep the last physical frame when display_present skips an identical image.
esp_err_t panel_update(display_mode_t mode, const uint8_t *previous, const uint8_t *current, display_window_t window)
{
    (void)window;
    assert(mode == DISPLAY_GRAY);
    for (size_t i = 0; i < DISPLAY_GRAY_BYTES; ++i) {
        unsigned byte = 0;
        for (int j = 0; j < 4; ++j) {
            int bit = 7 - 4 * (i % 2) - j;
            byte = byte * 4 + 2 * ((previous[i / 2] >> bit) & 1) + ((current[i / 2] >> bit) & 1);
        }
        visible[i] = (uint8_t)byte;
    }
    return ESP_OK;
}

static void render(const forecast_t *data)
{
    memset(guarded, 0xa5, sizeof(guarded));
    assert(dashboard_render(frame, DISPLAY_GRAY_BYTES, data));
    for (int i = 0; i < DISPLAY_STRIDE; ++i) {
        assert(guarded[i] == 0xa5 && frame[DISPLAY_GRAY_BYTES + i] == 0xa5);
    }
    assert(memcmp(frame, frame + 1, DISPLAY_GRAY_BYTES - 1) != 0);
}

static void save(const char *dir, const char *name, bool dark)
{
    display_options_t options = {.mode = DISPLAY_FULL, .dark = dark, .rotate_180 = false};
    display_mode_t applied;
    int size = DISPLAY_GRAY_BYTES;
    assert(display_present_gray(frame, size, options, &applied) == ESP_OK);
    for (int i = 0; i < size; ++i) {
        assert((frame[i] ^ visible[i]) == (dark ? 0xff : 0));
    }

    char path[4096];
    int n = snprintf(path, sizeof(path), "%s/%s.bin", dir, name);
    assert(n > 0 && (size_t)n < sizeof(path));
    FILE *file = fopen(path, "wb");
    if (!file || fwrite(visible, 1, size, file) != (size_t)size || fclose(file)) {
        perror(path);
        exit(EXIT_FAILURE);
    }
}

static void save_themes(const char *dir, const char *panel)
{
    char name[48];
    snprintf(name, sizeof(name), "%s-light", panel);
    save(dir, name, false);
    snprintf(name, sizeof(name), "%s-dark", panel);
    save(dir, name, true);
}

static void check_weather(void)
{
    forecast_t data = sample_forecast();
    assert(!dashboard_render(NULL, DISPLAY_GRAY_BYTES, &data));
    assert(!dashboard_render(frame, DISPLAY_GRAY_BYTES, NULL));
    assert(!dashboard_render(frame, DISPLAY_BYTES, &data));
    assert(!dashboard_render(frame, DISPLAY_GRAY_BYTES + 1, &data));
    for (int code = -1; code <= 100; ++code) {
        for (int day = 0; day < 2; ++day) {
            data.day = day;
            data.wmo = code;
            data.hours[0].wmo = code;
            data.hours[0].day = day;
            render(&data);
        }
    }
    data.hours[1].rain_pct = -1;
    render(&data);
    memcpy(visible, frame, sizeof(visible));
    data.hours[1].rain_pct = 0;
    render(&data);
    // Missing precipitation is distinct from 0%, only in the second row.
    size_t start = 113 * DISPLAY_WIDTH / 4, end = 155 * DISPLAY_WIDTH / 4;
    assert(!memcmp(frame, visible, start));
    assert(memcmp(frame + start, visible + start, end - start));
    assert(!memcmp(frame + end, visible + end, sizeof(visible) - end));

    // A missing time must render dashes, even in a font subset that starts with digits.
    data.updated = NULL;
    data.hours[0].time = NULL;
    render(&data);
    memcpy(visible, frame, sizeof(visible));
    data.updated = "00";
    data.hours[0].time = "00";
    render(&data);
    start = 67 * DISPLAY_WIDTH / 4;
    assert(memcmp(frame, visible, start));
    assert(memcmp(frame + start, visible + start, 44 * DISPLAY_WIDTH / 4));
}

int main(int argc, char **argv)
{
    if (argc != 2) {
        fprintf(stderr, "Usage: preview OUTPUT_DIRECTORY\n");
        return EXIT_FAILURE;
    }
    check_weather();
    const char *dir = argv[1];
    forecast_t sample = sample_forecast();
    render(&sample);
    save_themes(dir, "weather");

    sample.city = "Inkstone Landing, Cloud County";
    sample.date = "2026-12-31";
    sample.updated = "11:57 PM";
    sample.current_tenths = -1478;
    sample.wmo = 81;
    sample.unit = 'F';
    sample.high = -98;
    sample.low = -151;
    sample.hours[0] = (hour_t){"12:00 AM", -148, 71, false, 100};
    sample.hours[1] = (hour_t){"3:00 AM", -99, 95, false, -1};
    sample.hours[2] = (hour_t){"10:00 AM", -100, 0, true, 0};
    sample.hours[3] = (hour_t){"1:00 PM", 0, 2, true, 10};
    sample.hours[4] = (hour_t){"10:00 PM", 10, 0, false, 100};
    render(&sample);
    save(dir, "weather-limits", false);
    sample = sample_forecast();
    sample.current_tenths = 127;
    sample.wmo = 63;
    sample.high = 15;
    sample.low = 6;
    render(&sample);
    save(dir, "weather-rain", false);
    sample.current_tenths = 25;
    sample.wmo = 0;
    sample.day = false;
    sample.high = 8;
    sample.low = -1;
    render(&sample);
    save(dir, "weather-night", false);
    sample.day = true;
    sample.current_tenths = 1111;
    sample.unit = 'F';
    sample.high = 121;
    sample.low = 98;
    sample.wmo = 0;
    for (int i = 0; i < FORECAST_HOURS; ++i) {
        sample.hours[i].temp = 112 + i;
    }
    render(&sample);
    save(dir, "weather-hot", false);
    sample.current_tenths = 2080;
    sample.hours[0].time = "23:00";
    render(&sample);
    save(dir, "weather-wide", false);

    _Static_assert(sizeof(alpine) == DISPLAY_GRAY_BYTES, "Built-in image size");
    memcpy(frame, alpine, sizeof(alpine));
    save_themes(dir, "alpine");

    assert(calendar_sample(frame));
    save_themes(dir, "calendar");
    calendar_view_t month;
    const int monday = calendar_day(1797872400, "America/New_York");
    calendar_options_t calendar = {0};
    assert(calendar_view(&month, monday, &calendar));
    assert(calendar_render(frame, DISPLAY_GRAY_BYTES, &month));
    save(dir, "calendar-month", false);
    calendar.count = 1;
    calendar.events[0] = (calendar_event_t){.title = "Winter break", .date = "2026-12-25"};
    assert(calendar_view(&month, monday, &calendar));
    assert(calendar_render(frame, DISPLAY_GRAY_BYTES, &month));
    save(dir, "calendar-break", false);
    calendar.events[1] = (calendar_event_t){.title = "Alex's birthday", .date = "2008-12-13", .yearly = true};
    calendar.events[2] = (calendar_event_t){.title = "Math exam", .date = "2026-12-23"};
    calendar.events[3] = (calendar_event_t){.title = "Last class", .date = "2026-12-23"};
    calendar.events[4] = (calendar_event_t){.title = "New Year's Eve", .date = "2026-12-31", .yearly = true};
    calendar.events[5] = (calendar_event_t){.title = "School starts", .date = "2027-01-04"};
    calendar.count = 6;
    assert(calendar_view(&month, monday, &calendar));
    assert(calendar_render(frame, DISPLAY_GRAY_BYTES, &month));
    save(dir, "calendar-multi", false);
    calendar.monday_start = true;
    assert(calendar_view(&month, monday, &calendar));
    assert(calendar_render(frame, DISPLAY_GRAY_BYTES, &month));
    save(dir, "calendar-monday", false);
    assert(calendar_view(&month, monday + 2, &calendar));
    assert(calendar_render(frame, DISPLAY_GRAY_BYTES, &month));
    save(dir, "calendar-today", false);
    calendar.count = 1;
    calendar.events[0] = (calendar_event_t){.title = "Anniversary", .date = "2082-09-30"};
    assert(calendar_view(&month, calendar_day(1829952000, "UTC"), &calendar)); // 2027-12-28
    assert(month.remaining == 20000);
    assert(calendar_render(frame, DISPLAY_GRAY_BYTES, &month));
    save(dir, "calendar-distant", false);
    return EXIT_SUCCESS;
}
