idf_component_register(
    SRCS "settings.c" "scheduler.c"
    INCLUDE_DIRS "include"
    REQUIRES config
    PRIV_REQUIRES espressif__cjson mbedtls esp_hw_support network image_store
)
