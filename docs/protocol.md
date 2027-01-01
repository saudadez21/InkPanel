# USB protocol

For scripts, use the [Python client](python.md). This page describes protocol version 1. See the [sample requests and replies](../tests/protocol/session.jsonl).

## Connect

InkPanel uses USB Serial/JTAG for commands and UART for logs.

Open at 115200 with RTS and DTR deasserted. With Web Serial, release RTS first, then DTR in a separate call. Leave both deasserted through disconnect.

Send `!\n` to clear any unfinished command and ignore the error with ID 0. Send one UTF-8 JSON object per line and wait for the matching reply.

```jsonl
{"v":1,"id":1,"op":"hello"}
{"v":1,"id":2,"op":"status"}
{"v":1,"id":3,"op":"config.get"}
```

Use unique, unescaped ASCII keys and unescaped ASCII operation names. Request IDs are integers from 1 to 2147483647. Line endings are LF or CRLF. Requests and replies are limited to 3072 bytes, excluding line endings.

Match `v` and `id`, then read `result` when `ok` is true or `error` when false. Malformed and oversized requests use ID 0. Events such as `{"v":1,"event":"station"}` have no ID and may be coalesced or dropped.

Ignore blank lines and unrelated replies. If a write times out, reconnect with a fresh ID and read the current state before retrying.

## Compatibility

Protocol 1 may add operations, settings, result fields, events and values. Existing field meanings, types, units and transfer limits remain compatible. Breaking changes require a new version.

- Check `hello.permissions` before using an operation.
- Ignore unknown capabilities, permissions, result fields and events.
- Treat unknown errors as failures and unknown states as incomplete.
- Send only supported settings and changed values in configuration patches.
- Replace the entire `schedule` object or calendar event list when changing them. Their fields are fixed in protocol 1.

InkPanel rejects the entire patch if it contains an unknown setting. Unknown envelope fields return `invalid_request`. State and error names match `[a-z][a-z0-9_]{0,39}`.

## Device state

`hello` returns firmware and board information, supported panels, capabilities, permissions and transfer limits. `status` returns the current network, clock, weather, display, memory and configuration state.

- `network` reports the radio state independently of `time_synced`.
- `weather_last_s` is the time the cached forecast was received (Unix seconds), or `null` when the cache is empty.
- `weather` reports `expired` when cached data is no longer usable.
- `weather_error` reports weather service failures.
- `tx_dropped` counts failed USB writes since boot.

Refresh type and BUSY time describe the last successful physical refresh. Unknown weather age and BUSY time are `null`.

## Commands

| Operation | Additional fields | Result |
| --- | --- | --- |
| `config.get` | None | `panel`, `revision`, `settings` (passwords omitted) and `images` |
| `config.set` | `revision`, `patch` | `saved: true` and committed `revision` |
| `management.status` | None | `enabled`, `active`, `hostname`, `mdns` and `ip` (null when inactive) |
| `network.scan` | None | Scan job with a `job` ID |
| `network.test` | `revision`, `patch` | Connection check with a `job` ID |
| `network.status`, `network.cancel` | `job` | `job`, `stage`, `elapsed_ms`, `ip`, `rssi`, `error` and `ssids` on a successful scan |
| `image.list` | None | `revision` and four slot states in `images` |
| `image.read` | `revision`, `slot` | Image metadata (`frame`, `bytes`, `crc32`) |
| `transfer.read` | `frame`, `offset` | Frame ID, offset and hex `data` |
| `transfer.write` | `revision`, `offset`, hex `data`, `frame` after the first chunk | `frame`, next byte `offset` and `crc32` on the final chunk |
| `image.save` | `revision`, `slot`, `frame`, `crc32`, optional `patch` | Same as `config.set` |
| `image.delete` | `revision`, `slot` | Same as `config.set` |
| `display.show` | `revision`, `frame`, `crc32`, optional `ttl_s` | Queued frame ID |
| `display.resume` | `frame` | Accepted frame ID |
| `display.refresh` | None | Empty object |
| `system.reset.prepare` | `revision` | `reset_id` and `expires_ms` |
| `system.reset` | `revision`, `confirm` | Same as `config.set` |
| `config.recover` | `confirm` | `restart: true` |

