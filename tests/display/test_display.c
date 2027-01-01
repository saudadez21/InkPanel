#undef NDEBUG
#include <assert.h>
#include <string.h>

#include "inkpanel/display.h"
#include "panel.h"
#include "pattern.h"

static uint8_t frame[DISPLAY_BYTES];
static uint8_t visible[DISPLAY_BYTES];
static uint8_t gray[DISPLAY_GRAY_BYTES], high[DISPLAY_BYTES];
static display_window_t window;
static display_mode_t sent;
static int calls, notifications;
static bool had_previous;
static int timeout_call;

// Keep the actual physical bytes in the mock so either plane can cause a miss.
static uint8_t retained[DISPLAY_GRAY_BYTES];
static bool valid, fail_invalidation, lose_save;
static int begins, saves, transfer;

static esp_err_t begin(const uint8_t *candidate, bool *matches)
{
    ++begins;
    *matches = valid && candidate && !memcmp(candidate, retained, sizeof(retained));
    if (!*matches) {
        if (fail_invalidation) {
            return ESP_FAIL;
        }
        valid = false;
        transfer = calls + 1;
    }
    return ESP_OK;
}

static void save(const uint8_t *planes)
{
    assert(!valid && calls == transfer && calls != timeout_call && sent == DISPLAY_GRAY);
    assert(!memcmp(planes, high, sizeof(high)) && !memcmp(planes + DISPLAY_BYTES, visible, sizeof(visible)));
    ++saves;
    if (!lose_save) {
        memcpy(retained, planes, sizeof(retained));
        valid = true;
    }
}

static const display_history_t mock_history = {.begin = begin, .save = save};

static void on_refresh(void)
{
    assert(!valid && calls == notifications);
    ++notifications;
}

esp_err_t panel_update(display_mode_t mode, const uint8_t *previous, const uint8_t *current, display_window_t region)
{
    calls++;
    assert(calls == notifications);
    sent = mode;
    window = region;
    had_previous = previous != NULL;
    if (mode == DISPLAY_GRAY) {
        assert(previous && current);
        memcpy(high, previous, sizeof(high));
    } else if (previous) {
        assert(memcmp(previous, visible, sizeof(visible)) == 0);
    }
    if (mode != DISPLAY_PARTIAL) {
        assert(region.x0 == 0 && region.y0 == 0 && region.x1 == DISPLAY_STRIDE && region.y1 == DISPLAY_HEIGHT);
    }
    if (calls == timeout_call) {
        return ESP_ERR_TIMEOUT;
    }
    memcpy(visible, current, sizeof(visible));
    return ESP_OK;
}

static void expect(display_options_t options, display_mode_t expected)
{
    int before = calls;
    display_mode_t applied;
    assert(display_present(frame, sizeof(frame), options, &applied) == ESP_OK);
    assert(applied == expected);
    assert(calls == notifications);
    if (expected == DISPLAY_SKIPPED) {
        assert(calls == before);
    } else {
        assert(calls == before + 1 && sent == expected);
    }
}

static void transforms(void)
{
    display_options_t options = {.mode = DISPLAY_PARTIAL};
    memset(frame, 0xff, sizeof(frame));
    frame[0] = 0x7f;
    frame[DISPLAY_BYTES - 1] = 0xf3;
    expect(options, DISPLAY_FULL);
    assert(!had_previous && memcmp(frame, visible, sizeof(frame)) == 0);

    options.mode = DISPLAY_FULL;
    expect(options, DISPLAY_SKIPPED);
    options.dark = true;
    expect(options, DISPLAY_FULL);
    assert(visible[0] == 0x80 && visible[1] == 0 && visible[DISPLAY_BYTES - 1] == 0x0c);
    options.rotate_180 = true;
    expect(options, DISPLAY_FULL);
    assert(visible[0] == 0x30 && visible[DISPLAY_BYTES - 1] == 0x01);
    options.dark = false;
    expect(options, DISPLAY_FULL);
    assert(visible[0] == 0xcf && visible[DISPLAY_BYTES - 1] == 0xfe);
    assert(frame[0] == 0x7f && frame[DISPLAY_BYTES - 1] == 0xf3);
}

static void partial_window_and_budget(void)
{
    display_options_t options = {.mode = DISPLAY_PARTIAL, .rotate_180 = true};
    frame[3 * DISPLAY_STRIDE + 4] ^= 0x80;
    frame[12 * DISPLAY_STRIDE + 11] ^= 0x01;
    expect(options, DISPLAY_PARTIAL);
    assert(had_previous);
    // Rotated physical window in bytes and rows, with exclusive end coordinates.
    assert(window.x0 == 38 && window.x1 == 46 && window.y0 == 287 && window.y1 == 297);
    assert(visible[296 * DISPLAY_STRIDE + 45] == 0xfe && visible[287 * DISPLAY_STRIDE + 38] == 0x7f);
    expect(options, DISPLAY_SKIPPED);
    frame[0] ^= 1;
    expect(options, DISPLAY_PARTIAL);
    assert(window.x0 == 49 && window.x1 == 50 && window.y0 == 299 && window.y1 == 300);
    frame[0] ^= 1;
    expect((display_options_t){.mode = DISPLAY_FAST, .rotate_180 = true}, DISPLAY_FAST);
    frame[0] ^= 1;
    expect(options, DISPLAY_FULL);
}

