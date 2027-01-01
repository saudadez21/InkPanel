# InkPanel over USB

Install from the repository root with Python 3.11 or later. Connect InkPanel with a USB data cable and close other apps using the port.

```sh
python -m pip install .
inkpanel list
inkpanel info
inkpanel status
```

Use `--port` to select a device, for example `inkpanel --port COM12 status` or `inkpanel --port /dev/ttyACM0 status`. Use `inkpanel monitor` to watch events.

The CLI is also available through `python -m inkpanel`.

## Send an image

```python
from inkpanel import InkPanel

with InkPanel.auto() as panel:
    result = panel.show("picture.png", ttl_s=900)
```

Use `InkPanel("COM12")` to select a port. `show()` accepts a file path or a Pillow image, fits it within 400 x 300 pixels with white padding and dithers it to four shades. The device applies the theme and rotation.

By default, `show()` waits for the display update. With `wait=False`, track the returned frame ID through `panel.status()["push"]`.

`ttl_s` sets the display duration in seconds after the update. Omit it to display without a timer. On expiry, InkPanel resumes the current panel or schedule. Closing the USB connection leaves the image on screen.

```sh
inkpanel show picture.png --ttl 900
inkpanel resume
```

Tap **BOOT** or call `panel.resume()` to dismiss the image. Pass `frame=result["frame"]` to dismiss a specific frame.

Allow three minutes between physical pushes. On `busy`, check `retry_after_ms` if available. After a `PanelTimeout`, check the device state before retrying a write.

## Refresh the screen

Dismiss any temporary image before requesting a full refresh.

```sh
inkpanel refresh
```

```python
with InkPanel.auto() as panel:
    panel.refresh()
```

Both return when the request is accepted. Allow three minutes before another USB refresh or push.

## Saved images

InkPanel has four image slots, numbered 1 to 4.

```sh
inkpanel images list
inkpanel images save 2 picture.png
inkpanel images show 2
inkpanel images read 2 copy.png
```

```python
with InkPanel.auto() as panel:
    print(panel.images.list())
    panel.images.save("picture.png", slot=2)
    panel.images.show(2)
    panel.images.read(2).save("copy.png")
```

`images.read()` returns a grayscale Pillow image.

Saving an image keeps the current panel selection. Use `--show` or `show=True` to display it immediately. Selecting a saved image switches to manual mode without clearing the schedule.

Use `--replace` or `replace=True` to overwrite an occupied slot.

To delete an image:

```sh
inkpanel images delete 2 --confirm
```

```python
with InkPanel.auto() as panel:
    panel.images.delete(2, confirm=True)
```

## Preferences

```sh
inkpanel config export inkpanel.json
inkpanel config load inkpanel.json
```

Use `--replace` to overwrite an existing export. Add `--include-location` or `--include-name` to include the forecast location or device name.

Exports are compatible with the [web configurator](guide.md#save-a-draft) and exclude network settings, passwords, local management and images. When transferring settings to another device, upload images to their original slots first.

Loading previews the changes. Pass the returned `confirm` value to apply them. Preview again if the file or device settings change.

```sh
inkpanel config load inkpanel.json --confirm TOKEN
```

For the Python equivalent, see [backup.py](../examples/backup.py).

Update individual settings:

```python
with InkPanel.auto() as panel:
    current = panel.config.get()
    panel.config.update(
        {"interval": 15, "screenInterval": 60},
        revision=current["revision"],
    )
```

`interval` sets the forecast fetch interval (15-180 minutes). `screenInterval` accepts 15, 30, 60, 120 or 180 minutes, or 0 to display each new forecast.

## Display schedule

Daily switches and quiet hours require clock synchronization over Wi-Fi. Read the current schedule before updating it, as each update replaces the entire object.

```python
with InkPanel.auto() as panel:
    current = panel.config.get()
    schedule = current["settings"]["schedule"]
    schedule.update(
        mode="schedule",
        zone="America/New_York",
        entries=[
            {"at": "06:30", "target": "weather"},
            {"at": "08:00", "target": "calendar"},
            {"at": "22:00", "target": "builtin"},
        ],
        quietStart="22:00",
        quietEnd="06:30",
    )
    panel.config.update({"schedule": schedule}, revision=current["revision"])
```

Supported modes are `manual`, `schedule` and `rotation`. Targets are `weather`, `calendar`, `builtin` and `image1` through `image4`.

Daily schedules accept up to eight entries in increasing `HH:MM` order. Rotation uses a list of unique targets and an interval of 15, 30, 60, 120 or 180 minutes.

Set both quiet times to `""` to disable quiet hours. See [Schedule](guide.md#schedule) for display behavior.

## Calendar

Use `calendarEvents` to replace the list of up to eight events, or pass an empty list to clear it.

```python
with InkPanel.auto() as panel:
    panel.config.update(
        {
            "panel": "calendar",
            "mondayStart": True,
            "calendarEvents": [
                {"date": "2028-02-29", "title": "Birthday", "yearly": True},
                {"date": "2028-09-05", "title": "School starts", "yearly": False},
            ],
        }
    )
```

An active schedule or rotation takes precedence over the manual panel selection.

## Wi-Fi

```sh
inkpanel wifi scan
inkpanel wifi check
inkpanel wifi save
```

Use `wifi check --new` to test another network or `wifi save --open` for a network without a password.

`panel.network.scan()` and `panel.network.check()` wait for the result. For an asynchronous check, use `job = panel.network.check(wait=False)["job"]`. Poll `panel.network.status(job)` every 500 ms until `stage` is `done`, `failed` or `cancelled`, or cancel with `panel.network.cancel(job)`.

Enable local management on a trusted, password-protected network:

```python
with InkPanel.auto() as panel:
    panel.config.update({"lanSetup": True}, confirm_lan=True)
    print(panel.management.status())
```

Anyone on the network can access local management. See [Local management](guide.md#local-management).

For wire formats and error codes, see the [USB protocol](protocol.md).
