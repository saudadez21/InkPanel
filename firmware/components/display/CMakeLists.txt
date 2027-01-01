idf_component_register(
    SRCS "display.c" "panel.c"
    INCLUDE_DIRS "include"
    PRIV_REQUIRES board esp_driver_gpio esp_driver_spi
)
