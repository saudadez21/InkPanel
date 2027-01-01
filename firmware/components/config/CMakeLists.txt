idf_component_register(
    SRCS "config.c" "schedule_config.c" "storage.c"
    INCLUDE_DIRS "include"
    REQUIRES weather calendar image_store
    PRIV_REQUIRES espressif__cjson nvs_flash bootloader_support esp_hw_support json_fields
)
