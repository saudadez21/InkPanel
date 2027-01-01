# Laser cutting

- [Parts and wiring](../../BOM.md)
- [Assembly](../README.md#assembly)
- [CAD](../cad/)

| Cut | DXF | SVG |
| --- | --- | --- |
| Test strips | [DXF](gauge.dxf) | [SVG](gauge.svg) |
| Frame and stand | [DXF](frame.dxf) | [SVG](frame.svg) |

Cut at **1:1 in mm** with additional kerf compensation disabled. A full-size plate measures 132 x 100 mm.

The drawings are designed for 2.86 mm acrylic without protective film and a 0.20 mm laser kerf. [Adjust the drawings](#adjust-the-drawings) if needed.

## Test the fit

1. Cut the test strips using the same material and settings as the frame. Remove the protective film.
2. Cross the strips at right angles and try the middle slots (2.70 mm by default). Try wider slots if tight or narrower slots if loose. Each step toward the round hole is 0.05 mm wider.
3. If the middle slots fit, cut the frame. Otherwise, [regenerate the drawings](#adjust-the-drawings) using the chosen slot width.

## Adjust the drawings

Edit [parameters.json](../parameters.json) if needed. All dimensions are in millimeters.

| Setting | Default | Meaning |
| --- | ---: | --- |
| `sheet_mm` | 2.86 | Acrylic thickness |
| `kerf_mm` | 0.20 | Measured slot width minus drawn width |
| `fit_clearance_mm` | 0.04 | Stand joint clearance |
| `rear_extra_mm` | 0.05 | Additional rear plate slot clearance |

If the sheet thickness changes, [rebuild the STEP](../cad/README.md#rebuild-the-frame) and check the assembly fit.

Run from `hardware/enclosure` using Python 3.13 in a virtual environment.

```sh
python -m pip install -r laser/requirements.txt
```

If you changed the parameters, run `python -m laser.generate --gauge` and test the new strips. If the middle slots fit, generate the frame:

```sh
python -m laser.generate
```

Otherwise, specify the chosen slot width:

```sh
python -m laser.generate --slot 2.75
```
