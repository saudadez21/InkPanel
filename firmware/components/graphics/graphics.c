#include "inkpanel/graphics.h"

typedef struct {
    uint32_t offset;
    uint16_t width;
    uint8_t height;
    uint8_t advance;
} mask_t;

#include "generated/art.inc"

static void gfx_pixel(uint8_t *frame, int x, int y, bool black)
{
    if ((unsigned)x >= DISPLAY_WIDTH || (unsigned)y >= DISPLAY_HEIGHT) {
        return;
    }
    uint8_t *cell = frame + y * DISPLAY_STRIDE + x / 8;
    uint8_t bit = 0x80u >> (x % 8);
    *cell = black ? (*cell & ~bit) : (*cell | bit);
}

void gfx_rect(uint8_t *frame, int x, int y, int width, int height)
{
    for (int row = 0; row < height; ++row) {
        for (int col = 0; col < width; ++col) {
            gfx_pixel(frame, x + col, y + row, true);
        }
    }
}

static const mask_t *glyph(unsigned char code, int height)
{
    size_t face = 0;
    while (face + 1 < sizeof(heights) && heights[face] != height)
        ++face;
    const mask_t *g = &letters[face][code >= 32 && code < 127 ? code - 32 : '?' - 32];
    return g->advance ? g : &letters[face]['?' - 32];
}

int gfx_width(const char *text, int height, int gap)
{
    int width = 0;
    for (; *text; ++text) {
        width += glyph(*text, height)->advance + (text[1] ? gap : 0);
    }
    return width;
}

void gfx_text(uint8_t *frame, int x, int y, const char *text, int height, int gap, align_t align, bool black)
{
    int width = gfx_width(text, height, gap);
    x -= align == RIGHT ? width : align == CENTER ? width / 2 : 0;
    for (; *text; ++text) {
        const mask_t *g = glyph(*text, height);
        for (int row = 0; row < g->height; ++row) {
            const uint8_t *src = pixels + g->offset + row * ((g->width + 7) / 8);
            for (int col = 0; col < g->width; ++col) {
                if (!(src[col / 8] & (0x80u >> (col % 8)))) {
                    gfx_pixel(frame, x + col, y + row, black);
                }
            }
        }
        x += g->advance + gap;
    }
}
