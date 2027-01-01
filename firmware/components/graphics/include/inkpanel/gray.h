#pragma once

#include "inkpanel/graphics.h"

// Spacing is in sixteenths of a pixel.
typedef struct {
    uint16_t offset, advance;
    uint8_t width, height;
    int8_t left, top; // From the pen on the baseline to the mask, in pixels.
    int8_t shift;     // How far the mask was moved for sharp stems.
    uint8_t first, second;
} letter_t;

typedef struct {
    const letter_t *letters;
    const int8_t *kern; // One row for each kind of first letter, one column for each second.
    uint8_t first, last, seconds;
    const uint8_t *masks[4];
} face_t;

typedef struct {
    const uint8_t *pixels;
    int width, height;
} sprite_t;

enum { BLACK, DARK, LIGHT, WHITE };

// Serif figures and names, then sans serif data. The number faces only have the signs they need.
extern const face_t font_hero, font_hero_medium, font_hero_small, font_count, font_count_small;
extern const face_t font_title, font_name, font_name_small, font_year;
extern const face_t font_data, font_strong, font_small, font_small_strong;
#define DEGREE "\x7f" // In font_data and font_strong.
#define DASH "\x7f"   // In font_small.

void gray_rect(uint8_t *frame, int x, int y, int width, int height, int color);
void gray_sprite(uint8_t *frame, int x, int y, const sprite_t *sprite);

// Text stands on the baseline y. Its spacing meets x, so that figures keep their columns.
int gray_width(const face_t *font, const char *text);
void gray_text(uint8_t *frame, int x, int y, const char *text, const face_t *font, int color, align_t align);
// The same with the ink itself at x, for the edges of the layout.
int gray_ink(const face_t *font, const char *text);
void gray_label(uint8_t *frame, int x, int y, const char *text, const face_t *font, int color, align_t align);

// Find the space that gives the most even two lines, or return zero if they do not fit.
int gray_break(const face_t *font, const char *text, int room);
// Copy the text, ending it with "..." if it is too long.
void gray_fit(char *out, size_t size, const face_t *font, const char *text, int room);
