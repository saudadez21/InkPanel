idf_component_register(
    SRCS "image_store.c" "crc32.c"
    INCLUDE_DIRS "include"
    PRIV_REQUIRES esp_partition esp_rom
)
