#include "inkpanel/image_store.h"

#include <stdbool.h>
#include <string.h>

#include "crc32.h"
#include "esp_partition.h"

enum { SECTOR = 4096, BANK = 8 * SECTOR, SLOT = 2 * BANK, PIXELS = 32 };

// Each bank has a versioned ownership mark in its first and last sectors.
// The complemented version byte keeps a newer format distinct from a torn mark.
static const uint8_t mark[] = {'I', 'N', 'K', 'I', 'M', 'G', 2, 0xfd};
typedef struct {
    uint32_t id;
    uint16_t width, height;
    uint32_t length, pixels_crc, header_crc;
} header_t;

_Static_assert(sizeof(header_t) == 20 && sizeof(mark) + sizeof(header_t) <= PIXELS, "Check image header layout");
_Static_assert(PIXELS + IMAGE_BYTES <= BANK - sizeof(mark) && IMAGE_BYTES == 400 * 300 / 4, "Check frame size");

static const char *open_store(uint8_t slot, const esp_partition_t **out)
{
    if (!slot || slot > IMAGE_SLOT_COUNT) {
        return "image_incompatible";
    }
    const esp_partition_t *part =
        esp_partition_find_first(ESP_PARTITION_TYPE_DATA, ESP_PARTITION_SUBTYPE_DATA_UNDEFINED, "userdata");
    if (!part) {
        return "image_io";
    }
    if (part->size < IMAGE_SLOT_COUNT * SLOT) {
        return "image_full";
    }
    if (part->address != 0x380000 || part->size != 0x80000 || part->erase_size != SECTOR || part->encrypted) {
        return "image_incompatible";
    }
    *out = part;
    return NULL;
}

static const char *check_blank(const esp_partition_t *part, size_t offset, size_t size)
{
    uint8_t block[512];
    while (size) {
        size_t n = size < sizeof(block) ? size : sizeof(block);
        if (esp_partition_read(part, offset, block, n) != ESP_OK) {
            return "image_io";
        }
        for (size_t i = 0; i < n; ++i) {
            if (block[i] != 0xff) {
                return "image_incompatible";
            }
        }
        offset += n;
        size -= n;
    }
    return NULL;
}

enum { HEAD = 1, TAIL = 2 };

// A power cut during a sector erase or program can leave part of a mark erased.
// At least one intact mark must remain before we can reclaim any nonempty bank.
static const char *probe(const esp_partition_t *part, size_t base, unsigned *owners)
{
    uint8_t head[sizeof(mark)], tail[sizeof(mark)];
    if (esp_partition_read(part, base, head, sizeof(head)) != ESP_OK ||
        esp_partition_read(part, base + BANK - sizeof(tail), tail, sizeof(tail)) != ESP_OK) {
        return "image_io";
    }
    for (size_t i = 0; i < sizeof(mark); ++i) {
        if ((head[i] & tail[i] & mark[i]) != mark[i]) {
            return "image_incompatible";
        }
    }
    *owners = (memcmp(head, mark, sizeof(mark)) ? 0 : HEAD) | (memcmp(tail, mark, sizeof(mark)) ? 0 : TAIL);
    if (*owners) {
        return NULL;
    }
    // The first write can leave a prefix; an interrupted clear can leave
    // only a suffix of the final mark. All other bytes must be blank.
    size_t prefix = 0;
    while (prefix < sizeof(mark) && head[prefix] == mark[prefix]) {
        ++prefix;
    }
    size_t suffix = 0;
    while (!prefix && suffix < sizeof(mark) && tail[sizeof(mark) - 1 - suffix] == mark[sizeof(mark) - 1 - suffix]) {
        ++suffix;
    }
    return check_blank(part, base + prefix, BANK - prefix - suffix);
}

static size_t slot_base(uint8_t slot)
{
    return (slot - 1u) * SLOT;
}

static size_t bank_base(uint8_t slot, uint32_t id)
{
    return slot_base(slot) + ((id & 1) ? 0 : BANK);
}

