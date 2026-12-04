import concurrent.futures
import hashlib
import json
import sqlite3
import time
import urllib.parse
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DATABASE = ROOT / "data" / "wise.db"
CATALOG = ROOT / "locations.json"
REPORT = Path(r"C:\Users\ledlu\.copilot\session-state\92e501ff-9e28-4091-be00-8070cebf706a\files\gallery-expansion-report.json")
USER_AGENT = "WSE-Adventures/1.0 (licensed destination photography)"


def commons_request(params):
    query = urllib.parse.urlencode(params)
    request = urllib.request.Request(
        "https://commons.wikimedia.org/w/api.php?" + query,
        headers={"User-Agent": USER_AGENT},
    )
    with urllib.request.urlopen(request, timeout=15) as response:
        return json.load(response)


def strip_markup(value, maximum=None):
    if not value:
        return ""
    text = str(value)
    for old, new in (
        ("&amp;", "&"), ("&#39;", "'"), ("&quot;", '"'),
        ("<br>", " "), ("<br/>", " "), ("<br />", " "),
    ):
        text = text.replace(old, new)
    while "<" in text and ">" in text:
        start = text.find("<")
        end = text.find(">", start)
        if end < 0:
            break
        text = text[:start] + " " + text[end + 1:]
    text = " ".join(text.split())
    return text[:maximum] if maximum else text


def verify_image(url):
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT}, method="HEAD")
    try:
        with urllib.request.urlopen(request, timeout=12) as response:
            content_type = response.headers.get("Content-Type", "")
            return 200 <= response.status < 400 and content_type.startswith("image/")
    except Exception:
        return False


def candidate_from_page(place, page):
    info = (page.get("imageinfo") or [{}])[0]
    metadata = info.get("extmetadata") or {}
    image_url = info.get("url") or ""
    thumbnail_url = info.get("thumburl") or ""
    source_url = info.get("descriptionurl") or ""
    license_url = metadata.get("LicenseUrl", {}).get("value") or ""
    license_name = strip_markup(metadata.get("LicenseShortName", {}).get("value"), 100)

    if not (
        image_url.startswith("https://upload.wikimedia.org/")
        and thumbnail_url.startswith(("https://thumb.wikimedia.org/", "https://upload.wikimedia.org/"))
        and source_url.startswith("https://commons.wikimedia.org/")
        and license_url.startswith("https://")
        and license_name
    ):
        return None

    sha1 = info.get("sha1") or ""
    if not sha1 or not all(char in "0123456789abcdef" for char in sha1.lower()):
        return None

    width = int(info.get("width") or 0)
    height = int(info.get("height") or 0)
    if width < 640 or height < 360:
        return None

    title = strip_markup(str(page.get("title") or "").replace("File:", "", 1), 240)
    return {
        "title": title,
        "description": strip_markup(metadata.get("ImageDescription", {}).get("value"), 500),
        "photographer": strip_markup(metadata.get("Artist", {}).get("value"), 240),
        "sourceName": "Wikimedia Commons",
        "sourceUrl": source_url,
        "license": license_name,
        "licenseUrl": license_url,
        "imageUrl": image_url,
        "thumbnailUrl": thumbnail_url,
        "width": width,
        "height": height,
        "imageHash": sha1.lower(),
    }


def search_candidates(place):
    name = str(place["name"]).strip()
    params = {
        "action": "query",
        "format": "json",
        "generator": "search",
        "gsrsearch": f'"{name}" filetype:bitmap',
        "gsrnamespace": "6",
        "gsrlimit": "50",
        "prop": "imageinfo",
        "iiprop": "url|extmetadata|size|sha1",
        "iiurlwidth": "1600",
    }
    try:
        payload = commons_request(params)
    except Exception:
        params["gsrsearch"] = f"{name} filetype:bitmap"
        payload = commons_request(params)

    pages = list((payload.get("query") or {}).get("pages", {}).values())
    candidates = []
    name_fold = name.casefold()
    for page in pages:
        candidate = candidate_from_page(place, page)
        if not candidate:
            continue
        title_fold = candidate["title"].casefold()
        description_fold = candidate["description"].casefold()
        if name_fold not in title_fold and name_fold not in description_fold:
            continue
        candidates.append(candidate)
    return candidates


def geosearch_candidates(place):
    params = {
        "action": "query",
        "format": "json",
        "generator": "geosearch",
        "ggscoord": f'{place["latitude"]}|{place["longitude"]}',
        "ggsradius": "10000",
        "ggsnamespace": "6",
        "ggslimit": "50",
        "prop": "imageinfo",
        "iiprop": "url|extmetadata|size|sha1",
        "iiurlwidth": "1600",
    }
    try:
        payload = commons_request(params)
    except Exception:
        return []
    pages = list((payload.get("query") or {}).get("pages", {}).values())
    return [candidate for page in pages if (candidate := candidate_from_page(place, page))]


