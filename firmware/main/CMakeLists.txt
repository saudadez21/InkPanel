idf_component_register(
    SRCS "main.c" "app.c" "content.c" "display_worker.c" "display_history.c" "forecast.c" "check.c" "controls.c"
         "push.c" "screen.c" "usb.c"
    PRIV_REQUIRES board config dashboard display esp_partition image_store network nvs_flash protocol settings weather web
                  esp_app_format esp_driver_gpio esp_driver_usb_serial_jtag esp_hw_support mbedtls lwip espressif__cjson
)

# Use the encoder without the component's console logging wrapper.
idf_component_get_property(qr_dir espressif__qrcode COMPONENT_DIR)
target_include_directories(${COMPONENT_LIB} PRIVATE "${qr_dir}")