static const char *read_bank(uint8_t slot, uint32_t id, uint8_t *frame, const header_t *expected)
{
    if (!id || id > INT32_MAX) {
        return "image_missing";
    }
    const esp_partition_t *part;
    unsigned owners;
    size_t base = bank_base(slot, id);
    const char *error = open_store(slot, &part);
    if (!error) {
        error = probe(part, base, &owners);
    }
    if (error) {
        return error;
    }
    if (owners != (HEAD | TAIL)) {
        return owners ? "image_corrupt" : "image_missing";
    }
    header_t header;
    if (esp_partition_read(part, base + sizeof(mark), &header, sizeof(header)) != ESP_OK) {
        return "image_io";
    }
    if ((expected && memcmp(&header, expected, sizeof(header))) || header.id != id || header.width != 400 ||
        header.height != 300 || header.length != IMAGE_BYTES ||
        header.header_crc != image_crc32((const uint8_t *)&header, offsetof(header_t, header_crc))) {
        return "image_corrupt";
    }
    uint8_t block[512];
    uint32_t crc = 0;
    for (size_t offset = 0; offset < IMAGE_BYTES;) {
        size_t n = IMAGE_BYTES - offset;
        if (!frame && n > sizeof(block)) {
            n = sizeof(block);
        }
        uint8_t *dst = frame ? frame + offset : block;
        if (esp_partition_read(part, base + PIXELS + offset, dst, n) != ESP_OK) {
            return "image_io";
        }
        crc = image_crc32_extend(crc, dst, n);
        offset += n;
    }
    return crc == header.pixels_crc ? NULL : "image_corrupt";
}

const char *image_store_read(uint8_t slot, uint32_t id, uint8_t *frame)
{
    return read_bank(slot, id, frame, NULL);
}

static const char *open_slot(uint8_t slot, const esp_partition_t **part)
{
    const char *error = open_store(slot, part);
    for (size_t offset = 0; !error && offset < SLOT; offset += BANK) {
        unsigned owners;
        error = probe(*part, slot_base(slot) + offset, &owners);
    }
    return error;
}

const char *image_store_status(uint8_t slot, uint32_t id)
{
    if (id) {
        const char *error = image_store_read(slot, id, NULL);
        if (error && !strcmp(error, "image_missing")) {
            return "corrupt";
        }
        return error ? error + strlen("image_") : "ready";
    }
    const esp_partition_t *part;
    const char *error = open_slot(slot, &part);
    return error ? error + strlen("image_") : "empty";
}

static bool mark_side(const esp_partition_t *part, size_t base, unsigned side, bool erase)
{
    bool head = side == HEAD;
    size_t start = head ? base : base + SECTOR;
    size_t offset = head ? base : base + BANK - sizeof(mark);
    if (erase && esp_partition_erase_range(part, start, head ? SECTOR : BANK - SECTOR) != ESP_OK) {
        return false;
    }
    uint8_t written[sizeof(mark)];
    return esp_partition_write(part, offset, mark, sizeof(mark)) == ESP_OK &&
           esp_partition_read(part, offset, written, sizeof(written)) == ESP_OK && !memcmp(written, mark, sizeof(mark));
}

const char *image_store_write(uint8_t slot, uint32_t current_id, const uint8_t *frame, uint32_t *new_id)
{
    if (!frame || !new_id || current_id > INT32_MAX) {
        return "image_missing";
    }
    const esp_partition_t *part;
    const char *error = open_store(slot, &part);
    // INT32_MAX is odd. Resume at 2 to avoid replacing the referenced bank.
    uint32_t id = current_id == INT32_MAX ? 2 : current_id + 1;
    size_t base = bank_base(slot, id);
    unsigned owners;
    if (!error) {
        error = probe(part, bank_base(slot, current_id), &owners);
    }
    if (!error) {
        error = probe(part, base, &owners);
    }
    if (error) {
        return error;
    }
    // Renew the missing side first so an interrupted erase still leaves one intact mark.
    unsigned first = owners & HEAD ? TAIL : HEAD;
    unsigned second = first == HEAD ? TAIL : HEAD;
    if (part->readonly || !mark_side(part, base, first, owners != 0) || !mark_side(part, base, second, owners != 0) ||
        esp_partition_write(part, base + PIXELS, frame, IMAGE_BYTES) != ESP_OK) {
        return "image_io";
    }

    header_t header = {id, 400, 300, IMAGE_BYTES, image_crc32(frame, IMAGE_BYTES), 0};
    header.header_crc = image_crc32((const uint8_t *)&header, offsetof(header_t, header_crc));
    if (esp_partition_write(part, base + sizeof(mark), &header, sizeof(header)) != ESP_OK) {
        return "image_io";
    }
    error = read_bank(slot, id, NULL, &header);
    if (!error) {
        *new_id = id;
    }
    return error;
}

static const char *open_for_clear(uint8_t slot, const esp_partition_t **part)
{
    const char *error = open_slot(slot, part);
    return !error && (*part)->readonly ? "image_io" : error;
}

const char *image_store_can_clear(uint8_t slot)
{
    const esp_partition_t *part;
    return open_for_clear(slot, &part);
}

const char *image_store_clear(uint8_t slot)
{
    const esp_partition_t *part;
    const char *error = open_for_clear(slot, &part);
    if (error) {
        return error;
    }
    if (esp_partition_erase_range(part, slot_base(slot), SLOT) != ESP_OK) {
        return "image_io";
    }
    return check_blank(part, slot_base(slot), SLOT) ? "image_io" : NULL;
}