static void area_and_recovery(void)
{
    display_options_t options = {.mode = DISPLAY_PARTIAL};
    memset(frame, 0xff, sizeof(frame));
    expect((display_options_t){.mode = DISPLAY_FULL}, DISPLAY_FULL);
    // Two changed bytes span exactly one quarter of the frame, then slightly more.
    frame[0] ^= 1;
    frame[149 * DISPLAY_STRIDE + 24] ^= 1;
    expect(options, DISPLAY_PARTIAL);
    frame[0] ^= 1;
    frame[149 * DISPLAY_STRIDE + 25] ^= 1;
    expect(options, DISPLAY_FULL);
    memset(frame, 0, sizeof(frame));
    expect((display_options_t){.mode = DISPLAY_FAST}, DISPLAY_FAST);

    display_mode_t applied;
    frame[10] ^= 1;
    timeout_call = calls + 1;
    int before = calls;
    assert(display_present(frame, sizeof(frame), options, &applied) == ESP_ERR_TIMEOUT);
    assert(calls == before + 1 && sent == DISPLAY_PARTIAL);
    timeout_call = 0;
    expect(options, DISPLAY_FULL);
    assert(!had_previous);
    expect(options, DISPLAY_SKIPPED);
}

static void test_card(void)
{
    display_options_t options = DISPLAY_DEFAULTS;
    panel_pattern(frame, false);
    expect(options, DISPLAY_FULL);
    assert(memcmp(frame, visible, sizeof(frame)) == 0);
    expect(options, DISPLAY_SKIPPED);
    uint8_t before[DISPLAY_BYTES];
    memcpy(before, visible, sizeof(before));
    panel_pattern(frame, true);
    expect(options, DISPLAY_PARTIAL);
    assert(window.x0 == 19 && window.x1 == 31 && window.y0 == 226 && window.y1 == 248);
    int changed = 0;
    for (int i = 0; i < DISPLAY_BYTES; ++i) {
        for (uint8_t bits = before[i] ^ visible[i]; bits; bits &= bits - 1) {
            ++changed;
        }
    }
    assert(changed == 2 * 22 * 22);
    expect(options, DISPLAY_SKIPPED);
    panel_pattern(frame, false);
    expect(options, DISPLAY_PARTIAL);
    panel_pattern(frame, true);
    expect(options, DISPLAY_FULL);
    // A window one byte wider than the test card must fall back to full.
    panel_pattern(frame, false);
    frame[226 * DISPLAY_STRIDE + 18] ^= 1;
    expect(options, DISPLAY_FULL);
}

static void check_gray(display_options_t options)
{
    int before = calls;
    display_mode_t applied;
    assert(display_present_gray(gray, sizeof(gray), options, &applied) == ESP_OK);
    assert(calls == before + 1 && sent == DISPLAY_GRAY && applied == DISPLAY_FULL);
    for (int p = 0; p < DISPLAY_WIDTH * DISPLAY_HEIGHT; ++p) {
        int src = options.rotate_180 ? DISPLAY_WIDTH * DISPLAY_HEIGHT - 1 - p : p;
        int value = (gray[src / 4] >> (6 - 2 * (src % 4))) & 3;
        int mask = 0x80 >> (p % 8);
        int physical = ((high[p / 8] & mask) ? 2 : 0) + ((visible[p / 8] & mask) ? 1 : 0);
        assert(physical == (options.dark ? 3 - value : value));
    }
    options.force_full = false;
    assert(display_present_gray(gray, sizeof(gray), options, &applied) == ESP_OK);
    assert(applied == DISPLAY_SKIPPED && calls == before + 1 && calls == notifications);
}

static void four_levels(void)
{
    display_mode_t applied;
    display_options_t options = {.mode = DISPLAY_PARTIAL};
    // Black, dark gray, light gray, white, repeated twice. On the V2,
    // current (0x24) carries the low bits and previous (0x26) the high bits.
    gray[0] = gray[1] = 0x1b;
    check_gray(options);
    assert(visible[0] == 0x55 && high[0] == 0x33);
    options.dark = true;
    check_gray(options);
    assert(visible[0] == 0xaa && high[0] == 0xcc);
    options.dark = false;

    for (int i = 0; i < DISPLAY_GRAY_BYTES; ++i) {
        gray[i] = (uint8_t)(37 * i + 5);
    }
    check_gray(options);
    gray[0] ^= 1; // A one-pixel change to either bit plane requires the full waveform.
    check_gray(options);
    gray[DISPLAY_GRAY_BYTES - 1] ^= 2;
    check_gray(options);
    options.dark = true;
    check_gray(options);
    options.rotate_180 = true;
    check_gray(options);
    options.dark = false;
    timeout_call = calls + 1;
    assert(display_present_gray(gray, sizeof(gray), options, &applied) == ESP_ERR_TIMEOUT);
    timeout_call = 0;
    check_gray(options);

    // Neither gray plane alone is a valid previous mono image.
    memcpy(frame, visible, sizeof(frame));
    expect((display_options_t){.mode = DISPLAY_FAST}, DISPLAY_FULL);
    assert(!had_previous);
    check_gray(options);
}

