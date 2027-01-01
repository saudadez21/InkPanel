#include <assert.h>
#include <string.h>

#include "esp_partition.h"
#include "inkpanel/image_store.h"

enum { BANK = 32768, SLOT = 2 * BANK, STORAGE = IMAGE_SLOT_COUNT * SLOT };
static esp_partition_t partition = {.address = 0x380000, .size = 0x80000, .erase_size = 4096};
static uint8_t flash[0x80000], old[IMAGE_BYTES], next[IMAGE_BYTES], output[IMAGE_BYTES];
static uint8_t checkpoint[SLOT];
static size_t operations, cut_at, partial;
static bool fail_read, flip_pixel;

const esp_partition_t *esp_partition_find_first(int type, int subtype, const char *name)
{
    assert(type == ESP_PARTITION_TYPE_DATA && subtype == ESP_PARTITION_SUBTYPE_DATA_UNDEFINED);
    assert(!strcmp(name, "userdata"));
    return &partition;
}

int esp_partition_read(const esp_partition_t *part, size_t offset, void *dst, size_t length)
{
    assert(part == &partition && offset + length <= STORAGE);
    if (fail_read) {
        return ESP_FAIL;
    }
    memcpy(dst, flash + offset, length);
    return ESP_OK;
}

static int modify(const esp_partition_t *part, size_t offset, const uint8_t *src, size_t length)
{
    assert(part == &partition && offset + length <= STORAGE && !part->readonly);
    bool cut = ++operations == cut_at;
    if (cut && partial < length) {
        length = partial;
    }
    if (!src) {
        memset(flash + offset, 0xff, length);
    } else {
        for (size_t i = 0; i < length; ++i) {
            flash[offset + i] &= src[i];
        }
        if (length == IMAGE_BYTES && flip_pixel) {
            flash[offset + length - 1] ^= 1;
        }
    }
    return cut ? ESP_FAIL : ESP_OK;
}

int esp_partition_write(const esp_partition_t *part, size_t offset, const void *src, size_t length)
{
    return modify(part, offset, src, length);
}

int esp_partition_erase_range(const esp_partition_t *part, size_t offset, size_t length)
{
    assert(offset % part->erase_size == 0 && length % part->erase_size == 0);
    return modify(part, offset, NULL, length);
}

static void check_frame(uint8_t slot, uint32_t id, const uint8_t *expected)
{
    assert(!image_store_read(slot, id, output));
    assert(!memcmp(output, expected, IMAGE_BYTES));
    assert(!strcmp(image_store_status(slot, id), "ready"));
}

// Simulate a power cut at each flash operation, before, during and after programming.
static void power_cuts(uint8_t slot, uint32_t active)
{
    uint32_t id;
    uint8_t *base = flash + (slot - 1) * SLOT;
    memcpy(checkpoint, base, sizeof(checkpoint));
    operations = 0;
    assert(!image_store_write(slot, active, next, &id));
    size_t count = operations;
    const size_t cuts[] = {0, 1, 4, 7, 10, 4096, 8888, IMAGE_BYTES - 1, SIZE_MAX};
    for (size_t op = 1; op <= count; ++op) {
        for (size_t i = 0; i < sizeof(cuts) / sizeof(cuts[0]); ++i) {
            memcpy(base, checkpoint, sizeof(checkpoint));
            operations = 0;
            cut_at = op;
            partial = cuts[i];
            id = 0;
            assert(image_store_write(slot, active, next, &id));
            assert(id == 0 && operations == op);
            cut_at = 0;
            if (active) {
                check_frame(slot, active, old);
            } else {
                assert(!strcmp(image_store_status(slot, 0), "empty"));
                assert(!strcmp(image_store_read(slot, 0, output), "image_missing"));
            }
            assert(!image_store_write(slot, active, next, &id));
            check_frame(slot, id, next);
        }
    }
    memcpy(base, checkpoint, sizeof(checkpoint));
}

