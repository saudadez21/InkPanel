#undef NDEBUG
#include <assert.h>
#include <string.h>

#include "display_history.h"
#include "nvs.h"

typedef struct {
    uint8_t app_elf_sha256[32];
} esp_app_desc_t;
static esp_app_desc_t build;
#define esp_app_get_description() (&build)
#define ESP_LOGW(...) ((void)0)
#include "../../firmware/main/display_history.c"

static bool exists, valid, pending, opened;
static uint64_t value, staged;
static int commits;
static enum { OK, READ, ERASE, SET, COMMIT } fault;

esp_err_t nvs_open(const char *name, int mode, nvs_handle_t *handle)
{
    assert(!opened && !strcmp(name, "display"));
    if (!exists && mode == NVS_READONLY) {
        return ESP_ERR_NVS_NOT_FOUND;
    }
    *handle = mode;
    opened = exists = true;
    return ESP_OK;
}

void nvs_close(nvs_handle_t handle)
{
    (void)handle;
    assert(opened);
    opened = false;
}

esp_err_t nvs_get_u64(nvs_handle_t handle, const char *key, uint64_t *out)
{
    assert(opened && handle == NVS_READONLY && !strcmp(key, FRAME_KEY));
    if (fault == READ) {
        return ESP_ERR_NVS_TYPE_MISMATCH;
    }
    *out = value;
    return valid ? ESP_OK : ESP_ERR_NVS_NOT_FOUND;
}

esp_err_t nvs_set_u64(nvs_handle_t handle, const char *key, uint64_t data)
{
    assert(opened && handle == NVS_READWRITE && !strcmp(key, FRAME_KEY));
    pending = true;
    staged = data;
    return fault == SET ? ESP_FAIL : ESP_OK;
}

esp_err_t nvs_erase_key(nvs_handle_t handle, const char *key)
{
    assert(opened && handle == NVS_READWRITE && !strcmp(key, FRAME_KEY));
    pending = false;
    return fault == ERASE ? ESP_FAIL : ESP_OK;
}

esp_err_t nvs_commit(nvs_handle_t handle)
{
    assert(opened && handle == NVS_READWRITE);
    if (fault == COMMIT) {
        return ESP_FAIL;
    }
    ++commits;
    valid = pending;
    value = staged;
    return ESP_OK;
}

int main(void)
{
    static uint8_t planes[DISPLAY_GRAY_BYTES];
    bool match;
    assert(display_history.begin(planes, &match) == ESP_OK && !match && !exists);
    display_history.save(planes);
    assert(valid && !opened && commits == 1);
    assert(display_history.begin(planes, &match) == ESP_OK && match && commits == 1);
    build.app_elf_sha256[31]++;
    assert(display_history.begin(planes, &match) == ESP_OK && !match && !valid && commits == 2);
    display_history.save(planes);
    planes[DISPLAY_GRAY_BYTES - 1]++;
    assert(display_history.begin(planes, &match) == ESP_OK && !match && !valid);
    display_history.save(planes);
    fault = ERASE;
    assert(display_history.begin(NULL, &match) == ESP_FAIL && !match && valid && !opened);
    fault = COMMIT;
    assert(display_history.begin(NULL, &match) == ESP_FAIL && !match && valid && !opened);
    fault = READ;
    assert(display_history.begin(planes, &match) == ESP_OK && !match && !valid);
    fault = SET;
    display_history.save(planes);
    assert(!valid && !opened);
    fault = COMMIT;
    display_history.save(planes);
    assert(!valid && !opened);
    fault = OK;
    assert(display_history.begin(planes, &match) == ESP_OK && !match && !opened);
    return 0;
}
