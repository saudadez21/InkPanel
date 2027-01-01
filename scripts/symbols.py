"""Original InkPanel paths. Weather symbols use a 100-unit grid, metrics use 24."""

import math

# Open-Meteo WMO codes. Each entry gives the label, day icon and night icon.
# https://open-meteo.com/en/docs#weather_variable_documentation
CONDITIONS = {
    -1: ("Unknown", "unknown", "unknown"),
    0: ("Clear sky", "sun", "moon"),
    1: ("Mainly clear", "partly", "mooncloud"),
    2: ("Partly cloudy", "partly", "mooncloud"),
    3: ("Overcast", "cloud", "cloud"),
    45: ("Fog", "fog", "fog"),
    48: ("Rime fog", "fog", "fog"),
    51: ("Light drizzle", "drizzle", "drizzle"),
    53: ("Moderate drizzle", "drizzle", "drizzle"),
    55: ("Dense drizzle", "drizzle", "drizzle"),
    56: ("Light freezing drizzle", "ice", "ice"),
    57: ("Dense freezing drizzle", "ice", "ice"),
    61: ("Slight rain", "rain", "rain"),
    63: ("Moderate rain", "rain", "rain"),
    65: ("Heavy rain", "rain", "rain"),
    66: ("Light freezing rain", "ice", "ice"),
    67: ("Heavy freezing rain", "ice", "ice"),
    71: ("Slight snowfall", "snow", "snow"),
    73: ("Moderate snowfall", "snow", "snow"),
    75: ("Heavy snowfall", "snow", "snow"),
    77: ("Snow grains", "grains", "grains"),
    80: ("Slight rain showers", "showers", "nightshowers"),
    81: ("Moderate rain showers", "showers", "nightshowers"),
    82: ("Violent rain showers", "showers", "nightshowers"),
    85: ("Slight snow showers", "snow", "snow"),
    86: ("Heavy snow showers", "snow", "snow"),
    95: ("Thunderstorm", "storm", "storm"),
    96: ("Storm, light hail", "hail", "hail"),
    97: ("Heavy thunderstorm", "storm", "storm"),
    99: ("Storm, heavy hail", "hail", "hail"),
}


def sun(p, cx, cy, r, inner, outer, w, visible=range(8)):
    p.circle(cx, cy, r, w)
    for i in visible:
        a = i * math.pi / 4
        dx, dy = math.cos(a), math.sin(a)
        p.line(cx + dx * inner, cy + dy * inner, cx + dx * outer, cy + dy * outer, w)


def star(p, x, y, r):
    p.path(
        f"M{x} {y - r} q1 {r - 1} {r} {r} q{1 - r} 1 {-r} {r} "
        f"q-1 {1 - r} {-r} {-r} q{r - 1} -1 {r} {-r}Z",
        fill="black",
    )


def _partly(p, night, size, w, showers=False):
    if night:
        radius = 25 if showers else 29
        p.path(f"M70 8 A{radius} {radius} 0 1 0 95 46 Q63 45 70 8Z", w, fill="white")
        if size >= 32:
            star(p, 87, 19, 10)
    elif showers:
        sun(p, 62, 38, 16, 26, 34, w, visible=(0, 6, 7))
    else:
        sun(p, 62, 40, 18, 27, 34 if size < 40 else 35, w, visible=(0, 5, 6, 7))


def _snow(p, w):
    for angle in range(0, 360, 60):
        p.raw(f'<g transform="rotate({angle} 50 50)">')
        p.path("M50 50 V6 M37 14 L50 26 63 14", w)
        p.end()


def _precipitation(p, name, size, w):
    # The cloud sits high to leave space for the small signs below it.
    if name in ("showers", "nightshowers"):
        _partly(p, name == "nightshowers", size, w, showers=True)
        p.path("M22 66 C1 66 1 39 18 39 C25 17 56 18 59 41 C83 37 86 66 64 66 Z", w, fill="white")
    else:
        p.path("M26 62 C1 62 2 27 26 26 C33 -3 70 5 72 26 C97 22 105 62 77 62 Z", w, fill="white")

    if name == "drizzle":
        for x in (26, 50, 74):
            p.circle(x, 82, max(w * 0.85, 5), fill="black")
    elif name in ("ice", "grains"):
        p.path("M50 74 V95 M41 79 L59 90 M41 90 L59 79", w * 0.86)
        for x in (24, 76):
            if name == "ice":
                p.line(x + 3, 77, x - 4, 92, w)
            else:
                p.circle(x, 84, max(w * 0.8, 5), fill="black")
    elif name in ("storm", "hail"):
        bolt = "M50 42 L32 76 H49 L41 97 72 61 H55 L64 42 Z"
        p.path(bolt, w * 1.3, "white")
        p.path(bolt, fill="black")
        if name == "hail":
            for x in (20, 80):
                p.circle(x, 85, 7, fill="black")
    elif name in ("rain", "showers", "nightshowers"):
        start = 31 if name == "rain" else 25
        for i in range(3):
            x = start + 23 * i
            p.line(x, 77 if name == "rain" else 80, x - 7, 96 if i == 1 else 92, w)
    else:
        raise KeyError(name)


def weather(p, name, cx, cy, size, stroke=None):
    """Thicken the small variants and align each symbol in a square."""
    p.begin(cx - size / 2, cy - size / 2, size / 100)
    w = 100 * (stroke or max(2, round(size * 0.059))) / size
    if name == "sun":
        sun(p, 50, 50, 22, 35, 45, w)
    elif name == "moon":
        p.path("M60 10 A40 40 0 1 0 90 61 C61 65 44 37 60 10 Z", w, fill="white")
        star(p, 79, 24, 12)
        if size > 44:
            star(p, 92, 42, 5)
    elif name in ("partly", "mooncloud", "cloud", "fog"):
        if name in ("partly", "mooncloud"):
            _partly(p, name == "mooncloud", size, w)
        offset = {"cloud": -8, "fog": -21}.get(name, 0)
        p.begin(1 if offset else 0, offset)
        p.path("M24 85 C0 85 -2 51 23 51 C28 27 63 27 68 54 C92 49 96 85 72 85 Z", w, fill="white")
        p.end()
        if name == "fog":
            p.path("M11 79 H71 M30 94 H89", w)
    elif name == "snow":
        _snow(p, w)
    elif name == "unknown":
        p.circle(50, 50, 42, w)
        p.path("M35 36 C35 17 68 17 66 36 C66 48 50 47 50 60", w)
        p.circle(50, 75, max(w * 0.8, 5), fill="black")
    else:
        _precipitation(p, name, size, w)
    p.end()


def metric(p, key, cx, cy, size, stroke=2):
    p.begin(cx - size / 2, cy - size / 2, size / 24)
    w = stroke * 24 / size
    if key in ("up", "down"):
        if key == "down":
            p.raw('<g transform="rotate(180 12 12)">')
        p.path("M4 11 L12 3 20 11 M12 3 V21", w)
        if key == "down":
            p.end()
    p.end()
