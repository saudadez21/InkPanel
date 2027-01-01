#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

enum { ESP_OK = 0, ESP_FAIL = -1, ESP_PARTITION_TYPE_DATA = 1, ESP_PARTITION_SUBTYPE_DATA_UNDEFINED = 6 };

typedef struct {
    uint32_t address, size, erase_size;
    bool encrypted, readonly;
} esp_partition_t;

const esp_partition_t *esp_partition_find_first(int type, int subtype, const char *name);
int esp_partition_read(const esp_partition_t *part, size_t offset, void *dst, size_t length);
int esp_partition_write(const esp_partition_t *part, size_t offset, const void *src, size_t length);
int esp_partition_erase_range(const esp_partition_t *part, size_t offset, size_t length);
