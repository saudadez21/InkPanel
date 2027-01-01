#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

#define DISPLAY_WIDTH 400
#define DISPLAY_HEIGHT 300
#define DISPLAY_STRIDE (DISPLAY_WIDTH / 8)
#define DISPLAY_BYTES (DISPLAY_STRIDE * DISPLAY_HEIGHT)
#define DISPLAY_GRAY_BYTES (2 * DISPLAY_BYTES)

typedef enum {
    DISPLAY_AUTO,
    DISPLAY_FULL,
    DISPLAY_FAST,
    DISPLAY_PARTIAL,
    DISPLAY_SKIPPED, // Result only.
    DISPLAY_GRAY,    // Internal four-level waveform, not a refresh preference.
} display_mode_t;

typedef struct {
    display_mode_t mode;
    bool dark;
    bool rotate_180;
    bool force_full; // Ignore both RAM and retained matches for this request.
    bool remember;   // Retain only normal four-level panels, never temporary screens.
} display_options_t;

#define DISPLAY_DEFAULTS {.mode = DISPLAY_AUTO, .rotate_180 = false}

// Optional storage for a panel that keeps its image without power. Before a
// transfer, match the first eligible frame or invalidate the old record.
// A NULL candidate always requires invalidation. Save only after panel sleep.
typedef struct {
    esp_err_t (*begin)(const uint8_t *candidate, bool *matches);
    void (*save)(const uint8_t *planes);
} display_history_t;

// Call once at startup, before starting the display task.
void display_init(const display_history_t *history);

// Optional notification on the display task, only when a transfer will be attempted.
void display_on_refresh(void (*notify)(void));

// One caller at a time. Pixels are row-major, MSB first, 1 = white.
// The input is never modified. On success, applied reports the actual
// waveform or DISPLAY_SKIPPED. After an error the next frame is a full refresh.
esp_err_t display_present(const uint8_t *frame, size_t size, display_options_t options, display_mode_t *applied);

// Packed two-bit pixels, MSB first, from black (0) to white (3).
// Four levels require a full refresh, even if the mono preference is fast or partial.
esp_err_t display_present_gray(const uint8_t *frame, size_t size, display_options_t options, display_mode_t *applied);

// Read on the display task. Excludes reset/waveform waits and survives a skipped frame.
// Returns -1 if no BUSY interval was measured for the last physical refresh.
int display_last_busy_ms(void);
