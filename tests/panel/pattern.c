#include "pattern.h"

#include <string.h>

#include "inkpanel/display.h"

_Static_assert(DISPLAY_WIDTH == 400 && DISPLAY_HEIGHT == 300, "Test card requires a 400x300 panel");

static void fill(uint8_t *frame, int x, int y, int width, int height)
{
    for (int row = y; row < y + height; ++row) {
        for (int col = x; col < x + width; ++col) {
            frame[row * DISPLAY_STRIDE + col / 8] &= ~(0x80u >> (col % 8));
        }
    }
}

static void outline(uint8_t *frame, int x, int y, int width, int height)
{
    fill(frame, x, y, width, 2);
    fill(frame, x, y + height - 2, width, 2);
    fill(frame, x, y, 2, height);
    fill(frame, x + width - 2, y, 2, height);
}

void panel_pattern(uint8_t *frame, bool moved)
{
    static const uint8_t heading[][7] = {
        {0x04, 0x0e, 0x1f, 0x04, 0x04, 0x04, 0x04}, // Up
        {0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04}, // T
        {0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e}, // O
        {0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10}, // P
    };
    memset(frame, 0xff, DISPLAY_BYTES);
    outline(frame, 6, 6, 388, 288);
    fill(frame, 24, 24, 12, 12);
    for (int glyph = 0; glyph < 4; ++glyph) {
        int x = glyph == 0 ? 140 : 145 + 30 * glyph;
        for (int row = 0; row < 7; ++row) {
            for (int col = 0; col < 5; ++col) {
                if (heading[glyph][row] & (0x10u >> col)) {
                    fill(frame, x + 5 * col, 31 + 5 * row, 5, 5);
                }
            }
        }
    }

    // Equal black and white runs, down to one pixel per stripe.
    for (int group = 0; group < 5; ++group) {
        int width = 16 >> group;
        for (int x = width / 2; x < 64; x += 2 * width) {
            fill(frame, 24 + 72 * group + x, 97, width, 88);
        }
    }

    outline(frame, 144, 217, 40, 40);
    outline(frame, 216, 217, 40, 40);
    // Deliberately unaligned to exercise both edges of a partial update.
    fill(frame, moved ? 225 : 153, 226, 22, 22);
}
