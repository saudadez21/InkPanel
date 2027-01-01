# Using InkPanel

Open [Configure](https://saudadez21.github.io/InkPanel/configurator.html) to explore the panels and settings without a device.

## Connect and save

1. With [firmware installed](../README.md#build-one), connect InkPanel by USB. Open Configure in desktop Chrome or Edge, choose **Connect** and select the Espressif port.
2. If prompted, choose **Keep edits** to merge your draft or **Discard edits** to load the device settings.
3. Choose a panel. For Weather or Calendar, enter a 2.4 GHz network under **Wi-Fi network**. Networks that require a browser login are unsupported.
4. Choose **Save & apply**. Use **Disconnect** to release the USB port for Python or the installer.

**Check network** tests Wi-Fi and time synchronization without saving.

## Choose a panel

### Weather

Search for a city or postal code, use your current location, enter coordinates manually or import a [location code](#location-code). Calendar and Schedule follow the selected city's time zone unless configured separately.

Choose **Live** to preview the current forecast.

Use **Fetch every (min)** and **Min. screen interval** to control forecast updates and screen refreshes. InkPanel can reuse cached forecasts for up to six hours when offline.

### Calendar

Choose a time zone and the first day of the week. The calendar works offline after synchronizing its clock.

Use **Add event** to add up to eight events, with optional yearly repeats. The countdown shows the current or next event, or the time since the most recent event.

### Image

Choose the built-in landscape or one of four image slots. Open, drop or paste a PNG, JPEG or WebP image.

Conversion presets:

- **Photo** - four shades with dithering.
- **Document** - black and white with an adjustable threshold.
- **Pixel art** - sharp edges without dithering.

Adjust the crop or choose **Fit whole image**, then save. Confirm the slot when replacing an existing image.

## Schedule

Open **Schedule** to choose how InkPanel switches panels. During a daily schedule or rotation, the panel tabs select what you edit and preview.

- **Manual** - display the selected panel.
- **Daily schedule** - switch panels at up to eight local times.
- **Rotation** - cycle through the selected panels.

Daily schedules and quiet hours use the schedule time zone and require clock synchronization.

**Quiet hours** pause rotation and automatic weather updates. Daily switches, calendar date changes and temporary USB images remain active.

## Save a draft

Use **Import, export or reset** to save or load settings.

Exports exclude network settings, passwords and images. Location and device name are optional. When transferring settings to another device, upload the images to their original slots before applying the file.

**Reset draft** restores the defaults. **Revert** reloads the device settings.

## Use a phone

### Local management

Connect over USB and enable **Device name and access > Local management** on a trusted, password-protected Wi-Fi network. Choose **Save & apply**, then scan the QR code from a phone on the same network. If the device name does not resolve, use the displayed IP address.

Anyone on the network can change display settings, view saved images and add photos to empty slots. Changing Wi-Fi credentials disables local management.

### Setup hotspot

1. Hold **BOOT** for three seconds and release when the LED lights.
2. Scan the left QR code or join the displayed `InkPanel-XXXX` network using its password. Stay connected if your phone reports no internet.
3. Scan the right QR code or open [192.168.4.1](http://192.168.4.1).
4. Configure Wi-Fi or display settings, then choose **Save & exit**.

Tap **BOOT** to exit without saving. The hotspot closes after five minutes of inactivity.

Use **Setup hotspot password** to change its password.

### Add a photo

Open **Image**, choose a photo and select a slot. To switch from a schedule or rotation to manual display, select **Always show the panel I choose** before saving.

Replacing an existing image requires the setup hotspot or USB. Deleting an image requires USB.

### Location code

Use **Weather > Find a city** to search for a location.

For offline hotspot setup, choose a location in the [Location tool](https://saudadez21.github.io/InkPanel/location.html) and select **Copy code** before joining the hotspot.

Paste the code into the Weather settings and save.

## Buttons

- **BOOT** - tap to request a refresh, dismiss a temporary image or exit hotspot setup. Hold for three seconds and release to enter hotspot setup.
- **RESET** - restart InkPanel without clearing saved settings.

See [Recovery](recovery.md) for troubleshooting and factory reset.
