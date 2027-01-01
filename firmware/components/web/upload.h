#pragma once

#include <inttypes.h>
#include <stdio.h>
#include <string.h>

#include "inkpanel/image_store.h"
#include "inkpanel/json_fields.h"

// The body contains the UTF-8 settings patch followed by one upright frame.
// The caller reserves one extra byte so the JSON can be terminated in place.
static inline uint8_t *unpack_upload(char *body, size_t size, const char *checksum)
{
    if (size <= IMAGE_BYTES || size > IMAGE_BYTES + JSON_FIELDS_MAX) {
        return NULL;
    }
    size_t patch = size - IMAGE_BYTES;
    char expected[9];
    snprintf(expected, sizeof(expected), "%08" PRIx32, image_crc32((const uint8_t *)body, size));
    if (strcmp(checksum, expected) || memchr(body, 0, patch)) {
        return NULL;
    }
    memmove(body + patch + 1, body + patch, IMAGE_BYTES);
    body[patch] = 0;
    return (uint8_t *)body + patch + 1;
}
