#pragma once

#include "hal/gpio_types.h"

#define INKPANEL_BOARD_NAME "Seeed Studio XIAO ESP32-C6"

// On the XIAO ESP32-C6 both the switch enable and onboard antenna selection are active low.
#define INKPANEL_RF_ENABLE GPIO_NUM_3
#define INKPANEL_RF_SELECT GPIO_NUM_14

// Waveshare 4.2-inch monochrome module, connected through the Terminal Block BFF.
#define INKPANEL_EPD_BUSY GPIO_NUM_0  // D0
#define INKPANEL_EPD_RST GPIO_NUM_1   // D1
#define INKPANEL_EPD_DC GPIO_NUM_2    // D2
#define INKPANEL_EPD_CS GPIO_NUM_21   // D3
#define INKPANEL_EPD_SCK GPIO_NUM_19  // D8
#define INKPANEL_EPD_MOSI GPIO_NUM_18 // D10

#define INKPANEL_BOOT_BUTTON GPIO_NUM_9
#define INKPANEL_USER_LED GPIO_NUM_15
#define INKPANEL_USER_LED_ON 0 // D4 cathode is on GPIO15.
