#pragma once

#include <stddef.h>
#include <stdint.h>

// One upright 400x300 image, four pixels per byte, MSB first. Black is 0, white is 3.
#define IMAGE_BYTES 30000
#define IMAGE_SLOT_COUNT 4
#define IMAGE_SLOT_MASK ((1u << IMAGE_SLOT_COUNT) - 1)

uint32_t image_crc32(const uint8_t *data, size_t length);

// Slots are numbered from 1. The settings service commits each slot's verified
// generation to NVS. A generation of zero means that slot is empty.
const char *image_store_status(uint8_t slot, uint32_t id);
const char *image_store_write(uint8_t slot, uint32_t current_id, const uint8_t *frame, uint32_t *new_id);
// A NULL output checks integrity without allocating another frame.
const char *image_store_read(uint8_t slot, uint32_t id, uint8_t *frame);
// Explicit deletion erases both banks of the selected slot.
const char *image_store_can_clear(uint8_t slot);
const char *image_store_clear(uint8_t slot);