def main():
    places = json.loads(CATALOG.read_text(encoding="utf-8"))
    limit = int(__import__("os").environ.get("GALLERY_LIMIT", "0") or "0")
    if limit > 0:
        places = places[:limit]
    connection = sqlite3.connect(DATABASE, timeout=60)
    connection.execute("PRAGMA busy_timeout=60000")
    connection.execute("PRAGMA journal_mode=WAL")

    global_hashes = {
        row[0] for row in connection.execute(
            "SELECT image_hash FROM gallery_photos WHERE image_hash IS NOT NULL"
        )
    }
    existing_by_location = {}
    for location_id, count in connection.execute(
        "SELECT location_id, COUNT(*) FROM gallery_photos GROUP BY location_id"
    ):
        existing_by_location[location_id] = count

    report = []
    complete = 0
    new_total = 0
    preserved_total = sum(existing_by_location.values())

    for index, place in enumerate(places, 1):
        location_id = place["id"]
        existing_count = existing_by_location.get(location_id, 0)
        if existing_count >= 20:
            report.append({
                "locationId": location_id,
                "name": place["name"],
                "existingPreserved": existing_count,
                "newAdded": 0,
                "total": existing_count,
            })
            complete += 1
            continue

        needed = 20 - existing_count
        candidates = search_candidates(place)
        if len(candidates) < needed:
            geosearch = geosearch_candidates(place)
            seen = {candidate["imageHash"] for candidate in candidates}
            candidates.extend(candidate for candidate in geosearch if candidate["imageHash"] not in seen)

        next_order_row = connection.execute(
            "SELECT COALESCE(MAX(display_order), -1) + 1 FROM gallery_photos WHERE location_id = ?",
            (location_id,),
        ).fetchone()
        next_order = int(next_order_row[0])
        featured_exists = connection.execute(
            "SELECT 1 FROM gallery_photos WHERE location_id = ? AND is_featured = 1 LIMIT 1",
            (location_id,),
        ).fetchone()

        added = 0
        verified = []
        for candidate in candidates:
            if added >= needed:
                break
            image_hash = candidate["imageHash"]
            if image_hash in global_hashes:
                continue
            if not verify_image(candidate["imageUrl"]) or not verify_image(candidate["thumbnailUrl"]):
                continue
            photo_id = hashlib.sha1(
                f'{location_id}:{image_hash}:{time.time_ns()}'.encode("utf-8")
            ).hexdigest()
            is_featured = 0 if featured_exists or existing_count or added else 1
            connection.execute(
                """INSERT INTO gallery_photos (
                    id, location_id, image_url, thumbnail_url, storage_key,
                    title, description, photographer, source_name, source_url,
                    license, license_url, category, image_hash, review_status,
                    is_featured, display_order, image_width, image_height, uploaded_at
                ) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, '', ?, 'verified', ?, ?, ?, ?, CURRENT_TIMESTAMP)""",
                (
                    photo_id, location_id, candidate["imageUrl"], candidate["thumbnailUrl"],
                    candidate["title"], candidate["description"], candidate["photographer"],
                    candidate["sourceName"], candidate["sourceUrl"], candidate["license"],
                    candidate["licenseUrl"], image_hash, is_featured, next_order + added,
                    candidate["width"], candidate["height"],
                ),
            )
            global_hashes.add(image_hash)
            verified.append(candidate["sourceUrl"])
            added += 1

        if added:
            connection.commit()
        new_total += added
        total = existing_count + added
        if total >= 20:
            complete += 1
        report.append({
            "locationId": location_id,
            "name": place["name"],
            "existingPreserved": existing_count,
            "newAdded": added,
            "total": total,
        })
        if index % 25 == 0 or index == len(places):
            connection.commit()
            print(
                f"progress={index}/{len(places)} complete={complete} "
                f"existing={preserved_total} new={new_total}",
                flush=True,
            )

    connection.commit()
    report_path = REPORT
    report_path.write_text(json.dumps({
        "generatedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "destinations": len(places),
        "destinationsWith20": complete,
        "existingPreserved": preserved_total,
        "newAdded": new_total,
        "totalVerified": preserved_total + new_total,
        "perDestination": report,
    }, indent=2), encoding="utf-8")
    connection.close()
    print(
        f"finished destinations={len(places)} complete={complete} "
        f"existing={preserved_total} new={new_total} "
        f"report={report_path}",
        flush=True,
    )


if __name__ == "__main__":
    main()
