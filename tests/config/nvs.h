#pragma once

#include <stddef.h>
#include <stdint.h>

#include "esp_err.h"

typedef int nvs_handle_t;

#define NVS_READONLY 0
#define NVS_READWRITE 1
#define ESP_ERR_NVS_TYPE_MISMATCH 0x1103
#define ESP_ERR_NVS_NOT_FOUND 0x1102
#define ESP_ERR_NVS_INVALID_LENGTH 0x110c

esp_err_t nvs_open(const char *name, int mode, nvs_handle_t *nvs);
void nvs_close(nvs_handle_t nvs);
esp_err_t nvs_get_str(nvs_handle_t nvs, const char *key, char *out, size_t *length);
esp_err_t nvs_get_used_entry_count(nvs_handle_t nvs, size_t *used);
esp_err_t nvs_set_str(nvs_handle_t nvs, const char *key, const char *text);
esp_err_t nvs_get_u64(nvs_handle_t nvs, const char *key, uint64_t *out);
esp_err_t nvs_set_u64(nvs_handle_t nvs, const char *key, uint64_t value);
esp_err_t nvs_erase_key(nvs_handle_t nvs, const char *key);
esp_err_t nvs_purge_all(nvs_handle_t nvs);
esp_err_t nvs_commit(nvs_handle_t nvs);
