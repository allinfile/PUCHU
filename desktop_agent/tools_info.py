"""
Live information from free public APIs that need no API key.

    getWeather   — current weather for a city (Open-Meteo)
    getCurrency  — convert an amount between currencies (Frankfurter, ECB rates)
    getNews      — top headlines for a topic (Google News RSS)

Network failures are reported as clean ToolErrors, never crashes.
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from typing import Any, Dict

from .registry import ToolError, register

TIMEOUT = 10
USER_AGENT = "PUCHU-desktop-agent/1.0"

WEATHER_CODES = {
    0: "clear sky", 1: "mainly clear", 2: "partly cloudy", 3: "overcast",
    45: "fog", 48: "freezing fog",
    51: "light drizzle", 53: "drizzle", 55: "heavy drizzle",
    61: "light rain", 63: "rain", 65: "heavy rain",
    71: "light snow", 73: "snow", 75: "heavy snow",
    80: "rain showers", 81: "rain showers", 82: "violent rain showers",
    95: "thunderstorm", 96: "thunderstorm with hail", 99: "thunderstorm with heavy hail",
}


def _get_json(url: str) -> Any:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError) as e:
        raise ToolError(f"Could not reach the information service: {e}")


@register("getWeather")
def get_weather(args: Dict[str, Any]) -> Dict[str, Any]:
    city = str(args.get("city") or "").strip()
    if not city:
        raise ToolError("Give a 'city' for the weather.")
    geo = _get_json(
        "https://geocoding-api.open-meteo.com/v1/search?"
        + urllib.parse.urlencode({"name": city, "count": 1})
    )
    places = geo.get("results") or []
    if not places:
        raise ToolError(f"Could not find a place called '{city}'.")
    place = places[0]
    fc = _get_json(
        "https://api.open-meteo.com/v1/forecast?"
        + urllib.parse.urlencode({
            "latitude": place["latitude"],
            "longitude": place["longitude"],
            "current": "temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m",
        })
    )
    cur = fc.get("current") or {}
    desc = WEATHER_CODES.get(cur.get("weather_code"), "unknown conditions")
    where = ", ".join(p for p in (place.get("name"), place.get("country")) if p)
    text = (
        f"{where}: {desc}, {cur.get('temperature_2m')}°C, "
        f"humidity {cur.get('relative_humidity_2m')}%, "
        f"wind {cur.get('wind_speed_10m')} km/h."
    )
    return {"result": text}


@register("getCurrency")
def get_currency(args: Dict[str, Any]) -> Dict[str, Any]:
    try:
        amount = float(args.get("amount", 1))
    except (TypeError, ValueError):
        raise ToolError("'amount' must be a number.")
    src = str(args.get("from") or "").strip().upper()
    dst = str(args.get("to") or "").strip().upper()
    if len(src) != 3 or len(dst) != 3:
        raise ToolError("Use 3-letter currency codes, e.g. USD, EUR, BDT, INR.")
    data = _get_json(
        "https://api.frankfurter.app/latest?"
        + urllib.parse.urlencode({"amount": amount, "from": src, "to": dst})
    )
    rates = data.get("rates") or {}
    if dst not in rates:
        raise ToolError(f"No rate available for {src} -> {dst}.")
    return {"result": f"{amount:g} {src} = {rates[dst]:,.2f} {dst} (rate date {data.get('date')})."}


@register("getNews")
def get_news(args: Dict[str, Any]) -> Dict[str, Any]:
    topic = str(args.get("topic") or "top news").strip()
    count = max(1, min(int(args.get("count") or 5), 10))
    url = (
        "https://news.google.com/rss/search?"
        + urllib.parse.urlencode({"q": topic, "hl": "en-US", "gl": "US", "ceid": "US:en"})
    )
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            root = ET.fromstring(resp.read())
    except (urllib.error.URLError, TimeoutError, ET.ParseError) as e:
        raise ToolError(f"Could not fetch news: {e}")
    items = root.findall("./channel/item")[:count]
    if not items:
        return {"result": f"No news found for '{topic}'."}
    lines = [f"{i}. {(it.findtext('title') or '').strip()}" for i, it in enumerate(items, 1)]
    return {"result": f"Top headlines for '{topic}':\n" + "\n".join(lines)}
