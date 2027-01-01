#pragma once

#include <stdbool.h>

#define JSON_FIELDS_MAX 3072
#define JSON_FIELDS_LIMIT 32
#define JSON_EVENTS_LIMIT 8
#define JSON_ENTRIES_LIMIT 8
#define JSON_ROTATION_LIMIT 7

// Parse one to four hex digits. Return -1 on invalid or truncated input.
int parse_hex(const char *p, int digits);

// Starting at '{', return the position after the object, or NULL on error.
const char *patch_end(const char *p);

// Unique ASCII keys. Only calendarEvents and schedule may contain nested values.
bool json_fields_valid(const char *json);

// Stored profiles also carry a private array of image generation IDs.
bool json_profile_valid(const char *json);
