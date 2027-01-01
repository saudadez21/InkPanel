# Frame STEP

- [Download frame.step](frame.step)
- [Laser cutting](../laser/)
- [Assembly](../README.md#assembly)

## Rebuild the frame

Edit [parameters.json](../parameters.json) as needed. See [parameter settings](../laser/README.md#adjust-the-drawings).

Run from `hardware/enclosure` with Python 3.13 in a virtual environment.

```sh
python -m pip install -r cad/requirements.txt
python -m cad.generate
```

Check clearances and thread engagement after changing dimensions or hardware.
