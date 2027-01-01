idf_component_register(
    SRCS "network.c"
    INCLUDE_DIRS "include"
    PRIV_REQUIRES board bootloader_support esp_event esp_hw_support esp_netif esp_wifi log lwip mbedtls
)
