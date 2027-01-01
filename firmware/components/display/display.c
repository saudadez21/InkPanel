#include "inkpanel/display.h"

#include "panel.h"

// AUTO stays within the byte area and consecutive partial count of the test card.
#define AUTO_PARTIAL_BYTES ((96 / 8) * 22)
#define AUTO_PARTIAL_COUNT 2

// Explicit requests have wider, provisional limits. Count fast updates too.
#define MAX_SHORT_UPDATES 3
#define MAX_PARTIAL_BYTES (DISPLAY_BYTES / 4)

static uint8_t frames[2][DISPLAY_BYTES];
static uint8_t *previous;
static bool previous_gray;
static unsigned short_updates;
static void (*refresh_started)(void);
static const display_history_t *history;
static bool first_frame;

void display_init(const display_history_t *storage)
{
    history = storage;
    first_frame = true;
    previous = NULL;
    previous_gray = false;
    short_updates = 0;
}

void display_on_refresh(void (*notify)(void))
{
    refresh_started = notify;
}

static uint8_t reverse_bits(uint8_t v)
{
    v = (v >> 4) | (v << 4);
    v = ((v & 0xcc) >> 2) | ((v & 0x33) << 2);
    return ((v & 0xaa) >> 1) | ((v & 0x55) << 1);
}

static display_window_t prepare_frame(const uint8_t *frame, uint8_t *current, display_options_t options)
{
    display_window_t box = {DISPLAY_STRIDE, DISPLAY_HEIGHT, 0, 0};
    for (int i = 0; i < DISPLAY_BYTES; ++i) {
        uint8_t pixels = options.rotate_180 ? reverse_bits(frame[DISPLAY_BYTES - 1 - i]) : frame[i];
        current[i] = options.dark ? (uint8_t)~pixels : pixels;
        if (!previous || current[i] == previous[i]) {
            continue;
        }
        int x = i % DISPLAY_STRIDE;
        int y = i / DISPLAY_STRIDE;
        if (x < box.x0) {
            box.x0 = x;
        }
        if (x >= box.x1) {
            box.x1 = x + 1;
        }
        if (y < box.y0) {
            box.y0 = y;
        }
        box.y1 = y + 1;
    }
    return box;
}

static display_mode_t choose_mode(display_window_t box, display_mode_t requested)
{
    if (!previous || short_updates >= MAX_SHORT_UPDATES) {
        return DISPLAY_FULL;
    }
    if (requested == DISPLAY_FAST) {
        return DISPLAY_FAST;
    }
    int area = (box.x1 - box.x0) * (box.y1 - box.y0);
    if ((requested == DISPLAY_AUTO && short_updates < AUTO_PARTIAL_COUNT && area <= AUTO_PARTIAL_BYTES) ||
        (requested == DISPLAY_PARTIAL && area <= MAX_PARTIAL_BYTES)) {
        return DISPLAY_PARTIAL;
    }
    return DISPLAY_FULL;
}

static esp_err_t update(display_mode_t mode, uint8_t *current, display_window_t box, display_options_t options,
                        display_mode_t *applied)
{
    // Gray uses both contiguous planes, after rotation and inversion. A
    // retained match never provides a base for a monochrome partial update.
    const uint8_t *planes = mode == DISPLAY_GRAY && options.remember ? (const uint8_t *)frames : NULL;
    bool match = false;
    esp_err_t err = ESP_OK;
    if (history) {
        err = history->begin(first_frame && !options.force_full ? planes : NULL, &match);
    }
    first_frame = false;
    if (err != ESP_OK) {
        previous = NULL;
        previous_gray = false;
        short_updates = 0;
        return err;
    }
    if (match) {
        previous_gray = true;
        *applied = DISPLAY_SKIPPED;
        return ESP_OK;
    }
    if (refresh_started) {
        refresh_started();
    }
    *applied = mode == DISPLAY_GRAY ? DISPLAY_FULL : mode;
    err = panel_update(mode, mode == DISPLAY_GRAY ? frames[0] : previous, current, box);
    // Even a sleep error may follow an activation. Retry from a full frame.
    previous_gray = err == ESP_OK && mode == DISPLAY_GRAY;
    previous = err == ESP_OK && mode != DISPLAY_GRAY ? current : NULL;
    short_updates = previous && mode != DISPLAY_FULL ? short_updates + 1 : 0;
    if (history && planes && err == ESP_OK) {
        history->save(planes);
    }
    return err;
}

esp_err_t display_present(const uint8_t *frame, size_t size, display_options_t options, display_mode_t *applied)
{
    if (!frame || size != DISPLAY_BYTES || !applied || (unsigned)options.mode >= DISPLAY_SKIPPED) {
        return ESP_ERR_INVALID_ARG;
    }
    previous_gray = false;
    uint8_t *current = previous == frames[0] ? frames[1] : frames[0];
    display_window_t box = prepare_frame(frame, current, options);
    if (!options.force_full && previous && box.y1 == 0) {
        *applied = DISPLAY_SKIPPED;
        return ESP_OK;
    }

    const display_window_t screen = {0, 0, DISPLAY_STRIDE, DISPLAY_HEIGHT};
    display_mode_t mode = options.force_full ? DISPLAY_FULL : choose_mode(box, options.mode);
    return update(mode, current, mode == DISPLAY_PARTIAL ? box : screen, options, applied);
}

esp_err_t display_present_gray(const uint8_t *frame, size_t size, display_options_t options, display_mode_t *applied)
{
    if (!frame || size != DISPLAY_GRAY_BYTES || !applied || (unsigned)options.mode >= DISPLAY_SKIPPED) {
        return ESP_ERR_INVALID_ARG;
    }
    // Reuse the two mono buffers as the V2's high and low planes. Compare
    // each pair of bytes before overwriting it, without a second gray frame.
    uint8_t *high = frames[0], *low = frames[1];
    bool changed = !previous_gray;
    for (int i = 0; i < DISPLAY_BYTES; ++i) {
        uint8_t msb = 0, lsb = 0;
        for (int j = 0; j < 8; ++j) {
            uint8_t pixel = frame[2 * i + j / 4] >> (6 - 2 * (j % 4));
            msb = (msb << 1) | ((pixel >> 1) & 1);
            lsb = (lsb << 1) | (pixel & 1);
        }
        if (options.dark) {
            msb = ~msb;
            lsb = ~lsb;
        }
        int out = i;
        if (options.rotate_180) {
            out = DISPLAY_BYTES - 1 - i;
            msb = reverse_bits(msb);
            lsb = reverse_bits(lsb);
        }
        changed = changed || high[out] != msb || low[out] != lsb;
        high[out] = msb;
        low[out] = lsb;
    }
    if (!changed && !options.force_full) {
        *applied = DISPLAY_SKIPPED;
        return ESP_OK;
    }
    const display_window_t screen = {0, 0, DISPLAY_STRIDE, DISPLAY_HEIGHT};
    return update(DISPLAY_GRAY, low, screen, options, applied);
}
