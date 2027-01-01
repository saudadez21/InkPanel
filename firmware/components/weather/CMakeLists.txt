idf_component_register(
    SRCS "weather.c" "format.c" "http.c" "presets.c"
    INCLUDE_DIRS "include"
    REQUIRES dashboard
    PRIV_REQUIRES calendar esp_http_client mbedtls
)
