"""Package the desktop launcher icon and wordmark as native Android drawables."""
import struct
import sys
from pathlib import Path
from xml.etree import ElementTree as ET


def export_brand(assets, output):
    icon = (assets / "app-icon.ico").read_bytes()
    _, kind, count = struct.unpack_from("<HHH", icon)
    if kind != 1:
        raise ValueError("Expected a desktop ICO")
    images = []
    for width, _, _, _, _, _, size, offset in struct.iter_unpack("<BBBBHHII", icon[6:6 + 16 * count]):
        data = icon[offset:offset + size]
        if data.startswith(b"\x89PNG\r\n\x1a\n"):
            images.append((width or 256, data))
    _, png = max(images, key=lambda item: item[0])
    icons = output / "drawable-nodpi"
    icons.mkdir(parents=True, exist_ok=True)
    (icons / "tiance.png").write_bytes(png)

    svg = ET.parse(assets / "startup/tiance-startup-wordmark.svg").getroot()
    x, y, w, h = map(float, svg.attrib["viewBox"].split())
    vector = ET.Element("vector", {"xmlns:android": "http://schemas.android.com/apk/res/android",
        "android:width": "176dp", "android:height": f"{176 * h / w:.2f}dp",
        "android:viewportWidth": f"{w:g}", "android:viewportHeight": f"{h:g}"})
    group = ET.SubElement(vector, "group", {"android:translateX": f"{-x:g}", "android:translateY": f"{-y:g}"})
    colors = {"--tiance-wordmark-accent": "@color/wordmark_accent", "--tiance-wordmark-ink": "@color/wordmark_ink"}
    for path in svg.iter("{http://www.w3.org/2000/svg}path"):
        paint = path.attrib["fill"].removeprefix("var(").split(",")[0]
        ET.SubElement(group, "path", {"android:pathData": path.attrib["d"], "android:fillColor": colors[paint],
            "android:fillType": "evenOdd" if path.get("fill-rule") == "evenodd" else "nonZero"})
    drawable = output / "drawable"
    drawable.mkdir(parents=True, exist_ok=True)
    ET.ElementTree(vector).write(drawable / "tiance_wordmark.xml", encoding="utf-8", xml_declaration=True)


if __name__ == "__main__":
    export_brand(Path(sys.argv[1]), Path(sys.argv[2]))