## Settings and revisions

Use the revision from the last read. A patch accepts up to 32 unique keys. Passwords are write-only. Omit them or send an empty string to keep the saved value for the same network.

```json
{"panel":"weather","fahrenheit":true,"clock12":true}
```

`dateStyle` accepts `0` for day first, `1` for month first or `2` for YYYY-MM-DD. See the [configuration parser](../firmware/components/config/config.c) for supported settings.

Revisions are opaque values scoped to a boot. On `stale_revision`, reload the settings before submitting another patch.

A successful save confirms storage. In `status`, `saved_revision` identifies the stored settings and `revision` identifies the settings in use. When both match the committed revision, `apply` reports progress. Only `shown` and `skipped` confirm a completed panel update.

Unavailable targets may leave `activeTarget` as `null` and `apply` as `waiting` or `no_wifi`.

## Network checks

Close the setup hotspot before starting a USB scan or connection check. Local management pauses during either operation.

The `network.test` patch accepts `ssid`, `password` and `open`. Send `{}` to check saved Wi-Fi. For a new SSID, supply its password or set `open: true` for an open network.

Poll `network.status` with the returned `job` every 500 ms until the stage is `done`, `failed` or `cancelled`. Other stages indicate progress.

A scan returns up to eight `ssids`. A connection check progresses through `wifi`, `dhcp`, `dns` and `time`.

Network checks end after 10 seconds without polling or at the 90-second limit. InkPanel restores its saved network state on completion. Use `config.set` to save network settings.

## Schedule and calendar

Replace the entire `schedule` object to change automatic switching. Supported modes are `manual`, `schedule` and `rotation`. Times use local `HH:MM`. Daily switching and quiet hours require saved Wi-Fi for clock synchronization. Set two distinct quiet times, or set both to empty strings to disable quiet hours.

Daily switches and quiet hours use `schedule.zone`. Calendar uses `calendarZone`. Both accept case-sensitive IANA time zone names. Changing the weather location through the protocol does not change these settings.

```json
{
  "schedule": {
    "mode": "schedule",
    "zone": "America/New_York",
    "entries": [
      {"at": "06:30", "target": "weather"},
      {"at": "08:00", "target": "calendar"},
      {"at": "19:00", "target": "image1"}
    ],
    "rotation": [],
    "interval": 30,
    "quietStart": "23:00",
    "quietEnd": "06:30"
  }
}
```

Daily mode requires one to eight entries in strictly increasing time order. The last entry runs until the first switch the next day. During a repeated daylight saving hour, a daily switch occurs once.

Rotation requires at least one target and skips unavailable ones. Use each target at most once. Targets are `weather`, `calendar`, `builtin` and `image1` through `image4`. The schedule's `interval` accepts 15, 30, 60, 120 or 180 minutes.

The saved `panel` selects the manual view. Read `status.activeTarget` and `status.quiet` for the current selection and quiet hours.

A calendar patch accepts `calendarZone`, `mondayStart` and `calendarEvents`. Send the entire event list to replace it or `[]` to clear it.

```json
{
  "panel": "calendar",
  "calendarZone": "America/New_York",
  "mondayStart": true,
  "calendarEvents": [
    {"date": "2028-02-29", "title": "Birthday", "yearly": true},
    {"date": "2028-09-05", "title": "School starts", "yearly": false}
  ]
}
```

Up to eight events are supported. Each requires its first occurrence date (YYYY-MM-DD, 2000-2099), a title of up to 24 printable ASCII characters and a boolean `yearly` flag. List order breaks ties.

## Stored images

Select the built-in landscape with:

```json
{"panel":"image","imageSource":"builtin"}
```

Select a saved image with:

```json
{"panel":"image","imageSource":"custom","imageSlot":2}
```

Slots are numbered 1 to 4. Both `config.get` and `image.list` report slot states in order. Select only slots marked `ready`. Deleting the selected image restores the built-in landscape.

Saved and temporary images use the same format:

