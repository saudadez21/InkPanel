#include "inkpanel/dashboard.h"

#include <stdio.h>
#include <string.h>

#include "inkpanel/gray.h"

typedef struct {
    int code;
    const char *label;
    const sprite_t *large[2], *small[2]; // Night, day.
} condition_t;

#include "generated/weather.inc"

enum { MARGIN = 16, COLUMN = 180, EDGE = 384 };

static const condition_t *condition(int code)
{
    for (size_t i = 0; i < sizeof(conditions) / sizeof(*conditions); ++i) {
        if (conditions[i].code == code)
            return &conditions[i];
    }
    return &conditions[0]; // Unknown
}

// Two small lines, or false if the text has no break that fits.
static bool two_lines(uint8_t *frame, int x, int y, const char *text, int room)
{
    char first[64];
    int at = gray_break(&font_name_small, text, room);
    if (!at)
        return false;
    snprintf(first, sizeof(first), "%.*s", at, text);
    gray_label(frame, x, y, first, &font_name_small, BLACK, LEFT);
    gray_label(frame, x, y + 17, text + at + 1, &font_name_small, BLACK, LEFT);
    return true;
}

static void location(uint8_t *frame, const char *city)
{
    const int room = EDGE - COLUMN;
    if (!city || !*city)
        city = "--";
    if (gray_width(&font_title, city) <= room) {
        gray_label(frame, COLUMN, 36, city, &font_title, BLACK, LEFT);
    } else if (gray_width(&font_name, city) <= room) {
        gray_label(frame, COLUMN, 36, city, &font_name, BLACK, LEFT);
    } else if (!two_lines(frame, COLUMN, 22, city, room)) {
        char title[68];
        gray_fit(title, sizeof(title), &font_name_small, city, room);
        gray_label(frame, COLUMN, 36, title, &font_name_small, BLACK, LEFT);
    }
}

static void reading(uint8_t *frame, int tenths, char unit)
{
    static const struct {
        const face_t *font;
        int height;
    } sizes[] = {{&font_hero, 72}, {&font_hero_medium, 54}, {&font_hero_small, 44}};
    char text[16];
    unsigned value = tenths < 0 ? 0u - (unsigned)tenths : (unsigned)tenths;
    int length = snprintf(text, sizeof(text), "%s%u", tenths < 0 ? "-" : "", value / 10);
    // Choose by length first, so that the size does not jump between -11 and -12.
    int size = length < 3 ? 0 : length < 4 ? 1 : 2;
    // Leave 26 pixels for the tenths and 5 pixels on either side.
    while (size < 2 && gray_ink(sizes[size].font, text) > COLUMN - MARGIN - 36) {
        ++size;
    }
    gray_label(frame, MARGIN, 88, text, sizes[size].font, BLACK, LEFT);
    int x = MARGIN + gray_ink(sizes[size].font, text) + 5;
    snprintf(text, sizeof(text), DEGREE "%.1s", (char[]){unit, 0});
    gray_text(frame, x, 100 - sizes[size].height, text, &font_strong, BLACK, LEFT);
    snprintf(text, sizeof(text), ".%u", value % 10);
    gray_text(frame, x, 88, text, &font_count_small, BLACK, LEFT);
}

static int extreme(uint8_t *frame, int x, int y, int value, const sprite_t *arrow)
{
    char text[16];
    snprintf(text, sizeof(text), "%d" DEGREE, value);
    gray_sprite(frame, x - 1, y - 12, arrow);
    gray_text(frame, x + 14, y, text, &font_data, BLACK, LEFT);
    return x + 14 + gray_width(&font_data, text) + 14;
}

static void current(uint8_t *frame, const forecast_t *data)
{
    const condition_t *now = condition(data->wmo);
    reading(frame, data->current_tenths, data->unit);
    int y = 136;
    if (gray_width(&font_name, now->label) <= 152) {
        gray_label(frame, MARGIN, 114, now->label, &font_name, BLACK, LEFT);
    } else {
        two_lines(frame, MARGIN, 108, now->label, 152);
        y = 145;
    }
    int x = extreme(frame, MARGIN, y, data->high, &up);
    extreme(frame, x, y, data->low, &down);
    const sprite_t *symbol = now->large[data->day];
    gray_sprite(frame, 0, 195, &trees);
    gray_sprite(frame, 86, 148, symbol);
    if (symbol == &large_sun || symbol == &large_partly)
        gray_sprite(frame, 40, 176, &flock);
    else if (symbol == &large_moon || symbol == &large_mooncloud)
        gray_sprite(frame, 13, 159, &stars);
}

static void forecast_row(uint8_t *frame, int y, const hour_t *hour)
{
    char text[16];
    int base = y + 6;
    const char *time = hour->time ? hour->time : "--";
    const char *half = strchr(time, ' ');
    if (half) {
        // Whole hours leave out the minutes and stand closer to the edge.
        int right = COLUMN + (strchr(time, ':') ? 42 : 19);
        snprintf(text, sizeof(text), "%.*s", (int)(half - time), time);
        gray_text(frame, right, base, text, &font_data, BLACK, RIGHT);
        gray_text(frame, right + 3, base, half + 1, &font_small, BLACK, LEFT);
    } else {
        gray_text(frame, COLUMN, base, time, &font_data, BLACK, LEFT);
    }
    gray_sprite(frame, 245, y - 16, condition(hour->wmo)->small[hour->day]);
    snprintf(text, sizeof(text), "%d", hour->temp);
    gray_text(frame, 318, base, text, &font_strong, BLACK, RIGHT);
    gray_text(frame, 318, base, DEGREE, &font_strong, BLACK, LEFT);
    int rain = hour->rain_pct;
    bool known = rain >= 0 && rain <= 100;
    gray_sprite(frame, 337, y - 8, drops[known ? (rain + 24) / 25 : 0]);
    snprintf(text, sizeof(text), "%d%%", rain);
    const face_t *font = known && rain >= 50 ? &font_small_strong : &font_small;
    gray_label(frame, EDGE, base, known ? text : DASH, font, BLACK, RIGHT);
}

bool dashboard_render(uint8_t *frame, size_t size, const forecast_t *data)
{
    if (!frame || size != DISPLAY_GRAY_BYTES || !data)
        return false;
    memset(frame, 0xff, size);
    current(frame, data);
    location(frame, data->city);
    gray_label(frame, COLUMN, 57, data->date ? data->date : "--", &font_small, BLACK, LEFT);
    gray_label(frame, EDGE, 57, data->updated ? data->updated : "--", &font_small, BLACK, RIGHT);
    gray_rect(frame, COLUMN, 66, EDGE - COLUMN, 1, BLACK);
    for (int i = 0; i < FORECAST_HOURS; ++i) {
        int y = 89 + 44 * i;
        if (i)
            gray_rect(frame, COLUMN, y - 22, EDGE - COLUMN, 2, LIGHT);
        forecast_row(frame, y, &data->hours[i]);
    }
    return true;
}
