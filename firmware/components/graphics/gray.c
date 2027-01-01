#include "inkpanel/gray.h"

#include <stdio.h>
#include <string.h>

#include "generated/type.inc"

static void pixel(uint8_t *frame, int x, int y, int color)
{
    if ((unsigned)x >= DISPLAY_WIDTH || (unsigned)y >= DISPLAY_HEIGHT) {
        return;
    }
    uint8_t *b = &frame[(y * DISPLAY_WIDTH + x) / 4];
    int shift = 6 - 2 * (x % 4);
    *b = (uint8_t)((*b & ~(3 << shift)) | (color << shift));
}

void gray_rect(uint8_t *frame, int x, int y, int width, int height, int color)
{
    for (int j = 0; j < height; ++j) {
        for (int i = 0; i < width; ++i) {
            pixel(frame, x + i, y + j, color);
        }
    }
}

void gray_sprite(uint8_t *frame, int x, int y, const sprite_t *sprite)
{
    for (int j = 0; j < sprite->height; ++j) {
        const uint8_t *row = sprite->pixels + j * sprite->width / 4;
        for (int i = 0; i < sprite->width; ++i) {
            int shade = (row[i / 4] >> (6 - 2 * (i % 4))) & 3;
            if (shade != WHITE)
                pixel(frame, x + i, y + j, shade);
        }
    }
}

typedef struct {
    int width;       // Sixteenths of a pixel.
    int left, right; // Edges of the ink from the pen's start, in pixels.
} line_t;

// Measure a line and, with a frame, draw it. The pen keeps its fraction, and a letter
// that was moved for sharp stems takes the nearest place that keeps the spacing even.
static line_t line(uint8_t *frame, int x, int y, const char *text, const face_t *font, int color)
{
    line_t result = {0, DISPLAY_WIDTH, 0};
    const letter_t *last = NULL;
    for (; *text; ++text) {
        unsigned char c = (unsigned char)*text;
        const letter_t *g = &font->letters[c >= font->first && c <= font->last ? c - font->first : 0];
        if (last)
            result.width += font->kern[last->first * font->seconds + g->second];
        int left = ((result.width - g->shift + 8) >> 4) + g->left;
        result.width += g->advance;
        last = g;
        if (!g->width)
            continue;
        if (left < result.left)
            result.left = left;
        if (left + g->width > result.right)
            result.right = left + g->width;
        for (int j = 0; frame && j < g->height; ++j) {
            const uint8_t *row = font->masks[color] + g->offset + j * ((g->width + 3) / 4);
            for (int i = 0; i < g->width; ++i) {
                int a = (row[i / 4] >> (6 - 2 * (i % 4))) & 3;
                if (a)
                    pixel(frame, x + left + i, y + g->top + j, color == WHITE ? a : WHITE - a);
            }
        }
    }
    return result;
}

int gray_width(const face_t *font, const char *text)
{
    return (line(NULL, 0, 0, text, font, BLACK).width + 15) >> 4;
}

void gray_text(uint8_t *frame, int x, int y, const char *text, const face_t *font, int color, align_t align)
{
    int width = line(NULL, 0, 0, text, font, color).width;
    x -= align == LEFT ? 0 : align == CENTER ? (width + 15) >> 5 : (width + 7) >> 4;
    line(frame, x, y, text, font, color);
}

int gray_ink(const face_t *font, const char *text)
{
    line_t ink = line(NULL, 0, 0, text, font, BLACK);
    return ink.right - ink.left;
}

void gray_label(uint8_t *frame, int x, int y, const char *text, const face_t *font, int color, align_t align)
{
    line_t ink = line(NULL, 0, 0, text, font, color);
    x -= align == LEFT ? ink.left : align == CENTER ? (ink.left + ink.right) / 2 : ink.right;
    line(frame, x, y, text, font, color);
}

int gray_break(const face_t *font, const char *text, int room)
{
    char first[64];
    int best = 0;
    for (int i = 1; text[i] && i < (int)sizeof(first); ++i) {
        if (text[i] != ' ')
            continue;
        snprintf(first, sizeof(first), "%.*s", i, text);
        int a = gray_width(font, first), b = gray_width(font, text + i + 1);
        int longer = a > b ? a : b;
        if (longer <= room) {
            best = i;
            room = longer - 1; // Take only more even lines from here.
        }
    }
    return best;
}

void gray_fit(char *out, size_t size, const face_t *font, const char *text, int room)
{
    snprintf(out, size, "%s", text);
    size_t n = strlen(out);
    if (n + 4 > size)
        n = size - 4;
    while (n && gray_width(font, out) > room) {
        do {
            --n;
        } while (n && (out[n - 1] == ' ' || out[n - 1] == ','));
        memcpy(out + n, "...", 4);
    }
}
