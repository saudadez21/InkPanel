idf_component_register(
    SRCS "clock.c"
    INCLUDE_DIRS "include"
    REQUIRES esp_hal_gpio
    REQUIRED_IDF_TARGETS esp32c6
)
