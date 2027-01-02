"""Open the public provider guides in a native Safari WebDriver session in macOS CI."""
import json
import urllib.request


def driver(method, path, body=None):
    request = urllib.request.Request(
        "http://127.0.0.1:4444" + path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.load(response)["value"]


session = driver("POST", "/session", {"capabilities": {"alwaysMatch": {"browserName": "safari"}}})
path = "/session/" + session["sessionId"]
try:
    driver("POST", path + "/url", {"url": "http://127.0.0.1:5173/setup/cloud"})
    result = driver("POST", path + "/execute/sync", {
        "script": "return Array.from(document.querySelectorAll('nav[aria-label=\"Provider setup guides\"] a'), a => a.hash)",
        "args": [],
    })
    assert result == ["#aws", "#gcp", "#azure", "#coreweave", "#lambda", "#runpod"], result
    guide_link = "nav[aria-label='Provider setup guides'] a[href='#gcp']"
    link = driver("POST", path + "/element", {"using": "css selector", "value": guide_link})
    driver("POST", path + "/element/" + next(iter(link.values())) + "/click", {})
    # Safari can acknowledge the click before the hash change and the guide render.
    driver("POST", path + "/timeouts", {"implicit": 10000})
    driver("POST", path + "/element", {"using": "css selector", "value": guide_link + "[aria-current='location']"})
    fragment = driver("POST", path + "/execute/sync", {"script": "return window.location.hash", "args": []})
    assert fragment == "#gcp", f"Expected the Google Cloud guide, got URL fragment {fragment!r}"
    print("Provider guide navigation passed in Safari", session["capabilities"]["browserVersion"])
finally:
    driver("DELETE", path)
