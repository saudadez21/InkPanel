# Parts and wiring

## Electronics

The following parts are used in the reference build.

| Qty | Part |
| --- | --- |
| 1 | [Seeed Studio XIAO ESP32-C6](https://www.seeedstudio.com/Seeed-Studio-XIAO-ESP32C6-p-5884.html), 4 MiB flash |
| 1 | [Waveshare 4.2-inch e-Paper Module V2](https://www.waveshare.com/4.2inch-e-paper-module.htm), 400 x 300, black and white (PCB Rev2.2) |
| 1 | [Adafruit Terminal Block BFF](https://www.adafruit.com/product/6495) |
| 2 | 1 x 7 male headers, 2.54 mm pitch, if needed |
| 1 | 8-wire display harness, 100 mm |
| 1 | USB-C data cable |

## Wiring

Disconnect USB power before wiring. Connect VCC to 3V.

| Display | BFF | XIAO | GPIO |
| ------- | --- | ---- | ---- |
| VCC     | 3V  | 3V3  | N/A  |
| GND     | GND | GND  | N/A  |
| DIN     | MO  | D10  | 18   |
| CLK     | SCK | D8   | 19   |
| CS      | A3  | D3   | 21   |
| DC      | A2  | D2   | 2    |
| RST     | A1  | D1   | 1    |
| BUSY    | A0  | D0   | 0    |

## Acrylic frame

- [Cutting files](enclosure/laser/)
- [3D assembly guide](https://saudadez21.github.io/InkPanel/assembly.html)

The drawings are designed for 2.86 mm acrylic without protective film. Allow 271 x 289.6 mm for the frame and 84 x 37 mm for the test pieces, plus cutting margins.

| Qty | Cut part |
| --- | --- |
| 1 each | Front bezel, center carrier and rear plate |
| 8 | Long display spacers |
| 2 | Short BFF spacers |
| 2 each | Feet and cross braces |

| Qty | Hardware | Use |
| --- | --- | --- |
| 4 | M2 x 12 mm Phillips countersunk screws | BFF |
| 4 | M2 x 20 mm Phillips countersunk screws | Display |
| 4 | M2 flat washers, OD <= 5 mm | Display |
| 8 | M2 hex nuts | BFF and display |
| 4 | M3 female-female hex standoffs, 18 mm | Front of carrier |
| 4 | M3 male-female hex standoffs, 25 mm body | Rear of carrier |
| 8 | M3 x 8 mm Phillips countersunk screws | Front and rear plates |
