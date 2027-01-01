# Updates and recovery

## Update firmware

To back up your data, [export preferences](guide.md#save-a-draft) and [save copies of images](python.md#saved-images). Exports exclude Wi-Fi settings and images.

Open [Firmware](https://saudadez21.github.io/InkPanel/firmware.html) in desktop Chrome or Edge, choose **Connect** and select the Espressif port. Review **Will be written** before confirming.

- **Update** - update the app while keeping settings and images.
- **Reinstall** - reinstall the current app version while keeping settings and images.
- **Install** - write the bootloader, partition table and app. Existing data may be overwritten on a different flash layout.
- **Install older version** - downgrade the firmware. Older versions may not support newer settings or images.

Keep USB connected and the installer open until InkPanel restarts. Choose **Configure** and [reconnect](guide.md#connect-and-save).

## Troubleshooting

| Problem | Solution |
| --- | --- |
| No USB port | Use a USB data cable and close other apps using the port. If Web Serial is unavailable, use the [command line](#command-line-install). |
| Installer cannot connect | Hold **BOOT**, tap **RESET**, then release **BOOT**. Select the port again. Tap **RESET** to exit download mode. |
| Interrupted installation | Reconnect and repeat the installation. |
| Display does not update | Check the display connection and tap **BOOT** to retry. |
| Ghosting | Choose **Status > Refresh screen** or run `inkpanel refresh`. |
| Interrupted save | Reconnect and read the current settings before saving again. |
| Wi-Fi changed | Update Wi-Fi over USB or use the [setup hotspot](guide.md#setup-hotspot). |

Without a computer, enter the setup hotspot, wait for the QR codes, then tap **BOOT** to redraw the panel.

Use **Status > Read status** or **Status > Diagnostics > Copy diagnostics** for troubleshooting.

## Reset options

- **Restart** - tap **RESET**. Saved data is retained.
- **Discard edits** - choose **Revert** when connected or **Reset draft** when offline.
- **Factory reset** - connect over USB and choose **Status > Factory reset > Reset InkPanel**. This erases saved images, Wi-Fi settings and preferences, and generates a new hotspot password.

### Unreadable settings

Install the matching firmware version if the saved settings are incompatible. Reinstalling the same version does not repair damaged settings.

If **Status** offers **Reset settings**, use it and restart. This resets Wi-Fi, the hotspot password, preferences and image references without erasing stored image data. Upload the images again to use them, or perform a factory reset to erase them.

## Command-line install

Download the [USB ZIP](https://saudadez21.github.io/InkPanel/firmware/InkPanel-USB.zip) or [build it locally](development.md#build-a-usb-package). Extract the archive and run the commands from that directory.

Use an ESP-IDF environment or install esptool v5 in a Python virtual environment.

```sh
python -m pip install "esptool>=5,<6"
```

Verify the extracted files against `SHA256SUMS.txt`.

Linux:

```sh
sha256sum -c SHA256SUMS.txt
```

PowerShell:

```powershell
Get-FileHash -Algorithm SHA256 -Path *.bin,manifest.json,licenses.txt | Format-List Path,Hash
```

Continue only if all checksums match.

Replace `COM12` with your USB port. Confirm that the board is an ESP32-C6 with 4 MiB of flash.

```sh
python -m esptool --chip esp32c6 --port COM12 --after no-reset flash-id
```

### Install or recover

Write the three images at their separate offsets. This preserves settings and images on a compatible InkPanel flash layout.

```sh
python -m esptool --chip esp32c6 --port COM12 write-flash 0x0 bootloader.bin 0x8000 partition-table.bin 0x10000 inkpanel.bin
```

### App-only update

Verify that the existing bootloader and partition table match the package.

```sh
python -m esptool --chip esp32c6 --port COM12 --after no-reset verify-flash 0x0 bootloader.bin 0x8000 partition-table.bin
```

Continue only if verification succeeds.

```sh
python -m esptool --chip esp32c6 --port COM12 write-flash 0x10000 inkpanel.bin
```

After restarting, open [Configure](https://saudadez21.github.io/InkPanel/configurator.html) and [connect over USB](guide.md#connect-and-save).
