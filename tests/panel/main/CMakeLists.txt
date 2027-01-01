idf_component_register(
    SRCS "main.c" "../pattern.c" "../../render/samples.c"
    PRIV_INCLUDE_DIRS ".." "../../render" "../../weather"
    PRIV_REQUIRES calendar dashboard display esp_timer weather
)

if(PANEL_SNAPSHOT)
    target_add_binary_data(${COMPONENT_LIB} "${PANEL_SNAPSHOT}" TEXT RENAME_TO forecast)
    target_compile_definitions(${COMPONENT_LIB} PRIVATE PANEL_SNAPSHOT=1)
endif()
