#include "display_history.h"

#include "esp_app_desc.h"
#include "esp_log.h"
#include "inkpanel/image_store.h"
#include "nvs.h"

// Keep this optional record separate from the user's settings. A missing
// key means the physical screen is unknown, including after a power cut.
#define HISTORY_NAMESPACE "display"
#define FRAME_KEY "gray_v1"

static uint64_t fingerprint(const uint8_t *planes)
{
    const esp_app_desc_t *app = esp_app_get_description();
    uint32_t build = image_crc32(app->app_elf_sha256, sizeof(app->app_elf_sha256));
    return ((uint64_t)build << 32) | image_crc32(planes, DISPLAY_GRAY_BYTES);
}

static esp_err_t begin(const uint8_t *candidate, bool *matches)
{
    *matches = false;
    nvs_handle_t handle;
    esp_err_t err = nvs_open(HISTORY_NAMESPACE, NVS_READONLY, &handle);
    if (err == ESP_ERR_NVS_NOT_FOUND) {
        return ESP_OK;
    }
    if (err == ESP_OK) {
        uint64_t saved;
        err = nvs_get_u64(handle, FRAME_KEY, &saved);
        nvs_close(handle);
        if (err == ESP_ERR_NVS_NOT_FOUND) {
            return ESP_OK;
        }
        if (err == ESP_OK && candidate && saved == fingerprint(candidate)) {
            *matches = true;
            return ESP_OK;
        }
    }

    // Also discard wrong-type or unreadable records. If invalidation fails,
    // do not touch the panel and leave a stale match for the next boot.
    err = nvs_open(HISTORY_NAMESPACE, NVS_READWRITE, &handle);
    if (err == ESP_OK) {
        err = nvs_erase_key(handle, FRAME_KEY);
        if (err == ESP_OK || err == ESP_ERR_NVS_NOT_FOUND) {
            err = nvs_commit(handle);
        }
        nvs_close(handle);
    }
    return err;
}

static void save(const uint8_t *planes)
{
    nvs_handle_t handle;
    esp_err_t err = nvs_open(HISTORY_NAMESPACE, NVS_READWRITE, &handle);
    if (err == ESP_OK) {
        err = nvs_set_u64(handle, FRAME_KEY, fingerprint(planes));
        if (err == ESP_OK) {
            err = nvs_commit(handle);
        }
        nvs_close(handle);
    }
    // The panel already succeeded. A missing record only costs a later refresh.
    if (err != ESP_OK) {
        ESP_LOGW("display", "Could not retain frame (%s)", esp_err_to_name(err));
    }
}

const display_history_t display_history = {.begin = begin, .save = save};