static void check_isolation(void)
{
    memset(flash, 0xff, STORAGE);
    uint32_t id = 0;
    const uint8_t invalid[] = {0, IMAGE_SLOT_COUNT + 1, UINT8_MAX};
    size_t before = operations;
    for (size_t i = 0; i < sizeof(invalid); ++i) {
        uint8_t slot = invalid[i];
        assert(!strcmp(image_store_status(slot, 0), "incompatible"));
        assert(image_store_read(slot, 1, output));
        assert(image_store_write(slot, 0, old, &id));
        assert(image_store_can_clear(slot));
        assert(image_store_clear(slot));
    }
    assert(operations == before);
    for (uint8_t slot = 1; slot <= IMAGE_SLOT_COUNT; ++slot) {
        memset(old, slot, IMAGE_BYTES);
        assert(!strcmp(image_store_status(slot, 0), "empty"));
        assert(!image_store_write(slot, 0, next, &id) && id == 1);
        assert(!image_store_write(slot, 1, old, &id) && id == 2);
    }
    // Simulate interrupted replacements with every other slot occupied.
    for (uint8_t slot = 1; slot <= IMAGE_SLOT_COUNT; ++slot) {
        memset(old, slot, IMAGE_BYTES);
        power_cuts(slot, 2);
    }
    // A foreign format in one slot must not block reads or deletion elsewhere.
    flash[SLOT + 6] = 1;
    assert(!strcmp(image_store_can_clear(2), "image_incompatible"));
    assert(!image_store_clear(3));
    assert(flash[SLOT + 6] == 1);
    flash[SLOT + 6] = 2;
    assert(!strcmp(image_store_status(3, 0), "empty"));
    for (uint8_t slot = 1; slot <= IMAGE_SLOT_COUNT; ++slot) {
        if (slot != 3) {
            memset(old, slot, IMAGE_BYTES);
            check_frame(slot, 2, old);
            check_frame(slot, 1, next);
        }
    }
    // Wrap from the last odd generation to the other bank.
    assert(!image_store_write(4, INT32_MAX - 1, old, &id) && id == INT32_MAX);
    assert(!image_store_write(4, id, next, &id) && id == 2);
    check_frame(4, INT32_MAX, old);
    check_frame(4, id, next);
    for (size_t i = STORAGE; i < sizeof(flash); ++i) {
        assert(flash[i] == 0xa5);
    }
}

