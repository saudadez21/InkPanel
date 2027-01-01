#pragma once

#include <stdbool.h>
#include <stdint.h>

// Draw a full white-background test card. Only the lower marker moves.
void panel_pattern(uint8_t *frame, bool moved);
