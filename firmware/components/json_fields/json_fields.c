#include "inkpanel/json_fields.h"

#include <string.h>

static const char *space(const char *p)
{
    return p + strspn(p, " \t\r\n");
}

int parse_hex(const char *p, int digits)
{
    if (!p || digits < 1 || digits > 4) {
        return -1;
    }
    int code = 0;
    for (int i = 0; i < digits; ++i) {
        char c = p[i];
        if (c >= '0' && c <= '9') {
            code = code * 16 + c - '0';
        } else if ((c >= 'A' && c <= 'F') || (c >= 'a' && c <= 'f')) {
            code = code * 16 + (c | 32) - 'a' + 10;
        } else {
            return -1;
        }
    }
    return code;
}

// Reject invalid UTF-8 and embedded NULs before cJSON turns strings into C strings.
static const char *string_end(const char *p)
{
    while (*p != '"') {
        unsigned char c = (unsigned char)*p++;
        if (c < 32) {
            return NULL;
        }
        if (c == '\\') {
            if (*p && strchr("\"\\/bfnrt", *p)) {
                ++p;
                continue;
            }
            if (*p++ != 'u') {
                return NULL;
            }
            int u = parse_hex(p, 4);
            if (u <= 0 || (u >= 0xdc00 && u <= 0xdfff)) {
                return NULL;
            }
            p += 4;
            if (u >= 0xd800 && u <= 0xdbff) {
                int low = !strncmp(p, "\\u", 2) ? parse_hex(p + 2, 4) : -1;
                if (low < 0xdc00 || low > 0xdfff) {
                    return NULL;
                }
                p += 6;
            }
        } else if (c >= 128) {
            unsigned char next = (unsigned char)*p;
            if (c < 0xc2 || c > 0xf4 || (c == 0xe0 && next < 0xa0) || (c == 0xed && next >= 0xa0) ||
                (c == 0xf0 && next < 0x90) || (c == 0xf4 && next >= 0x90)) {
                return NULL;
            }
            int remaining = c < 0xe0 ? 1 : c < 0xf0 ? 2 : 3;
            while (remaining--) {
                if (((unsigned char)*p++ & 0xc0) != 0x80) {
                    return NULL;
                }
            }
        }
    }
    return p + 1;
}

static const char *digits(const char *p)
{
    return p + strspn(p, "0123456789");
}

static const char *scalar_end(const char *p)
{
    if (*p == '"') {
        return string_end(p + 1);
    }
    if (!strncmp(p, "true", 4)) {
        return p + 4;
    }
    if (!strncmp(p, "false", 5)) {
        return p + 5;
    }
    if (*p == '-') {
        ++p;
    }
    const char *end = *p == '0' ? p + 1 : digits(p);
    if (end == p) {
        return NULL;
    }
    if (*end == '.') {
        p = end + 1;
        end = digits(p);
        if (end == p) {
            return NULL;
        }
    }
    if (*end == 'e' || *end == 'E') {
        p = end + 1;
        if (*p == '+' || *p == '-') {
            ++p;
        }
        end = digits(p);
        if (end == p) {
            return NULL;
        }
    }
    return end;
}

typedef enum { FLAT, PATCH, PROFILE, SCHEDULE } fields_t;
static const char *object_end(const char *p, fields_t fields);

// Bound arrays before cJSON allocates its tree. List objects contain only scalars.
static const char *list_end(const char *p, bool objects, int limit)
{
    p = space(p + 1);
    if (*p == ']') {
        return p + 1;
    }
    for (int i = 0; i < limit; ++i) {
        p = objects ? object_end(p, FLAT) : scalar_end(p);
        if (!p) {
            return NULL;
        }
        p = space(p);
        if (*p == ']') {
            return p + 1;
        }
        if (*p++ != ',') {
            return NULL;
        }
        p = space(p);
    }
    return NULL;
}

static const char *object_end(const char *p, fields_t fields)
{
    if (!p || *p++ != '{') {
        return NULL;
    }
    p = space(p);
    if (*p == '}') {
        return p + 1;
    }
    const char *keys[JSON_FIELDS_LIMIT];
    size_t count = 0;
    for (;;) {
        if (*p++ != '"' || count == sizeof(keys) / sizeof(keys[0])) {
            return NULL;
        }
        const char *key = p;
        while (*p != '"') {
            if ((unsigned char)*p < 32 || (unsigned char)*p > 126 || *p == '\\') {
                return NULL;
            }
            ++p;
        }
        for (size_t i = 0; i < count; ++i) {
            // Include the final quote to distinguish a prefix from a duplicate.
            if (!strncmp(keys[i], key, (size_t)(p - key) + 1)) {
                return NULL;
            }
        }
        keys[count++] = key;
        p = space(p + 1);
        if (*p++ != ':') {
            return NULL;
        }
        p = space(p);
        bool root = fields == PATCH || fields == PROFILE;
        if (root && !strncmp(key, "schedule\"", sizeof("schedule"))) {
            p = object_end(p, SCHEDULE);
        } else if (*p == '[' && root && !strncmp(key, "calendarEvents\"", sizeof("calendarEvents"))) {
            p = list_end(p, true, JSON_EVENTS_LIMIT);
        } else if (*p == '[' && fields == SCHEDULE && !strncmp(key, "entries\"", sizeof("entries"))) {
            p = list_end(p, true, JSON_ENTRIES_LIMIT);
        } else if (*p == '[' && fields == SCHEDULE && !strncmp(key, "rotation\"", sizeof("rotation"))) {
            p = list_end(p, false, JSON_ROTATION_LIMIT);
        } else if (*p == '[' && fields == PROFILE && !strncmp(key, "imageIds\"", sizeof("imageIds"))) {
            p = list_end(p, false, JSON_FIELDS_LIMIT);
        } else {
            p = scalar_end(p);
        }
        if (!p) {
            return NULL;
        }
        p = space(p);
        if (*p == '}') {
            return p + 1;
        }
        if (*p++ != ',') {
            return NULL;
        }
        p = space(p);
    }
}

const char *patch_end(const char *p)
{
    return object_end(p, PATCH);
}

static bool valid(const char *json, fields_t fields)
{
    if (!json || strlen(json) > JSON_FIELDS_MAX) {
        return false;
    }
    const char *end = object_end(space(json), fields);
    return end && !*space(end);
}

bool json_fields_valid(const char *json)
{
    return valid(json, PATCH);
}

bool json_profile_valid(const char *json)
{
    return valid(json, PROFILE);
}
