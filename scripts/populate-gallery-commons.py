import concurrent.futures
import email.utils
import hashlib
import json
import os
import sqlite3
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DATABASE = ROOT / "data" / "wise.db"
CATALOG = ROOT / "locations.json"
REPORT = Path(os.environ.get("GALLERY_REPORT", ROOT / "data" / "gallery-expansion-report.json"))
USER_AGENT = "WSE-Adventures/1.0 (licensed destination photography)"
last_commons_request_at = 0.0
image_check_cooldown_until = 0.0


def retry_delay_seconds(retry_after, attempt):
    if retry_after:
        try:
            return max(0.0, float(retry_after))
        except ValueError:
            try:
                retry_time = email.utils.parsedate_to_datetime(retry_after).timestamp()
                return max(0.0, retry_time - time.time())
            except (TypeError, ValueError, OverflowError):
                pass
    return 5.0 * (attempt + 1)


def commons_request(params):
    global last_commons_request_at
    params = {**params, "maxlag": "5"}
    query = urllib.parse.urlencode(params)
    request = urllib.request.Request(
        "https://commons.wikimedia.org/w/api.php?" + query,
        headers={"User-Agent": USER_AGENT},
    )
    for attempt in range(3):
        wait = max(0.0, 1.0 - (time.time() - last_commons_request_at))
        if wait:
            time.sleep(wait)
        last_commons_request_at = time.time()
        try:
            with urllib.request.urlopen(request, timeout=15) as response:
                payload = json.load(response)
            api_error = payload.get("error")
            if api_error:
                code = api_error.get("code", "")
                if attempt < 2 and code in ("maxlag", "readonly", "ratelimited", "cirrussearch-too-busy-error"):
                    time.sleep(2.0 * (attempt + 1))
                    continue
                raise RuntimeError(f"Wikimedia Commons API error: {api_error.get('info') or code}")
            return payload
        except urllib.error.HTTPError as error:
            if attempt < 2 and error.code in (429, 500, 502, 503, 504):
                retry_after = error.headers.get("Retry-After", "")
                delay = retry_delay_seconds(retry_after, attempt) if error.code == 429 else 1.0 * (attempt + 1)
                time.sleep(delay)
                continue
            raise
    raise RuntimeError("Wikimedia Commons photo lookup failed after retries.")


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
    global image_check_cooldown_until
    if time.time() < image_check_cooldown_until:
        return False
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT}, method="HEAD")
    for attempt in range(3):
        try:
            with urllib.request.urlopen(request, timeout=12) as response:
                content_type = response.headers.get("Content-Type", "")
                return 200 <= response.status < 400 and content_type.startswith("image/")
        except urllib.error.HTTPError as error:
            if attempt < 2 and error.code in (429, 500, 502, 503, 504):
                delay = retry_delay_seconds(error.headers.get("Retry-After", ""), attempt) if error.code == 429 else 1.0 * (attempt + 1)
                if error.code == 429 and delay > 30:
                    image_check_cooldown_until = time.time() + delay
                    print(
                        f"image verification deferred for {int(delay)} seconds by Wikimedia Commons: "
                        f"{urllib.parse.urlsplit(url).netloc}",
                        flush=True,
                    )
                    return False
                time.sleep(delay)
                continue
            print(f"image verification failed with HTTP {error.code}: {urllib.parse.urlsplit(url).netloc}", flush=True)
            return False
        except (urllib.error.URLError, TimeoutError) as error:
            if attempt < 2:
                time.sleep(1.0 * (attempt + 1))
                continue
            print(f"image verification failed: {error}", flush=True)
            return False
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
        "list": "search",
        "srsearch": f'filetype:bitmap "{name}"',
        "srnamespace": "6",
        "srlimit": "50",
    }
    results = commons_request(params).get("query", {}).get("search", [])
    if not results:
        return []
    image_params = {
        "action": "query",
        "format": "json",
        "pageids": "|".join(str(page["pageid"]) for page in results),
        "prop": "imageinfo",
        "iiprop": "url|extmetadata|size|sha1",
        "iiurlwidth": "1600",
    }
    payload = commons_request(image_params)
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
        "list": "geosearch",
        "gscoord": f'{place["latitude"]}|{place["longitude"]}',
        "gsradius": "10000",
        "gsnamespace": "6",
        "gslimit": "50",
    }
    results = commons_request(params).get("query", {}).get("geosearch", [])
    if not results:
        return []
    image_params = {
        "action": "query",
        "format": "json",
        "pageids": "|".join(str(page["pageid"]) for page in results),
        "prop": "imageinfo",
        "iiprop": "url|extmetadata|size|sha1",
        "iiurlwidth": "1600",
    }
    payload = commons_request(image_params)
    pages = list((payload.get("query") or {}).get("pages", {}).values())
    return [candidate for page in pages if (candidate := candidate_from_page(place, page))]


def main():
    places = json.loads(CATALOG.read_text(encoding="utf-8"))
    selected_ids = {
        location_id.strip()
        for location_id in os.environ.get("GALLERY_LOCATION_IDS", "").split(",")
        if location_id.strip()
    }
    if selected_ids:
        places = [place for place in places if place["id"] in selected_ids]
    limit = int(os.environ.get("GALLERY_LIMIT", "0") or "0")
    if limit > 0:
        places = places[:limit]
    connection = sqlite3.connect(DATABASE, timeout=60)
    connection.execute("PRAGMA busy_timeout=60000")
    connection.execute("PRAGMA journal_mode=WAL")

    global_hashes = {
        row[0] for row in connection.execute(
            """SELECT image_hash FROM gallery_photos WHERE image_hash IS NOT NULL
            UNION SELECT image_hash FROM location_display_photos WHERE image_hash IS NOT NULL"""
        )
    }
    existing_by_location = {}
    verified_by_location = {}
    for location_id, count, verified in connection.execute(
        """SELECT location_id, COUNT(*),
            SUM(CASE WHEN review_status = 'verified' THEN 1 ELSE 0 END)
            FROM gallery_photos GROUP BY location_id"""
    ):
        existing_by_location[location_id] = count
        verified_by_location[location_id] = verified or 0

    report = []
    complete = 0
    new_total = 0
    preserved_total = sum(existing_by_location.values())

    for index, place in enumerate(places, 1):
        location_id = place["id"]
        existing_count = existing_by_location.get(location_id, 0)
        verified_count = verified_by_location.get(location_id, 0)
        if verified_count >= 20:
            report.append({
                "locationId": location_id,
                "name": place["name"],
                "existingPreserved": existing_count,
                "newAdded": 0,
                "total": verified_count,
            })
            complete += 1
            continue

        needed = 20 - verified_count
        try:
            candidates = search_candidates(place)
        except (RuntimeError, urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
            print(f"name-based photo search failed for {place['name']}: {error}", flush=True)
            candidates = []
        if len(candidates) < needed:
            try:
                geosearch = geosearch_candidates(place)
            except (RuntimeError, urllib.error.URLError, TimeoutError, json.JSONDecodeError) as error:
                print(f"geosearch fallback failed for {place['name']}: {error}", flush=True)
                geosearch = []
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
            if not verify_image(candidate["thumbnailUrl"]):
                continue
            photo_id = hashlib.sha1(
                f'{location_id}:{image_hash}:{time.time_ns()}'.encode("utf-8")
            ).hexdigest()
            is_featured = 0 if featured_exists or added else 1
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
        total = verified_count + added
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
    report_path.parent.mkdir(parents=True, exist_ok=True)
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
