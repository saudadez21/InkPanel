#include "inkpanel/image_store.h"

#include "crc32.h"

#ifdef ESP_PLATFORM
#include "esp_rom_crc.h"
#endif

uint32_t image_crc32_extend(uint32_t crc, const uint8_t *data, size_t length)
{
#ifdef ESP_PLATFORM
    return esp_rom_crc32_le(crc, data, length);
#else
    crc = ~crc;
    while (length--) {
        crc ^= *data++;
        for (int bit = 0; bit < 8; ++bit) {
            crc = (crc >> 1) ^ (crc & 1 ? 0xedb88320u : 0);
        }
    }
    return ~crc;
#endif
}

uint32_t image_crc32(const uint8_t *data, size_t length)
{
    return image_crc32_extend(0, data, length);
}
