# InkPanel

A 4.2-inch e-paper display for your desk.

[Explore InkPanel](https://saudadez21.github.io/InkPanel/) or [try the configurator](https://saudadez21.github.io/InkPanel/configurator.html) without a device.

<p align="center">
  <a href="docs/images/inkpanel-weather.jpg"><img src="docs/images/inkpanel-weather.jpg" width="32%" alt="Weather panel"></a>
  <a href="docs/images/inkpanel-calendar.jpg"><img src="docs/images/inkpanel-calendar.jpg" width="32%" alt="Calendar panel"></a>
  <a href="docs/images/inkpanel-image.jpg"><img src="docs/images/inkpanel-image.jpg" width="32%" alt="Image panel"></a>
</p>

## Build one

1. Check the [parts list](hardware/BOM.md) and [test the fit](hardware/enclosure/laser/) before cutting the acrylic frame.
2. Follow the [assembly steps](hardware/enclosure/README.md#assembly) or the [3D guide](https://saudadez21.github.io/InkPanel/assembly.html).
3. Connect the board with a USB data cable. Open [Firmware](https://saudadez21.github.io/InkPanel/firmware.html) in desktop Chrome or Edge, choose **Connect** and select the Espressif port.
4. Choose **Install**, then **Configure** when installation is complete.

- [Update or recover](docs/recovery.md)
- [Install from the command line](docs/recovery.md#command-line-install)

## Send an image from Python

From the repository root, run `python -m pip install .` (Python 3.11+). Close other apps using the USB port.

```python
from inkpanel import InkPanel

with InkPanel.auto() as panel:
    panel.show("site/src/assets/home/screens/weather.png", ttl_s=900)
```

After 15 minutes, InkPanel resumes the current panel or schedule.

## Documentation

- [User guide](docs/guide.md)
- [Python and CLI](docs/python.md)
- [Development](docs/development.md)
- [USB protocol](docs/protocol.md)
- [Run the site locally](site/README.md)
- [Third-party notices](docs/third-party.md)