| Property | Value |
| --- | --- |
| Resolution | 400 x 300 |
| Encoding | 2 bits per pixel, most significant pair first |
| Pixel values | 0 black, 1 dark gray, 2 light gray, 3 white |
| Row size | 100 bytes |
| Frame size | 30,000 bytes |
| Chunk size | 400 bytes |
| Checksum | CRC-32 of the decoded frame bytes (as in `zlib.crc32`), eight lowercase hexadecimal digits |

Transfer all 75 chunks in order at byte offsets 0, 400, ..., 29600. Verify the frame ID and offset in each reply.

A new frame, handshake, detected disconnect, revision change or 15 seconds of inactivity invalidates the transfer.

### Download

Call `image.read`, then `transfer.read` for each chunk. Verify the checksum returned by `image.read`.

### Upload

Upload an upright light-theme frame using `transfer.write`. Omit `frame` on the first chunk and include the returned frame ID in subsequent chunks. Compare the final `crc32` with the checksum of the uploaded frame.

Commit with `image.save` using the same frame ID and checksum. Omit `patch` to retain the current panel selection, or include a custom image patch with `imageSlot` matching `slot`. Replacing the selected image updates the panel.

## Temporary display

Finish an image upload with `display.show` using the same revision, frame ID and checksum. Saved images and settings remain unchanged.

```jsonl
{"v":1,"id":40,"op":"display.show","revision":42,"frame":7,"crc32":"1234abcd","ttl_s":900}
{"v":1,"id":41,"op":"status"}
```

Match `status.push.frame` to the accepted frame ID. The state progresses from `idle` through `queued` and `refreshing` to `shown`, `skipped` or `failed`. The terminal result remains available after `active` becomes false.

The optional `ttl_s` accepts 1 to 2147483647 seconds and starts after successful completion. Omit it to display the image without a timer. Disconnecting USB does not dismiss the image.

To dismiss an active frame in the `shown` or `skipped` state, send:

```json
{"v":1,"id":52,"op":"display.resume","frame":7}
```

After dismissal or expiry, the current schedule or manual selection resumes.

`display.refresh` requests a full redraw, even when the pixels are unchanged. Its reply acknowledges that the request was queued.

A physical push or USB refresh starts a 180-second cooldown for the next push or refresh. A busy display command returns `busy` and `retry_after_ms`. A mismatched frame ID in `display.resume` returns `stale_frame`.

## Reset and recovery

Factory reset erases saved images, network settings and preferences, and replaces the hotspot password.

Send `system.reset.prepare` with the current revision. After user confirmation, send `system.reset` with the same revision and the returned `reset_id` in `confirm` within 60 seconds.

A new handshake, revision change or confirmation attempt invalidates the reset ticket. On `reset_incomplete`, check the device state and restart to finish cleanup.

On `config_unavailable`, check `status.config_issue`. Newer or incompatible profiles require matching firmware.

Only `corrupt` with a positive `reset_id` permits USB recovery. After user confirmation, send `config.recover` with that ID in `confirm`. Recovery replaces the saved profile, including image references. Restart when `config_issue` becomes `restart`.

## Errors

| Code | Meaning |
| --- | --- |
| `unsupported_version` | Unsupported protocol version |
| `unknown_operation` | Unsupported operation |
| `invalid_request` | Malformed JSON, missing or unknown field |
| `line_too_long` | Request exceeds 3072 bytes |
| `unavailable` | Operation unavailable in the current state |
| `busy` | Retry after `retry_after_ms` if present |
| `stale_revision` | Settings have changed |
| `invalid_config` | Unknown setting or unsupported value |
| `config_unavailable` | Settings cannot be read. See `status.config_issue` |
| `stale_frame` | Frame is no longer current |
| `invalid_chunk` | Unexpected chunk offset, length or hex data |
| `image_missing` | Empty image slot |
| `image_corrupt` | Uploaded or stored image failed checksum verification |
| `image_incompatible` | Unsupported saved image format |
| `image_io`, `image_full` | Image storage failure or insufficient space |
| `stale_job` | Unknown or superseded network job ID |
| `push_active` | Resume the temporary display before refreshing |
| `confirmation_expired` | Reset ticket is no longer valid |
| `reset_incomplete` | Restart to finish reset cleanup |
| `recovery_failed` | Recovered settings could not be verified |
| `internal_error` | Device could not build a reply |
