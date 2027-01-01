#include "profile.h"

#include <stdlib.h>
#include <string.h>

#include "bootloader_random.h"
#include "esp_random.h"
#include "inkpanel/json_fields.h"
#include "nvs.h"

#define NAMESPACE "inkpanel"
#define PROFILE "profile"

static void generate_password(panel_config_t *cfg, const uint8_t random[12])
{
    // 32 symbols, excluding easily confused characters.
    static const char alphabet[] = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    const size_t length = sizeof(cfg->ap_password) - 1;
    for (size_t i = 0; i < length; ++i) {
        cfg->ap_password[i] = alphabet[random[i] & 31];
    }
    cfg->ap_password[length] = 0;
}

esp_err_t config_save(const panel_config_t *cfg)
{
    if (!profile_valid(cfg)) {
        return ESP_ERR_INVALID_ARG;
    }
    char *text = profile_write(cfg);
    if (!text) {
        return ESP_ERR_NO_MEM;
    }
    if (strlen(text) > JSON_FIELDS_MAX) {
        free(text);
        return ESP_ERR_INVALID_ARG;
    }
    nvs_handle_t nvs;
    esp_err_t err = nvs_open(NAMESPACE, NVS_READWRITE, &nvs);
    if (err == ESP_OK) {
        err = nvs_set_str(nvs, PROFILE, text);
        if (err == ESP_OK) {
            err = nvs_commit(nvs);
        }
        nvs_close(nvs);
    }
    free(text);
    return err;
}

esp_err_t config_purge(void)
{
    // NVS only marks a replaced record as erased. Its text, including any Wi-Fi
    // password, stays readable in flash until the page is recycled.
    nvs_handle_t nvs;
    esp_err_t err = nvs_open(NAMESPACE, NVS_READWRITE, &nvs);
    if (err == ESP_OK) {
        err = nvs_purge_all(nvs);
        if (err == ESP_OK) {
            err = nvs_commit(nvs);
        }
        nvs_close(nvs);
    }
    return err;
}

static esp_err_t read_profile(nvs_handle_t nvs, panel_config_t *out)
{
    size_t length = 0;
    esp_err_t err = nvs_get_str(nvs, PROFILE, NULL, &length);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        // An interrupted first save can leave an empty namespace.
        size_t used = 0;
        err = nvs_get_used_entry_count(nvs, &used);
        if (err != ESP_OK) {
            return err;
        }
        return used ? ESP_ERR_INVALID_VERSION : ESP_ERR_NOT_FOUND;
    }
    if (err != ESP_OK) {
        return err == ESP_ERR_NVS_TYPE_MISMATCH ? ESP_ERR_INVALID_VERSION : err;
    }
    if (length > JSON_FIELDS_MAX + 1) {
        return ESP_ERR_INVALID_VERSION;
    }
    if (length < 2) {
        return ESP_ERR_INVALID_RESPONSE;
    }
    char *text = malloc(length);
    if (!text) {
        return ESP_ERR_NO_MEM;
    }
    size_t size = length;
    err = nvs_get_str(nvs, PROFILE, text, &size);
    if (err == ESP_OK) {
        bool terminated = size == length && memchr(text, 0, length) == text + length - 1;
        err = terminated ? profile_read(out, text) : ESP_ERR_INVALID_RESPONSE;
    }
    free(text);
    return err;
}

esp_err_t config_load(panel_config_t *out)
{
    if (!out) {
        return ESP_ERR_INVALID_ARG;
    }
    nvs_handle_t nvs;
    esp_err_t err = nvs_open(NAMESPACE, NVS_READONLY, &nvs);
    if (err != ESP_OK) {
        return err == ESP_ERR_NVS_NOT_FOUND ? ESP_ERR_NOT_FOUND : err;
    }
    err = read_profile(nvs, out);
    nvs_close(nvs);
    return err;
}

esp_err_t config_reset(panel_config_t *out, bool clear_pending, const uint8_t random[12])
{
    if (!out || !random) {
        return ESP_ERR_INVALID_ARG;
    }
    panel_config_t fresh;
    config_defaults(&fresh);
    fresh.clear_pending = clear_pending ? IMAGE_SLOT_MASK : 0;
    generate_password(&fresh, random);
    esp_err_t err = config_save(&fresh);
    if (err == ESP_OK) {
        *out = fresh;
    }
    return err;
}

esp_err_t config_provision(panel_config_t *out)
{
    // No active radio to supply entropy yet.
    uint8_t random[12];
    bootloader_random_enable();
    esp_fill_random(random, sizeof(random));
    bootloader_random_disable();
    return config_reset(out, false, random);
}

esp_err_t config_recover(void)
{
    // Re-read before replacing the single damaged record. Never erase a partition.
    panel_config_t check;
    if (config_load(&check) != ESP_ERR_INVALID_RESPONSE) {
        return ESP_ERR_INVALID_STATE;
    }
    esp_err_t err = config_provision(&check);
    if (err == ESP_OK) {
        err = config_purge();
    }
    return err == ESP_OK ? config_load(&check) : err;
}
