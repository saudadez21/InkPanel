#pragma once

#include "inkpanel/display.h"

// Physical RAM coordinates, half-open. X is in bytes, Y is in rows.
typedef struct {
    int x0, y0, x1, y1;
} display_window_t;

// In DISPLAY_GRAY both planes describe the new frame: previous carries
// the high bits (0x26) and current the low bits (0x24).
esp_err_t panel_update(display_mode_t mode, const uint8_t *previous, const uint8_t *current, display_window_t window);