int main(void)
{
    memset(flash, 0xff, sizeof(flash));
    memset(old, 0x13, sizeof(old));
    memset(next, 0x82, sizeof(next));
    assert(image_crc32((const uint8_t *)"123456789", 9) == 0xcbf43926);
    assert(!strcmp(image_store_status(1, 0), "empty"));
    assert(!strcmp(image_store_status(1, 1), "corrupt"));
    assert(!strcmp(image_store_read(1, 1, NULL), "image_missing"));
    uint32_t id = 0;
    fail_read = true;
    assert(!strcmp(image_store_status(1, 0), "io"));
    assert(!strcmp(image_store_can_clear(1), "image_io"));
    assert(!strcmp(image_store_clear(1), "image_io") && !operations);
    assert(!strcmp(image_store_write(1, 0, next, &id), "image_io"));
    fail_read = false;
    partition.size = BANK;
    assert(!strcmp(image_store_write(1, 0, next, &id), "image_full"));
    partition.size = sizeof(flash);
    flash[900] = 0;
    assert(!strcmp(image_store_status(1, 0), "incompatible"));
    assert(!strcmp(image_store_can_clear(1), "image_incompatible"));
    assert(!strcmp(image_store_clear(1), "image_incompatible"));
    assert(!strcmp(image_store_write(1, 0, next, &id), "image_incompatible"));
    assert(flash[900] == 0 && !operations);
    flash[900] = 0xff;
    flash[0] = 0xfb;
    assert(!strcmp(image_store_write(1, 0, next, &id), "image_incompatible"));
    assert(flash[0] == 0xfb && !operations);
    flash[0] = 0xff;

    // A 32 KiB bank could overlap either half of an older 16 KiB pair.
    // Reject even one old bank anywhere inside the new slot before any erase.
    const uint8_t older[] = {'I', 'N', 'K', 'I', 'M', 'G', 1, 0xfe};
    for (size_t base = 0; base < SLOT; base += BANK / 2) {
        memcpy(flash + base, older, sizeof(older));
        memcpy(flash + base + BANK / 2 - sizeof(older), older, sizeof(older));
        assert(!strcmp(image_store_status(1, 0), "incompatible"));
        assert(!strcmp(image_store_write(1, 0, next, &id), "image_incompatible"));
        assert(!strcmp(image_store_clear(1), "image_incompatible") && !operations);
        memset(flash, 0xff, SLOT);
    }

    power_cuts(1, 0);
    assert(!image_store_write(1, 0, next, &id) && id == 1);
    assert(!image_store_write(1, 1, old, &id) && id == 2);
    // Even a complete uncommitted write must not displace the NVS-selected generation.
    check_frame(1, 1, next);
    check_frame(1, 2, old);
    power_cuts(1, 2);
    flip_pixel = true;
    assert(!strcmp(image_store_write(1, 2, next, &id), "image_corrupt") && id == 2);
    flip_pixel = false;
    check_frame(1, 2, old);
    assert(!image_store_write(1, 2, next, &id) && id == 3);
    check_frame(1, 3, next);
    assert(!strcmp(image_store_read(1, 1, NULL), "image_corrupt"));
    flash[8] ^= 1;
    assert(!strcmp(image_store_read(1, 3, NULL), "image_corrupt"));
    flash[8] ^= 1;
    flash[BANK + 6] = 1;
    assert(!strcmp(image_store_write(1, 3, old, &id), "image_incompatible"));
    assert(!strcmp(image_store_can_clear(1), "image_incompatible"));
    assert(!strcmp(image_store_clear(1), "image_incompatible") && flash[BANK + 6] == 1);
    flash[BANK + 6] = 2;
    partition.readonly = true;
    assert(!strcmp(image_store_can_clear(1), "image_io"));
    assert(!strcmp(image_store_clear(1), "image_io"));
    partition.readonly = false;
    check_frame(1, 3, next);

    flash[SLOT] = 0x36;
    flash[sizeof(flash) - 1] = 0x42;
    memcpy(checkpoint, flash, sizeof(checkpoint));
    const size_t cuts[] = {0, 1, 7, 12044, BANK - 4, BANK, BANK + 1, SLOT - 7, SLOT - 1, SLOT};
    for (size_t i = 0; i < sizeof(cuts) / sizeof(cuts[0]); ++i) {
        memcpy(flash, checkpoint, sizeof(checkpoint));
        cut_at = operations + 1;
        partial = cuts[i];
        assert(!strcmp(image_store_clear(1), "image_io"));
        cut_at = 0;
        assert(!image_store_can_clear(1));
        assert(!image_store_clear(1));
    }
    for (size_t i = 0; i < SLOT; ++i) {
        assert(flash[i] == 0xff);
    }
    assert(flash[SLOT] == 0x36 && flash[sizeof(flash) - 1] == 0x42);
    assert(!strcmp(image_store_status(1, 0), "empty"));
    memset(flash + SLOT, 0xa5, sizeof(flash) - SLOT);
    assert(!strcmp(image_store_status(1, 0), "empty"));
    assert(!image_store_write(1, 0, next, &id) && id == 1);
    assert(!image_store_clear(1));
    for (size_t i = SLOT; i < sizeof(flash); ++i) {
        assert(flash[i] == 0xa5);
    }
    check_isolation();
    return 0;
}