static void retained_frames(void)
{
    display_options_t panel = {.remember = true, .rotate_180 = true, .dark = true};
    display_mode_t applied;
    memset(gray, 0, sizeof(gray));
    gray[0] = 0x1b;
    display_init(&mock_history);
    check_gray(panel);
    assert(valid && saves == 1 && begins == 1);
    int before = calls;
    for (int i = 0; i < 2; ++i) {
        display_init(&mock_history);
        for (int j = 0; j < 2; ++j) {
            assert(display_present_gray(gray, sizeof(gray), panel, &applied) == ESP_OK);
            assert(applied == DISPLAY_SKIPPED && calls == before && notifications == before);
        }
        assert(valid && saves == 1 && begins == i + 2);
    }

    // A retained match cannot serve as the previous image for a partial update.
    memcpy(frame, visible, sizeof(frame));
    frame[1] ^= 1;
    expect((display_options_t){.mode = DISPLAY_PARTIAL}, DISPLAY_FULL);
    assert(!had_previous && !valid);
    display_init(&mock_history);
    check_gray(panel);
    for (int bit = 1; bit <= 2; ++bit) {
        display_init(&mock_history);
        gray[DISPLAY_GRAY_BYTES - 1] ^= bit;
        check_gray(panel);
    }
    display_init(&mock_history);
    panel.rotate_180 = false;
    check_gray(panel);
    display_init(&mock_history);
    panel.dark = false;
    check_gray(panel);
    panel.force_full = true;
    check_gray(panel); // Bypass RAM.
    display_init(&mock_history);
    check_gray(panel); // Bypass storage.
    panel.force_full = false;
    assert(valid);

    // A push identical to the retained image must still invalidate it on boot.
    display_init(&mock_history);
    check_gray((display_options_t)DISPLAY_DEFAULTS);
    assert(!valid);
    display_init(&mock_history);
    check_gray(panel);
    display_init(&mock_history);
    expect((display_options_t){.mode = DISPLAY_FULL}, DISPLAY_FULL); // Setup QR.
    assert(!valid);
    display_init(&mock_history);
    check_gray(panel);

    // Fail closed before a transfer. A BUSY timeout leaves neither frame trusted.
    display_init(&mock_history);
    before = calls;
    gray[0] ^= 1;
    fail_invalidation = true;
    assert(display_present_gray(gray, sizeof(gray), panel, &applied) == ESP_FAIL);
    assert(valid && calls == before && notifications == before);
    fail_invalidation = false;
    timeout_call = calls + 1;
    assert(display_present_gray(gray, sizeof(gray), panel, &applied) == ESP_ERR_TIMEOUT);
    assert(!valid && calls == timeout_call);
    timeout_call = 0;
    display_init(&mock_history);
    gray[0] ^= 1;
    check_gray(panel);

    // Power loss after activation but before committing the new record.
    lose_save = true;
    gray[1] ^= 1;
    check_gray(panel);
    assert(!valid);
    lose_save = false;
    display_init(&mock_history);
    gray[1] ^= 1;
    check_gray(panel);
    assert(valid);
}

int main(void)
{
    display_on_refresh(on_refresh);
    display_mode_t applied;
    display_options_t defaults = DISPLAY_DEFAULTS;
    assert(display_present(NULL, sizeof(frame), defaults, &applied) == ESP_ERR_INVALID_ARG);
    assert(display_present(frame, sizeof(frame) - 1, defaults, &applied) == ESP_ERR_INVALID_ARG);
    assert(display_present(frame, sizeof(frame), defaults, NULL) == ESP_ERR_INVALID_ARG);
    assert(display_present_gray(NULL, sizeof(gray), defaults, &applied) == ESP_ERR_INVALID_ARG);
    assert(display_present_gray(gray, DISPLAY_BYTES, defaults, &applied) == ESP_ERR_INVALID_ARG);
    assert(display_present_gray(gray, sizeof(gray), defaults, NULL) == ESP_ERR_INVALID_ARG);
    assert(calls == 0);
    transforms();
    partial_window_and_budget();
    area_and_recovery();
    test_card();
    four_levels();
    retained_frames();
    return 0;
}
