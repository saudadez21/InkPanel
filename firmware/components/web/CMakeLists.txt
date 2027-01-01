idf_component_register(
    SRCS "web.c"
    INCLUDE_DIRS "include"
    REQUIRES config
    PRIV_REQUIRES json_fields esp_http_server espressif__mdns esp_app_format esp_netif board network settings espressif__cjson esp_hw_support mbedtls
)

# Keep the hotspot self-contained. Use the same conversion and preview code as USB.
set(shared "${CMAKE_CURRENT_SOURCE_DIR}/../../../shared")
set(page "${CMAKE_CURRENT_BINARY_DIR}/index.html")
add_custom_command(OUTPUT "${page}"
    COMMAND "${CMAKE_COMMAND}" -DOUTPUT=${page} -P "${CMAKE_CURRENT_SOURCE_DIR}/embed.cmake"
    DEPENDS index.html embed.cmake "${shared}/pixels.js" "${shared}/image-filters.js"
    VERBATIM)
target_add_binary_data(${COMPONENT_LIB} "${page}" TEXT)
