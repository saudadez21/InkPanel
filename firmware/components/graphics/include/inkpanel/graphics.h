#pragma once

#include "inkpanel/display.h"

typedef enum { LEFT, CENTER, RIGHT } align_t;

// Display coordinates are in pixels. Black clears a bit on the white canvas.
void gfx_rect(uint8_t *frame, int x, int y, int width, int height);
int gfx_width(const char *text, int height, int gap);
void gfx_text(uint8_t *frame, int x, int y, const char *text, int height, int gap, align_t align, bool black);
