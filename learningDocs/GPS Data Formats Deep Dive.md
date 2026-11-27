#gps #geospatial #file-formats #gpx #kml #geojson 
# GPS Data Formats Deep Dive

> [!abstract] What this note covers
> Everything on the data side of a GPS recorder and navigator app, built up from first principles:
> 1. The geodesy, GNSS and encoding fundamentals that every format silently assumes.
> 2. A deep dive into each interchange format worth knowing: GPX, KML/KMZ, GeoJSON, FIT, TCX, NMEA 0183, IGC, and the long tail.
> 3. How to compare them, choose, and design your own profile on top of a standard.
> 4. How to design the internal storage that records, compacts, indexes and serves tracks on a phone.
> 5. Short pointers on single-location share encodings, for completeness.
>
> Numbers marked **measured** come from a synthetic 10 hour, 1 Hz walking track (36,000 points with correlated GNSS-like noise), encoded with Python on 2026-11-07. Treat them as order-of-magnitude guides; real tracks compress a little differently.

> [!tip] Reading order
> Part 1 is the foundation and assumes nothing. If you already know a topic, skim its callouts. Parts 3 to 10 are per-format references to come back to. Part 12 is where the interchange decision gets made, and Part 13 is the storage design.

## Contents

- [[#Part 0 - The map of the territory]]
- [[#Part 1 - Fundamentals]]
- [[#Part 2 - How to judge an interchange format]]
- [[#Part 3 - GPX]]
- [[#Part 4 - KML and KMZ]]
- [[#Part 5 - GeoJSON]]
- [[#Part 6 - FIT]]
- [[#Part 7 - TCX]]
- [[#Part 8 - NMEA 0183 and the receiver-side family]]
- [[#Part 9 - IGC]]
- [[#Part 10 - The long tail]]
- [[#Part 11 - Comparing everything]]
- [[#Part 12 - Choosing and designing your interchange]]
- [[#Part 13 - Internal storage]]
- [[#Part 14 - Import and export security checklist]]
- [[#Part 15 - Pointers on single-location share encodings]]
- [[#Part 16 - Glossary]]
- [[#Part 17 - References]]

---

## Part 0 - The map of the territory

Location data moves through four layers in an app like yours. Each layer has its own family of formats, and most confusion comes from mixing them up.

```mermaid
flowchart LR
    RX[GNSS chip and OS location stack] -->|fixes via NMEA, UBX, platform APIs| APP[Your app]
    APP -->|append while recording| DB[(Internal store)]
    DB -->|export| X[Interchange files: GPX, KML/KMZ, GeoJSON, FIT]
    EXT[Other apps and devices] -->|import GPX, KML, KMZ, GeoJSON, FIT, TCX, CSV| APP
    DB -->|one place| P[Share encodings: geo URI, links, grid codes]
```

| Layer | Job | Formats |
|---|---|---|
| Receiver output | Raw or near-raw positioning data from the GNSS chip | NMEA 0183, u-blox UBX, RTCM 3 (corrections), RINEX (raw observations), platform location APIs |
| Interchange | Move collections of waypoints, routes and tracks between apps and devices | GPX, KML/KMZ, GeoJSON, FIT, TCX, IGC; legacy (LOC, OziExplorer, Garmin GDB); GIS formats (Shapefile, GML, CSV with WKT) |
| Internal storage | Record safely, query fast, edit, sync, compact | SQLite (optionally SpatiaLite), GeoPackage, custom chunked binary, key-value stores; tile containers for maps (MBTiles, PMTiles) |
| Single-place sharing | Hand one location to a person or another app | geo: URI, https deep links, encoded polylines, Plus Codes, DIGIPIN, geohash, what3words, MGRS/UTM |

> [!note] The single most useful idea in this note
> Interchange formats and storage formats optimise for opposite things. Interchange wants to be understood by strangers: standard, self-explanatory, tolerant. Storage wants to be fast, compact, crash-safe and evolvable by you alone. Pick them separately and convert at the boundary.

---

## Part 1 - Fundamentals

### 1.1 What a position actually is

**The Earth is not a sphere.** For positioning it is modelled as an *oblate ellipsoid*: a sphere squashed at the poles. The ellipsoid used by GPS and by every interchange format in this note is **WGS84**:

| Parameter | Value |
|---|---|
| Semi-major axis a (equatorial radius) | 6,378,137.0 m |
| Inverse flattening 1/f | 298.257223563 |
| Semi-minor axis b (polar radius, derived) | 6,356,752.314 m |
| a minus b | about 21.4 km |
| First eccentricity squared e² | 0.00669438 |

**Latitude** (φ, "phi") is the angle between the equatorial plane and the line *perpendicular to the ellipsoid surface* at your location. This is *geodetic* latitude. It is not the angle measured from the Earth's centre (that is *geocentric* latitude, which differs by up to about 0.19° at 45°). Every GPS format uses geodetic latitude.

**Longitude** (λ, "lambda") is the angle east of the prime meridian. The WGS84 prime meridian (the IERS Reference Meridian) runs about 100 m east of the historic Greenwich transit circle, which is why a phone standing on the brass Greenwich line reads about 0.0015° W.

Conventions:
- Latitude runs from -90 to +90, positive north.
- Longitude runs from -180 to +180, positive east. -180 and +180 are the same meridian, the *antimeridian*.
- Almost every format uses decimal degrees.

**Notations you will have to parse:**

| Notation | Example (Taj Mahal gate) | Where you see it |
|---|---|---|
| Decimal degrees (DD) | 27.175015, 78.042155 | GPX, KML, GeoJSON, APIs |
| Degrees and decimal minutes (DDM) | 27° 10.5009' N, 78° 02.5293' E | NMEA 0183, IGC, marine and aviation |
| Degrees, minutes, seconds (DMS) | 27° 10' 30.05" N, 78° 02' 31.76" E | Paper maps, EXIF photo tags, humans |

Conversion is mechanical: DD = degrees + minutes/60 + seconds/3600, with the sign taken from the hemisphere letter (S and W are negative).

```python
def dms_to_dd(deg, minutes=0.0, seconds=0.0, hemi="N"):
    dd = abs(deg) + minutes / 60 + seconds / 3600
    return -dd if hemi in "SW" or deg < 0 else dd

def dd_to_ddm(dd):
    d = int(abs(dd))
    m = (abs(dd) - d) * 60
    return d, m   # the caller adds the hemisphere letter from the sign
```

> [!warning] Parsing pitfalls
> - "27 10.5009" is not 27.105009. NMEA-style ddmm.mmmm read as decimal degrees is the classic "my track is in the sea" bug.
> - A negative sign *and* an S or W letter means someone double-negated. Pick one rule and reject ambiguous input.
> - Minutes or seconds of 60 or more are invalid, not a carry.
> - Longitude 180 and -180 are the same place; normalise to one (GPX requires -180 ≤ lon < 180).
> - At the poles longitude is undefined, so any value is "correct".

**The antimeridian** (±180°) breaks naive code. A line from 179.9° to -179.9° is 0.2° long, but a naive renderer draws it 359.8° the wrong way round the world, and a naive bounding box becomes the whole planet. There are two strategies:
- Split geometries at ±180, which is what GeoJSON's RFC asks for.
- Store longitudes continuously internally (allow 180.1) and normalise only on export.

Bounding boxes that cross the antimeridian are written with west > east.

### 1.2 Datums and reference frames

A **datum** (geodetic reference frame) is an ellipsoid *plus* the way it is anchored to the real Earth: where its centre sits, how its axes point, and the physical survey stations that realise it. The same numbers in a different datum are a different place on the ground.

- **WGS84** is maintained by the US National Geospatial-Intelligence Agency, and it is what GPS broadcasts. It has been re-realised several times (G730, G873, G1150, G1674, G1762, G2139, and newer) to stay aligned with the international scientific frame **ITRF** to within centimetres. For consumer navigation, "WGS84", "ITRF" and "what my phone says" are the same thing.
- **Plates move.** In a global frame, a fixed rock in India drifts a few centimetres per year north-east with the Indian plate. That is irrelevant for navigation. It is why surveyors attach an *epoch* to coordinates, and why Europe uses a plate-fixed frame (ETRS89).
- **Legacy local datums** were built on regional ellipsoids:
  - Everest 1830 for older Survey of India topographic sheets.
  - NAD27 in North America.
  - ED50 in Europe.
  - The Tokyo datum in Japan.

  Offsets from these to WGS84 run from tens to hundreds of metres. If a user types coordinates off an old paper map, ask which datum. Every modern interchange format assumes WGS84 and has no field to say otherwise; the GPX schema states WGS84 for every coordinate.
- **China** is a special case. Domestic map providers use an obfuscated system called GCJ-02, and Baidu adds a further variant, BD-09. Coordinates copied from those maps are offset from WGS84 by up to several hundred metres. Never store them as if they were WGS84.

**EPSG codes** name coordinate reference systems (CRS):

| Code | Meaning |
|---|---|
| EPSG:4326 | WGS84 geographic 2D (latitude, longitude in degrees) |
| EPSG:4979 | WGS84 geographic 3D (adds ellipsoidal height) |
| EPSG:4978 | WGS84 geocentric: Earth-centred X, Y, Z in metres ("ECEF") |
| EPSG:3857 | Web Mercator, the projection behind slippy maps |
| OGC:CRS84 | Same datum as 4326 but longitude first; this is what GeoJSON means |

> [!warning] Axis order chaos
> The official EPSG:4326 definition puts **latitude first**. Most software and most formats (KML, GeoJSON, and WKT in practice) put **longitude first**, treating it like x,y. Standards bodies later created CRS84 to name the lon,lat order explicitly. The result is that every geospatial developer has swapped lat and lon at least once. Part 11 has a table of who uses which order. Internally, never store an anonymous pair; use named fields.

### 1.3 Heights: there are at least four kinds of "altitude"

This is the topic most GPS apps get wrong. It causes errors of 50 to 100 m around India.

```text
                    P  (you, standing on a hill)
                    |
                    |  H  orthometric height ("metres above sea level")
                    |
  ~~~~~~~~~~~~~~~~~~+~~~~~~~~~~~~~~~~~~  geoid (mean sea level surface, defined by gravity)
                    |
                    |  N  geoid undulation (drawn positive here; mostly negative around India)
                    |
  ------------------+------------------  WGS84 ellipsoid (pure geometry)

  h = H + N      h is the ellipsoidal height that GNSS computes natively
```

- **Ellipsoidal height h** is the distance above the WGS84 ellipsoid along its normal. GNSS computes this natively. It has no physical meaning: water does not flow "downhill" in h.
- **The geoid** is the surface of equal gravity potential that best matches mean sea level, extended under the continents. It undulates between roughly -107 m and +86 m relative to the ellipsoid. The deepest low on Earth, the **Indian Ocean Geoid Low**, sits just south of India, and across the subcontinent N is mostly negative by tens of metres.
- **Orthometric height H** is, for practical purposes, height above mean sea level (MSL). Maps, signboards and summit registers show this.
- The relation is $h = H + N$, so $H = h - N$.
- **Geoid models** supply N:
  - EGM96 (1996) is still referenced by KML and by many devices.
  - EGM2008 has a much finer grid; its differences from EGM96 reach metres in rugged terrain.

  The model is part of the data: an MSL height converted with EGM96 and one converted with EGM2008 can disagree.
- **Barometric altitude** comes from a pressure sensor. It is excellent for *relative* changes (climb rate, elevation gain) because it is smooth. Its absolute value drifts with the weather, about 8 m per hPa near sea level. Good watches fuse baro (for shape) with GNSS (for absolute level).
- **Pressure altitude** is barometric altitude computed against the standard atmosphere (1013.25 hPa) rather than local pressure. Aviation and the IGC gliding format use it. A common approximation is $h_p \approx 44330.8 \left(1 - (p/1013.25)^{0.190263}\right)$ m.
- **DEM elevation** is ground height looked up from a digital elevation model such as SRTM or Copernicus GLO-30. Servers use it to "correct" noisy GNSS elevation. SRTM is referenced to EGM96 and Copernicus GLO-30 to EGM2008, so mixing them introduces a model mismatch.
- **Height above ground (AGL)** matters for drones and aviation.

What platforms and formats hand you:

| Source | What "altitude" means |
|---|---|
| Android `Location.getAltitude()` | Ellipsoidal height (WGS84) |
| Android `Location.getMslAltitudeMeters()` (API 34+) | MSL height, converted by the platform |
| iOS `CLLocation.altitude` | MSL height |
| iOS `CLLocation.ellipsoidalAltitude` (iOS 15+) | Ellipsoidal height |
| NMEA GGA sentence | MSL height, plus N in a separate field |
| GPX `ele` | Unspecified; the intent is MSL |
| KML with `altitudeMode` absolute | MSL (the spec uses the EGM96 geoid) |
| GeoJSON third coordinate | Ellipsoidal height (stated in RFC 7946) |

> [!danger] The 50 to 100 m elevation bug
> Take Android's raw `getAltitude()`, write it into GPX `ele`, and open the file in any other app: every point is off by |N|, which around India is tens of metres. Users then see "my summit is 60 m lower than the signboard". The fix is to store ellipsoidal height plus a note of the geoid model, and convert on export to whatever the target format expects. Part 13 bakes this into the schema.

### 1.4 Map projections, and why files mostly avoid them

A **projection** maps the curved ellipsoid onto a flat plane. Every projection distorts something: area, shape, distance or direction.

- **Web Mercator (EPSG:3857)** is what slippy-map tiles use. It preserves local angles, inflates area enormously towards the poles, and is cut off at about ±85.05° latitude so the world becomes a square.
- **UTM (Universal Transverse Mercator)** splits the world into 60 zones, each 6° of longitude wide, and gives each a metric grid. Topographic maps, search-and-rescue teams and militaries use it, along with its grid-reference form, MGRS. India spans zones 42 to 47.
- **Interchange formats store geographic latitude and longitude**, not projected coordinates. Geographic coordinates are anchored to the datum and neutral to how you display them; projection happens at render time. GIS formats (Shapefile, GML, GeoPackage) *can* store projected coordinates with a declared CRS, which is why importers must check and reproject.
- **Local tangent plane (ENU: east, north, up).** For computations over a few kilometres, convert to metres around a reference point. The quick (equirectangular) version, with angles in radians, is:
  - $x = R\,\Delta\lambda \cos\varphi_0$
  - $y = R\,\Delta\varphi$

  Use this for simplification, smoothing and distance-to-segment maths. Doing those in raw degrees is wrong because a degree of longitude shrinks with latitude.

Metres per degree on WGS84 (**measured**):

| Latitude | 1° of latitude | 1° of longitude |
|---|---|---|
| 0° | 110,574 m | 111,320 m |
| 15° | 110,649 m | 107,551 m |
| 27° | 110,804 m | 99,255 m |
| 34° | 110,922 m | 92,385 m |
| 45° | 111,132 m | 78,847 m |
| 60° | 111,412 m | 55,800 m |
| 75° | 111,618 m | 28,902 m |

### 1.5 Distance, bearing, and "how far off the route am I"

There are three kinds of line between two points:
- A **great circle** is the shortest path on a sphere.
- A **geodesic** is the shortest path on the ellipsoid (the real answer).
- A **rhumb line** (loxodrome) holds a constant compass bearing. It is longer, but easy to steer, which is why marine navigation uses it.

**Haversine** (spherical, mean radius R = 6,371,008.8 m) is the workhorse. Its error against the ellipsoid is up to about 0.5%, which is fine for track distances but not for surveying.

$$a = \sin^2\!\left(\frac{\Delta\varphi}{2}\right) + \cos\varphi_1 \cos\varphi_2 \sin^2\!\left(\frac{\Delta\lambda}{2}\right), \qquad d = 2R\,\arcsin\!\left(\sqrt{a}\right)$$

**Initial bearing** from point 1 to point 2:

$$\theta = \operatorname{atan2}\left(\sin\Delta\lambda \cos\varphi_2,\; \cos\varphi_1 \sin\varphi_2 - \sin\varphi_1 \cos\varphi_2 \cos\Delta\lambda\right)$$

**Cross-track and along-track distance** are the core of route following. Take a path from A to B and your position P. Let $\delta_{AP}$ be the angular distance from A to P, $\theta_{AP}$ the bearing from A to P, and $\theta_{AB}$ the bearing from A to B:

$$d_{xt} = R\,\arcsin\!\left(\sin\delta_{AP}\,\sin(\theta_{AP} - \theta_{AB})\right), \qquad d_{at} = R\,\arccos\!\left(\frac{\cos\delta_{AP}}{\cos(d_{xt}/R)}\right)$$

$d_{xt}$ is how far you are off the line, and its sign tells you which side. $d_{at}$ is how far along the line you are. Off-route detection, "distance remaining" and ETA are all built from these two.

**Ellipsoidal geodesics.** Vincenty's 1975 formulae are classic but can fail to converge for nearly antipodal points. Karney's 2013 algorithm (GeographicLib, available in most languages) is robust and accurate to nanometres. Use it anywhere 0.5% matters.

**The equirectangular approximation** (project to the local plane, then use Pythagoras) is accurate to well under a metre over a few kilometres and is much cheaper. That makes it ideal for per-fix computations on a phone.

```python
import math
R = 6371008.8

def haversine(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(math.sqrt(a))

def equirect(lat1, lon1, lat2, lon2):
    x = math.radians(lon2 - lon1) * math.cos(math.radians((lat1 + lat2) / 2))
    y = math.radians(lat2 - lat1)
    return R * math.hypot(x, y)
```

### 1.6 Precision versus accuracy

- **Accuracy** is how close a measurement is to the truth:
  - Phone GNSS in open sky: roughly 3 to 5 m.
  - Dual-frequency phones: 1 to 3 m.
  - Urban canyons: 10 to 30 m or worse.
  - RTK survey receivers: 1 to 2 cm.
- **Precision** is how finely you write the number. Writing more digits than your accuracy supports is not wrong, just wasteful; writing fewer throws data away.

Decimal places of a degree, in metres (**measured**):

| Decimals | Latitude step | Longitude step at equator | Longitude step at 27° N |
|---|---|---|---|
| 4 | 11.06 m | 11.13 m | 9.93 m |
| 5 | 1.11 m | 1.11 m | 0.99 m |
| 6 | 0.11 m | 0.11 m | 0.10 m |
| 7 | 1.1 cm | 1.1 cm | 1.0 cm |
| 8 | 1.1 mm | 1.1 mm | 1.0 mm |

Binary representations (**measured**):

| Representation | Resolution | Notes |
|---|---|---|
| float32 degrees | about 0.21 m at lat 27°, 0.76 m at lon 78°, 1.7 m near lon 180° | Lossy, and the resolution depends on the value. Do not store coordinates as float32 |
| float64 degrees | well below a micrometre | Safe; 8 bytes each |
| int32 × 1e7 ("e7") | 1.1 cm | ±1,800,000,000 fits in int32 (max 2,147,483,647). Used by OpenStreetMap tooling, MAVLink and many apps |
| int32 semicircles (Garmin FIT) | 180 / 2³¹ degrees ≈ 8.4e-8° ≈ 9.3 mm | Uses the full int32 range for ±180° |
| int32 × 1e6 | 11 cm | Enough for consumer GNSS, and cheaper to compress |

> [!tip] Rules of thumb
> - Export 6 decimals for GNSS-grade data. Export 7 if your store is e7 and you want bit-exact round trips. More than 8 is fake precision.
> - For elevation, 0.1 m is plenty for GNSS and 1 cm for barometric data.
> - For time, use milliseconds.

### 1.7 GNSS in one sitting

**Constellations** (GNSS stands for Global Navigation Satellite Systems):

| System | Operator | Coverage |
|---|---|---|
| GPS | USA | Global |
| GLONASS | Russia | Global |
| Galileo | European Union | Global |
| BeiDou | China | Global |
| QZSS | Japan | Regional (Asia-Oceania); augments GPS |
| NavIC (IRNSS) | India | Regional (India and about 1,500 km around it) |

Modern phone chips track several constellations at once. Since about 2018 many phones are **dual-frequency** (L1 plus L5/E5a), which cancels most ionospheric error and copes better with multipath.

**How a fix works.**
1. Each satellite broadcasts its orbit and a precise time.
2. The receiver measures when the signals arrive, which gives a *pseudorange* to each satellite: the true range plus an unknown error from the receiver's own cheap clock.
3. That leaves four unknowns (x, y, z and the receiver's clock bias), so a 3D fix needs at least four satellites. With three, a receiver can assume an altitude and produce a 2D fix.
4. More satellites feed a least-squares or Kalman solution, which also estimates velocity from the Doppler shift.

**Error sources:**
- Satellite clock and orbit errors.
- Ionospheric delay, which depends on frequency.
- Tropospheric delay.
- Multipath: reflections off buildings and cliffs, the dominant error in cities.
- Receiver noise.

**DOP (dilution of precision)** is a pure-geometry multiplier. Satellites spread across the sky give a low DOP; satellites bunched together give a high one. Roughly, position error ≈ DOP × range error.

| DOP | Measures | Relation |
|---|---|---|
| HDOP | Horizontal precision | |
| VDOP | Vertical precision; typically 1.5 to 2 × HDOP, which is why GNSS elevation is noisier than position | |
| PDOP | 3D position | PDOP² = HDOP² + VDOP² |
| TDOP | Time | |
| GDOP | Everything | GDOP² = PDOP² + TDOP² |

**Augmentation:**
- **SBAS** (satellite-based augmentation) broadcasts corrections and integrity data from geostationary satellites, improving accuracy to 1 to 3 m. Systems include WAAS (USA), EGNOS (Europe), MSAS (Japan), **GAGAN** (India), SDCM (Russia) and BDSBAS (China).
- **DGNSS and RTK** take corrections from a nearby base station; RTK uses the carrier phase to reach centimetres. Corrections usually arrive as RTCM 3 messages over the NTRIP protocol (Part 8).
- **PPP** (precise point positioning) uses precise satellite orbits and clocks from a global service, reaching decimetres to centimetres after convergence.
- **A-GNSS** sends assistance data over the network (orbits, time, a coarse position) so a phone gets its first fix in seconds instead of minutes. "Cold", "warm" and "hot" start describe how much the receiver already knows.

**What a phone actually gives you per fix:**
- Latitude and longitude.
- Altitude: ellipsoidal on Android, MSL on iOS (see 1.3).
- Horizontal accuracy in metres. Android defines it as the radius of 68% confidence.
- Vertical accuracy, speed, speed accuracy, bearing and bearing accuracy.
- A UTC timestamp from the fix, and on Android a monotonic elapsed-realtime timestamp.
- The provider: pure GNSS, or a *fused* fix that may come from Wi-Fi or cell towers (no altitude, accuracy of tens to hundreds of metres).
- On Android only: satellite status (`GnssStatus`), NMEA sentences, and since Android 7 raw GNSS measurements.

> [!warning] Things phones do not give you
> Phones report an *accuracy radius in metres*, not HDOP. GPX has fields for HDOP, VDOP and satellite count, but none for accuracy in metres. Do not fake HDOP from accuracy; put the real accuracy in an extension (Part 12).
>
> Speed from the Doppler shift, which is what the platform reports, is far better than speed computed by differencing noisy positions. Record it.

### 1.8 Time

**Time scales:**
- **TAI** is atomic time and runs continuously.
- **UTC** is civil time, kept within a second of the Earth's rotation by inserting *leap seconds*. It has been 37 s behind TAI since 2017.
- **GPS time** has run continuously since 1980-01-06. It equals TAI minus 19 s, so it is **18 s ahead of UTC** (since 2017-01-01). Receivers convert to UTC for you; raw measurements and some binary protocols do not.
- The international metrology conference (CGPM) decided in 2022 to stop adding leap seconds by 2035.
- **Unix time** counts seconds since 1970-01-01 UTC and pretends every day has 86,400 s, i.e. it ignores leap seconds.

**Epochs you will meet** (**measured** offsets):

| Epoch | Date | Offset from the Unix epoch | Used by |
|---|---|---|---|
| Unix | 1970-01-01 | 0 | Android `Location.getTime()` (ms), most APIs |
| GPS | 1980-01-06 | +315,964,800 s | GPS week and seconds-of-week, raw measurements |
| FIT | 1989-12-31 | +631,065,600 s | Garmin FIT timestamps |
| Cocoa / Core Foundation | 2001-01-01 | +978,307,200 s | iOS `Date.timeIntervalSinceReferenceDate` |
| NTP | 1900-01-01 | -2,208,988,800 s | Network Time Protocol |
| Delphi / OLE / spreadsheet serials | 1899-12-30 | -25,569 days | OziExplorer, Excel-style dates |

**Text formats.** ISO 8601 is the family; RFC 3339 is its strict internet profile, which requires a full date, a time, and an offset or `Z`. XML's `xsd:dateTime` lets the offset be omitted, which leaves the time zone *undetermined*. Always write `2026-11-07T03:20:00Z` or `2026-11-07T03:20:00.250Z`.

**Clocks on a device:**
- The *wall clock* (system time) can jump when the network corrects it.
- The *monotonic clock* never jumps: Android's `SystemClock.elapsedRealtimeNanos()`, which is also stamped on each `Location`. Use it to order samples and to compute speeds and durations.
- *GNSS time* in a fix is usually very accurate UTC, but fused fixes may carry device time instead.

**Time zones do not belong in stored data.** Store UTC and work out the local zone at display time from the position; time zone boundary datasets exist for exactly this.

**GPS week number rollover.** Older receivers count weeks in 10 bits: 1024 weeks, about 19.6 years. Rollovers happened in August 1999 and April 2019, and the next one is in November 2038. Old loggers can suddenly report dates 19.6 years in the past.

### 1.9 Geometry vocabulary

The OGC/ISO **Simple Features** model is the shared vocabulary under GeoJSON, WKT/WKB, GeoPackage and PostGIS, and loosely under KML:

| Type | Meaning | GPS app use |
|---|---|---|
| Point | One position | Waypoint |
| LineString | Ordered sequence of ≥2 positions | Track, route geometry |
| LinearRing | Closed LineString (first = last, ≥4 positions) | Polygon boundary |
| Polygon | One exterior ring plus zero or more interior rings (holes) | Area, no-go zone, campsite |
| MultiPoint, MultiLineString, MultiPolygon | Collections of one type | A track with gaps is a MultiLineString |
| GeometryCollection | Mixed bag | Rarely a good idea |

Dimensions:
- **XY**
- **XYZ** adds height.
- **XYM** adds a *measure*: an arbitrary per-vertex value such as time or distance along the line.
- **XYZM** has both.

**WKT** (well-known text) and **WKB** (well-known binary) are the standard encodings, used by databases:

```text
POINT (78.042155 27.175015)
POINT Z (78.042155 27.175015 171.0)
LINESTRING ZM (78.042155 27.175015 171.0 0, 78.042170 27.175040 171.2 1)
POLYGON ((78.0 27.0, 78.1 27.0, 78.1 27.1, 78.0 27.1, 78.0 27.0))
```

Note that x (longitude) comes first. In the LINESTRING ZM example, M holds seconds since the start of the track. WKB is laid out as:
- One byte-order flag.
- A uint32 geometry type: 1 point, 2 linestring, 3 polygon, and so on, plus 1000 for Z, 2000 for M and 3000 for ZM in the ISO variant.
- Raw float64 coordinates.

**Ring orientation** differs by format. GeoJSON (RFC 7946) wants exterior rings counter-clockwise, while Shapefile uses clockwise exteriors. Robust readers normalise rather than trust.

**Validity:** rings must close, must not self-intersect, and holes must lie inside the exterior. Recorded tracks self-intersect constantly; that is fine for LineStrings and illegal for Polygons.

### 1.10 GPS app vocabulary

| Term | Meaning |
|---|---|
| Waypoint / POI / favourite / bookmark / placemark | A single named point |
| Route | A *planned*, ordered list of points to travel through. Usually sparse. A navigator may *recalculate* the path between them on its own road network |
| Route point, via point, shaping point | Points of a route. A via point is a stop or an announcement; a shaping point only bends the calculated path |
| Track | A *recorded* breadcrumb of where you actually went. Dense, timestamped, historical |
| Segment | A continuous span of a track; a new segment starts after signal loss or a pause |
| Course | Fitness-device term: a track plus cue points, followed on a bike computer or watch |
| Course point / cue | A point on a course with an instruction: "turn left", "water", "summit" |
| Activity | Fitness term for a recorded workout: track plus sensors plus laps |
| Geofence | An area that triggers an event when entered or left |
| XTE | Cross-track error: distance off the planned line |
| Off-route | XTE beyond a threshold for long enough |
| Map matching / snapping | Fitting noisy positions onto the road or trail network |

A navigator can use these in three ways:
1. **Go to waypoint:** show bearing and distance to one point.
2. **Follow route:** hand the route points to a routing engine and get turn-by-turn instructions, recalculating when you deviate. Two apps can produce two different paths from the same route.
3. **Follow track:** treat a recorded or drawn line as fixed, and navigate using XTE plus progress along it. Most hiking and off-road apps do this, because trails are often missing from road networks.

### 1.11 Encoding fundamentals for the format chapters

**Text vs binary.** Text formats (XML, JSON, CSV) are self-explanatory, diffable, tolerant, and bloated. Binary formats are compact and fast, but unreadable without tools and a specification.

**XML in ten points:**
1. *Well-formed* means it parses: tags nest and close. *Valid* means it also obeys a schema.
2. There are elements and attributes. GPX puts lat/lon in attributes and everything else in elements.
3. **Namespaces** identify vocabularies by a URI string, and the prefix is arbitrary. `gpxtpx:hr` and `foo:hr` are the same element if both prefixes map to the same URI. Comparison is an exact string match, so `http://` vs `https://`, or a trailing slash, makes a *different* namespace.
4. A *default namespace* (`xmlns="..."`) applies to unprefixed elements but not to attributes.
5. **XSD** (XML Schema) defines structure:
   - `xsd:sequence` means children must appear *in that order*.
   - `minOccurs` and `maxOccurs` set counts.
   - `xsd:any` with `processContents="lax"` allows foreign elements and validates them only if their schema is known.
6. **CDATA** sections (`<![CDATA[ ... ]]>`) hold raw text, typically HTML, without escaping.
7. There are five predefined entities (`&amp; &lt; &gt; &quot; &apos;`), plus numeric character references such as `&#xE9;`.
8. A file has an encoding declaration and an optional byte-order mark (BOM). UTF-8 is the only sane choice.
9. There are three parser models:
   - **DOM** loads the whole tree: simple, but memory-hungry.
   - **SAX** pushes events at you.
   - **StAX / pull parsers** (Android `XmlPullParser`, Go's `encoding/xml` token decoder, Java StAX) let you pull events in a loop.

   Use pull parsing for big tracks.
10. Security: DTDs enable entity-expansion attacks ("billion laughs") and external entities (XXE) that read local files or make network calls. Disable DTD processing when parsing files from strangers (Part 14).

**JSON in five points:**
1. It is specified in RFC 8259. The types are object, array, string, number, true, false and null.
2. Numbers are decimal text, with no NaN or Infinity. Most parsers map them to IEEE doubles, which is plenty for coordinates (15 to 17 significant digits) but not for 64-bit IDs, which are exact only up to 2⁵³.
3. Duplicate keys have undefined behaviour; I-JSON (RFC 7493) forbids them.
4. Whole-document parsers load everything, while streaming parsers (and newline-delimited JSON) handle large data.
5. There are no comments and no schema by default; JSON Schema exists separately.

**Binary building blocks:**
- *Endianness* is the byte order of multi-byte integers. Nearly all current CPUs are little-endian.
- *Fixed-width integers*: int16, int32, int64.
- *Varint (LEB128)* uses 7 bits per byte, with the high bit meaning "more bytes follow". 300 encodes as `AC 02` (**measured**).
- *Zigzag* maps signed numbers to unsigned ones so that small negatives stay small: 0, -1, 1, -2, 2 become 0, 1, 2, 3, 4, and -3 becomes 5, a single byte.
- *Delta encoding* stores differences between consecutive values. Successive GPS fixes differ by tiny amounts, so deltas plus zigzag plus varint shrink a coordinate from 4 bytes to about 1 to 2.
- *Delta-of-delta* applies to timestamps at a steady rate, whose second difference is usually 0.
- *Quantisation* turns floats into scaled integers: degrees × 1e7, metres × 100.
- *Self-describing* binary formats (FIT, CBOR, MessagePack) carry their own field layout. *Schema-driven* ones (Protocol Buffers, FlatBuffers) need the schema to interpret them.

**Compression.**
- DEFLATE is the algorithm inside ZIP, gzip and zlib: three containers, one algorithm.
- zstd is newer, faster, and compresses better. LZ4 is very fast, with modest ratios.
- Text formats compress 8 to 15 times on GPS data (Part 11).
- Structure-aware encoding (deltas) beats generic compression, and the two combine.

**Containers.**
- A **ZIP** file has a local header per entry and a *central directory at the end*. Random access is easy, but streaming readers can be confused. KMZ is a ZIP.
- gzip is a single compressed stream with no file list.

**Integrity.** CRC-16 (FIT), CRC-32 (ZIP, gzip) and CRC-32C (fast in hardware, used by many storage systems) detect accidental corruption. Cryptographic hashes and signatures (IGC's G record) detect tampering.

---

## Part 2 - How to judge an interchange format

Use this checklist to score every format in this note; Part 11 fills it in.

| # | Criterion | Questions to ask |
|---|---|---|
| 1 | Expressiveness | Waypoints, routes, tracks, polygons, folders/hierarchy, attachments? |
| 2 | Per-point data | Time per point? Elevation? Speed, heading, accuracy, heart rate? |
| 3 | Semantic clarity | Is the datum stated? The vertical datum? Units? Time zone rules? |
| 4 | Presentation | Colours, icons, line styles, labels, descriptions? |
| 5 | Extensibility | Can you add your own fields without breaking other readers? Is there a namespace or registry? |
| 6 | Forward compatibility | Do readers ignore unknown content rather than fail? |
| 7 | Round-trip fidelity | Can A -> B -> A preserve everything? Are there stable IDs for de-duplication? |
| 8 | Ecosystem reach | Which devices, apps, websites and libraries read and write it? |
| 9 | Size and speed | Bytes per point? Can it be streamed, i.e. parsed and written incrementally? |
| 10 | Strictness | Is there a schema? Do real files obey it? |
| 11 | Security surface | Embedded HTML, remote fetches, archives, entity expansion? |
| 12 | Governance | Who owns it? How often does it change? Is the spec free? |
| 13 | Debuggability | Can a human read and fix a file in a text editor? |

---

## Part 3 - GPX

### 3.1 History and governance

- GPX (GPS Exchange Format) was designed by TopoGrafix in 2002 as an open, vendor-neutral XML format for moving waypoints, routes and tracks between GPS receivers and software.
- Version 1.0 came out in 2002 and version 1.1 in 2004. It never went to a standards body and has not changed since 2004: a stable, de facto standard.
- The schema's own documentation states two conventions: every coordinate is relative to WGS84, and every measurement is metric.
- The schema is published by TopoGrafix and is free to use.

### 3.2 Mental model

```mermaid
flowchart TD
    GPX[gpx: version, creator] --> META[metadata 0..1]
    GPX --> WPT[wpt 0..n]
    GPX --> RTE[rte 0..n]
    GPX --> TRK[trk 0..n]
    GPX --> EXT[extensions 0..1]
    RTE --> RTEPT[rtept 0..n]
    TRK --> SEG[trkseg 0..n]
    SEG --> TRKPT[trkpt 0..n]
```

The key insight: `wpt`, `rtept` and `trkpt` are all the same type (`wptType`). A point is a point; its role comes from where it sits.

### 3.3 A minimal valid file

```xml
<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="MyApp 1.0" xmlns="http://www.topografix.com/GPX/1/1">
  <wpt lat="27.175015" lon="78.042155"/>
</gpx>
```

The root has two mandatory attributes. `version` is fixed to "1.1". `creator` names the software, so people know whom to contact about an invalid file. Everything else is optional. For validators, add the schema location:

```xml
<gpx version="1.1" creator="MyApp 1.0"
     xmlns="http://www.topografix.com/GPX/1/1"
     xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"
     xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">
```

### 3.4 The schema, type by type

**gpxType (the root)**
- Attributes: `version` (required, "1.1") and `creator` (required).
- Children, in this order: `metadata` (0..1), `wpt` (0..n), `rte` (0..n), `trk` (0..n), `extensions` (0..1).

> [!warning] Order at the root
> All waypoints come before all routes, which come before all tracks. A writer that interleaves them produces an invalid file.

**metadataType**

| Element | Type | Card. | Meaning |
|---|---|---|---|
| name | string | 0..1 | Name of the file or collection |
| desc | string | 0..1 | Description |
| author | personType | 0..1 | Person or organisation |
| copyright | copyrightType | 0..1 | Holder, year, licence URL |
| link | linkType | 0..n | Related URLs |
| time | dateTime | 0..1 | When the file was created |
| keywords | string | 0..1 | For search engines |
| bounds | boundsType | 0..1 | Min/max lat/lon of the contents |
| extensions | extensionsType | 0..1 | Your own elements |

**wptType (waypoints, route points and track points)**

Attributes: `lat` (latitudeType, required) and `lon` (longitudeType, required). Children:

| # | Element | Type | Meaning and notes |
|---|---|---|---|
| 1 | ele | decimal | Elevation in metres. The datum is unspecified (see 1.3) |
| 2 | time | dateTime | UTC per the spec. For track points: when recorded. For waypoints: creation or modification time |
| 3 | magvar | degreesType | Magnetic variation at the point (0 ≤ x < 360) |
| 4 | geoidheight | decimal | Geoid height above the WGS84 ellipsoid, as in NMEA GGA (this is N from 1.3) |
| 5 | name | string | The name sent to a GPS device. No length limit in the schema; the receiving app must truncate for old devices |
| 6 | cmt | string | Comment sent to the GPS device |
| 7 | desc | string | Description meant for the user, not the device |
| 8 | src | string | Source of the data ("Garmin eTrex", "survey 2019"), a hint about reliability |
| 9 | link | linkType | 0..n links: photos, web pages |
| 10 | sym | string | Symbol name, spelled exactly as the GPS displays it |
| 11 | type | string | Classification (free text) |
| 12 | fix | fixType | none, 2d, 3d, dgps or pps. Omit it if unknown; "none" means the receiver had no fix |
| 13 | sat | nonNegativeInteger | Satellites used for the fix |
| 14 | hdop | decimal | Horizontal DOP |
| 15 | vdop | decimal | Vertical DOP |
| 16 | pdop | decimal | Position DOP |
| 17 | ageofdgpsdata | decimal | Seconds since the last DGPS correction |
| 18 | dgpsid | dgpsStationType | DGPS station ID, 0 to 1023 |
| 19 | extensions | extensionsType | Your own elements |

**rteType** has these children, in order: `name, cmt, desc, src, link (0..n), number, type, extensions, rtept (0..n)`.

**trkType** has these children, in order: `name, cmt, desc, src, link (0..n), number, type, extensions, trkseg (0..n)`.

> [!warning] The extensions-before-children gotcha
> In `rte` and `trk`, the `extensions` element comes **before** the `rtept` or `trkseg` children, not after them. In `trkseg` it comes after the points. Hand-written writers get this wrong constantly.

**trksegType** has `trkpt` (0..n), then `extensions` (0..1).

**Small types:**

| Type | Structure |
|---|---|
| linkType | Attribute `href` (URI, required); children `text` and `type` (a MIME type) |
| personType | `name`, `email`, `link` |
| emailType | Attributes `id` and `domain`: the address split in two to frustrate scrapers |
| copyrightType | Attribute `author` (required); children `year` (gYear) and `license` (URI) |
| boundsType | Attributes `minlat`, `minlon`, `maxlat`, `maxlon` |
| ptType / ptsegType | A bare lat/lon/ele/time point and a list of them. Defined in the schema but used by no core element; they exist for reuse inside extensions |
| latitudeType | decimal, -90 ≤ x ≤ 90 |
| longitudeType | decimal, -180 ≤ x < 180 (180 itself is invalid) |
| degreesType | decimal, 0 ≤ x < 360 |
| fixType | Enumeration: none, 2d, 3d, dgps, pps |
| dgpsStationType | Integer, 0 to 1023 |

### 3.5 Element order cheat sheet

```text
gpx       : metadata? wpt* rte* trk* extensions?
metadata  : name? desc? author? copyright? link* time? keywords? bounds? extensions?
wpt | rtept | trkpt  (attributes lat, lon required):
            ele? time? magvar? geoidheight? name? cmt? desc? src? link* sym? type?
            fix? sat? hdop? vdop? pdop? ageofdgpsdata? dgpsid? extensions?
rte       : name? cmt? desc? src? link* number? type? extensions? rtept*
trk       : name? cmt? desc? src? link* number? type? extensions? trkseg*
trkseg    : trkpt* extensions?
```

### 3.6 Waypoints in depth

- **name.** Old devices limit length and character set; the schema leaves validation to the app. GPX has no ID field, so two waypoints with the same name are perfectly legal.
- **sym.** Free text, but the de facto vocabulary is Garmin's symbol names: "Flag, Blue", "Pin, Red", "Campground", "Summit", "Drinking Water", "Parking Area", "Scenic Area", "Trail Head", "Waypoint". For interop:
  - On export, map your icons to these names, and also write your own icon ID in an extension.
  - On import, map them back.
- **type.** Free-text classification. OsmAnd, for example, uses it as the waypoint group name.
- **link.** Attach photos with `<link href="photos/IMG_0042.jpg"><type>image/jpeg</type></link>`. Relative paths only make sense if you ship the photos in a ZIP alongside.
- **time.** Ambiguous on a waypoint: creation time, or time of visit? Define it in your profile.
- **No identity.** With no ID field, re-importing a file creates duplicates unless you add an ID extension (Part 12).

### 3.7 Routes in depth

- The schema describes a route as a series of turn points leading to a destination.
- A "routable" receiving device calculates the path between consecutive points using its own map and routing settings (fastest, shortest, avoid highways). The same `rte` can therefore produce different results across apps, and even across map versions of the same app.
- Three mitigations:
  1. Garmin's `gpxx:rpt` shaping subpoints, inside `gpxx:RoutePointExtension`, carry the calculated geometry between route points so a compatible device can draw the intended path.
  2. Garmin's Trip Extensions (`trp:ViaPoint` vs `trp:ShapingPoint`) distinguish stops from bends on its automotive and motorcycle navigators.
  3. Send a dense route (a route point every few hundred metres), or send a track instead.
- `number` is the GPS route number, a legacy of devices with numbered route slots.
- A practical rule for your app: export a planned path as both a route (for routable devices) and a track (for line-following apps), or let the user choose.

### 3.8 Tracks in depth

- **Segments.** The schema says to start a new segment for each continuous span, for example after reception is lost or the receiver is switched off. Use segments for pauses too. Readers should not draw a line between segments, and should compute distance only within them (or treat gaps explicitly).
- **Multiple `trk` elements** are separate tracks, for example the days of a multi-day trip in one file.
- **Times** should increase monotonically. Real files contain:
  - duplicate timestamps;
  - backward jumps (clock corrections);
  - missing times (drawn tracks);
  - times on only some points.

  Decide your policy: keep the file's order, and flag non-monotonic points rather than silently sorting.
- **Statistics are not part of GPX.** Distance, duration, moving time and elevation gain are recomputed by every reader with its own filtering, which is why two apps report different totals for the same file. To convey your computed stats, put them in a metadata or `trk` extension, clearly marked as derived.

### 3.9 Time and elevation rules for writers

- **time:** UTC with a `Z` suffix. Milliseconds are allowed: `2026-11-07T03:20:00.250Z`.
- **ele:** write MSL, since every reader assumes it, and say how you produced it in your extension. Write `geoidheight` too if you know N.
- **Precision:** 6 to 7 decimals for coordinates, 0.1 m for elevation.

### 3.10 Extensions in depth

**The mechanism.** `extensionsType` allows any number of elements from other namespaces, with lax validation. You can attach extensions to `gpx`, `metadata`, every point (`wpt`, `rtept`, `trkpt`), `rte`, `trk` and `trkseg`.

```xml
<gpx version="1.1" creator="MyApp"
     xmlns="http://www.topografix.com/GPX/1/1"
     xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v2"
     xmlns:gpxx="http://www.garmin.com/xmlschemas/GpxExtensions/v3">
  <trk>
    <name>Morning ride</name>
    <extensions>
      <gpxx:TrackExtension><gpxx:DisplayColor>Red</gpxx:DisplayColor></gpxx:TrackExtension>
    </extensions>
    <trkseg>
      <trkpt lat="27.175015" lon="78.042155">
        <ele>171.0</ele>
        <time>2026-11-07T03:20:00Z</time>
        <extensions>
          <gpxtpx:TrackPointExtension>
            <gpxtpx:hr>132</gpxtpx:hr>
            <gpxtpx:speed>5.42</gpxtpx:speed>
            <gpxtpx:course>45.3</gpxtpx:course>
          </gpxtpx:TrackPointExtension>
        </extensions>
      </trkpt>
    </trkseg>
  </trk>
</gpx>
```

**Catalogue of well-known extensions:**

| Extension | Namespace | Provides |
|---|---|---|
| Garmin TrackPointExtension v1 | `http://www.garmin.com/xmlschemas/TrackPointExtension/v1` | atemp, wtemp, depth, hr, cad |
| Garmin TrackPointExtension v2 | `http://www.garmin.com/xmlschemas/TrackPointExtension/v2` | v1 plus speed (m/s), course, bearing |
| Garmin GpxExtensions v3 (gpxx) | `http://www.garmin.com/xmlschemas/GpxExtensions/v3` | WaypointExtension (Proximity, Temperature, Depth, DisplayMode, Categories, Address, PhoneNumber); RouteExtension (IsAutoNamed, DisplayColor); RoutePointExtension (Subclass, `rpt` shaping points); TrackExtension (DisplayColor) |
| Garmin Trip Extensions (trp) | `http://www.garmin.com/xmlschemas/TripExtensions/v1` | Via points vs shaping points for trip planning |
| TopoGrafix gpx_style | `http://www.topografix.com/GPX/gpx_style/0/2` | Line colour, opacity, width |
| OsmAnd (osmand:) | Its docs show more than one URI form, so match it loosely | Track colour, width, arrows, split settings; waypoint icon, colour and background shape; waypoint groups; activity type |
| Locus Map (locus:) | Locus-specific | Activity, line style, routing info |
| Geocaching (groundspeak:) | `http://www.groundspeak.com/cache/1/0/1` | Cache type, container, difficulty, terrain, hints, logs |

Garmin's `DisplayColor` is an enumeration, not a hex value: Black, DarkRed, DarkGreen, DarkYellow, DarkBlue, DarkMagenta, DarkCyan, LightGray, DarkGray, Red, Green, Yellow, Blue, Magenta, Cyan, White, Transparent. To export your own colour, pick the nearest named one and *also* write the exact hex in your own extension.

> [!example] Geocaching shows how far GPX can stretch
> Pocket-query GPX files carry an entire cache listing per waypoint (description, hints, attributes, the last logs) through one namespaced extension, and still open as plain waypoints in any GPX reader. That is the model for your own profile: rich for you, harmless to everyone else.

### 3.11 GPX 1.0 vs 1.1

| Topic | 1.0 | 1.1 |
|---|---|---|
| Namespace | `http://www.topografix.com/GPX/1/0` | `http://www.topografix.com/GPX/1/1` |
| File metadata | name, desc, author, email, url, urlname, time, keywords, bounds directly under `gpx` | Grouped under `metadata`, with the person, copyright and link types |
| Links | `url` + `urlname` | `link` (href, text, type), repeatable |
| Speed and course | `speed` (m/s) and `course` (degrees) elements on points | Removed; use extensions |
| Extensions | Foreign-namespace elements allowed in many places | An explicit `extensions` element |
| Email | Plain string | Split into `id` and `domain` |

Importers should accept both versions; writers should only write 1.1.

### 3.12 Real-world deviations to tolerate on import

- **Namespace and version problems:**
  - Wrong namespace (`https://www.topografix.com/GPX/1/1` with https, or none at all). OsmAnd's own documentation example shows the https form. Match the core vocabulary on local element names.
  - GPX 1.0 files, or 1.0 elements (`speed`, `course`) inside a 1.1 file.
  - Missing `creator` or `version`.
- **Structural problems:** elements out of order.
- **Time problems:**
  - Times without a zone, or with local offsets.
  - Times in 2000 or 1970 (a dead clock battery).
  - Backward jumps.
- **Number problems:**
  - Decimal commas (`27,175015`) from locale bugs.
  - Empty elements (`<ele></ele>`), or `NaN`, `-nan` and `1.#QNAN` written by C/C++ code.
  - `lat` and `lon` swapped. Plausibility-check each point against the bulk of the file.
- **Encoding problems:** a UTF-8 BOM, or files declared UTF-8 that are actually Windows-1252.
- **Packaging problems:**
  - Gigantic files: multi-day 1 Hz logs run to hundreds of MB.
  - Zipped `.gpz` or `.gpx.gz` files.
- **Content problems:** HTML inside `desc`; OsmAnd documents HTML descriptions.

### 3.13 Writing GPX correctly

- Use a streaming XML writer, not string concatenation, so escaping is right.
- Format numbers with an invariant locale: `Locale.ROOT` in Java/Kotlin, `en_US_POSIX` on iOS, `strconv` in Go. The decimal-comma bug is real and common.
- Respect element order (3.5), including `extensions` before children in `rte` and `trk`.
- Declare every namespace you use on the root element.
- Write UTF-8 without a BOM.
- Validate in CI: `xmllint --noout --schema gpx.xsd out.gpx`. Lax validation skips extensions whose schema is unknown, or you can import your extension XSD.
- Keep numbers trimmed: `171.0`, not `171.000000`.

### 3.14 Parsing GPX efficiently

- Use a pull parser: one pass, constant memory per point.
- Match the core vocabulary tolerantly: local names under any TopoGrafix namespace.
- Parse the extensions you know, and keep unknown subtrees verbatim (as a raw XML string) so you can write them back on re-export.
- Apply sanity filters: lat/lon ranges, NaN, a plausible window for timestamps.
- A 36,000-point file is about 3.7 MB; pull parsers handle that in well under a second on a phone.

### 3.15 Size (measured)

| Variant | Bytes/point raw | gzip | Per hour raw | Per hour gzip |
|---|---|---|---|---|
| GPX 1.1, `ele` + `time`, 6 decimals | 103.0 | 10.8 | 362 KiB | 38 KiB |
| Plus Garmin speed/course extension on every point | 253.7 | 17.1 | 892 KiB | 60 KiB |

Verbose per-point extensions add about 150 bytes per point raw (2.5 × the file) but compress well. Still, keep per-point extensions lean: short element names, and only the fields that matter.

### 3.16 Ecosystem

- Understood across GPS-world software:
  - Garmin devices and apps, and Wahoo.
  - Strava, Komoot, OsmAnd, Locus, Gaia GPS, AllTrails, Wikiloc.
  - Organic Maps (import and export).
  - QGIS and GDAL, and GPSBabel.
  - OpenStreetMap, whose GPS trace uploads are GPX.
- Google My Maps imports GPX. The current Google Earth (web and mobile) does not import GPX directly and suggests converting to KML or CSV first.

> [!success] Verdict on GPX
> The lingua franca of GPS data. It has time on every point, GNSS awareness, a format stable since 2004, and namespace extensibility. Its gaps are:
> - no polygons;
> - no hierarchy;
> - no styling;
> - no IDs;
> - an ambiguous elevation datum.
>
> A well-designed extension profile fixes all of them except polygons.

---

## Part 4 - KML and KMZ

### 4.1 History, versions and namespaces

| Version | Year | Namespace | Notes |
|---|---|---|---|
| KML 2.0 | 2005 | `http://earth.google.com/kml/2.0` | Keyhole Markup Language: Keyhole Inc. (acquired by Google in 2004) and early Google Earth |
| KML 2.1 | 2006 | `http://earth.google.com/kml/2.1` | Added Regions and network-link improvements |
| KML 2.2 | 2008 (OGC standard) | `http://www.opengis.net/kml/2.2` | Google submitted KML to the OGC in 2007. This is the version everyone implements. Google's own additions live in `http://www.google.com/kml/ext/2.2` (prefix `gx`) |
| KML 2.3 | 2015 (OGC) | `http://www.opengis.net/kml/2.3` | Moves Tour, Track and MultiTrack into the core, and adds an XML Schema 1.1-based extension mechanism |

> [!tip] Practical stance
> Write KML 2.2 plus `gx`. Read the 2.0, 2.1, 2.2 and 2.3 namespaces leniently. Adoption of 2.3 is thin, and Google Earth itself works in 2.2 + gx.

### 4.2 Object model

```mermaid
classDiagram
    Object <|-- Feature
    Object <|-- Geometry
    Object <|-- StyleSelector
    Object <|-- TimePrimitive
    Object <|-- AbstractView
    Feature <|-- Placemark
    Feature <|-- NetworkLink
    Feature <|-- Container
    Feature <|-- Overlay
    Feature <|-- Tour
    Container <|-- Document
    Container <|-- Folder
    Overlay <|-- GroundOverlay
    Overlay <|-- ScreenOverlay
    Overlay <|-- PhotoOverlay
    Geometry <|-- Point
    Geometry <|-- LineString
    Geometry <|-- LinearRing
    Geometry <|-- Polygon
    Geometry <|-- MultiGeometry
    Geometry <|-- Model
    Geometry <|-- Track
    Geometry <|-- MultiTrack
    StyleSelector <|-- Style
    StyleSelector <|-- StyleMap
    TimePrimitive <|-- TimeStamp
    TimePrimitive <|-- TimeSpan
    AbstractView <|-- LookAt
    AbstractView <|-- Camera
```

Tour, Track and MultiTrack carry the `gx:` prefix in 2.2 and are core in 2.3. Every Object can carry an `id` attribute (and `targetId` for updates); this is KML's only identity mechanism.

### 4.3 Skeleton

```xml
<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"
     xmlns:gx="http://www.google.com/kml/ext/2.2"
     xmlns:atom="http://www.w3.org/2005/Atom">
  <Document id="doc">
    <name>Trip</name>
    <open>1</open>
    <!-- shared Style and Schema elements first -->
    <!-- then Features: Folders, Placemarks, ... -->
  </Document>
</kml>
```

The root holds at most one Feature (normally a Document) and, optionally, a `NetworkLinkControl`.

### 4.4 Elements common to every Feature

In schema order:

| Element | Meaning |
|---|---|
| name | Label |
| visibility | 0/1: whether it is drawn initially |
| open | 0/1: whether it is expanded in the list |
| atom:author, atom:link | Attribution |
| address, xal:AddressDetails, phoneNumber | Postal address and phone (also usable for geocoding) |
| Snippet (maxLines) | Short text shown in lists instead of the description |
| description | Balloon content; HTML allowed |
| LookAt / Camera | Viewpoint to fly to when selected |
| TimeStamp / TimeSpan | Time of the feature |
| styleUrl | Reference to a shared Style or StyleMap |
| Style / StyleMap | Inline style |
| Region | Visibility by level of detail |
| ExtendedData | Custom data |

Readers are lenient about order, but valid KML follows it.

### 4.5 Placemarks and geometries

**Point:**

```xml
<Placemark id="wp-01">
  <name>Taj Mahal gate</name>
  <styleUrl>#meet</styleUrl>
  <Point>
    <altitudeMode>absolute</altitudeMode>
    <coordinates>78.042155,27.175015,171.0</coordinates>
  </Point>
</Placemark>
```

**LineString:**

```xml
<Placemark>
  <name>Planned path</name>
  <styleUrl>#route</styleUrl>
  <LineString>
    <tessellate>1</tessellate>
    <altitudeMode>clampToGround</altitudeMode>
    <coordinates>
      78.042155,27.175015 78.043100,27.175900 78.044020,27.176610
    </coordinates>
  </LineString>
</Placemark>
```

- `extrude` draws a wall from the line down to the ground. It only means something when the line has altitude.
- `tessellate` makes a ground-clamped line follow the terrain and the Earth's curvature by subdividing it. Without it, long clamped lines cut straight through hills.
- `gx:altitudeOffset` and `gx:drawOrder` refine rendering.

**Polygon with a hole:**

```xml
<Polygon>
  <outerBoundaryIs><LinearRing><coordinates>
    78.040,27.170 78.050,27.170 78.050,27.180 78.040,27.180 78.040,27.170
  </coordinates></LinearRing></outerBoundaryIs>
  <innerBoundaryIs><LinearRing><coordinates>
    78.044,27.174 78.046,27.174 78.046,27.176 78.044,27.176 78.044,27.174
  </coordinates></LinearRing></innerBoundaryIs>
</Polygon>
```

**Other geometries:**
- **MultiGeometry** puts several geometries in one Placemark, for example a track with gaps as several LineStrings.
- **Model** places a COLLADA (`.dae`) 3D model using Location, Orientation and Scale.
- **gx:Track and gx:MultiTrack** are covered in 4.12.

A Placemark holds exactly one geometry; use MultiGeometry when you need more.

### 4.6 Coordinate syntax rules

- A tuple is `lon,lat[,alt]`, with no spaces inside the tuple.
- Tuples are separated by whitespace (spaces, tabs, newlines).
- Altitude is in metres and optional; what it means depends on `altitudeMode`.
- `gx:coord` (inside gx:Track) uses spaces *inside* the tuple instead: `lon lat alt`.

### 4.7 altitudeMode

| Mode | Altitude means | Notes |
|---|---|---|
| clampToGround (the default) | Ignored; drawn on the terrain | The silent killer: your elevations vanish |
| relativeToGround | Metres above the terrain | Drones, buildings |
| absolute | Metres above sea level | Use for GNSS tracks with trustworthy MSL elevation |
| clampToSeaFloor (gx) | Ignored; drawn on the sea floor | Bathymetry. In 2.2, write it inside `<gx:altitudeMode>` |
| relativeToSeaFloor (gx) | Metres above the sea floor | Diving |

### 4.8 Styles in depth

**Colour is `aabbggrr` hex**: alpha, blue, green, red.

| Intended colour | Usual rrggbb | KML |
|---|---|---|
| Opaque red | ff0000 | ff0000ff |
| Opaque blue | 0000ff | ffff0000 |
| 50% transparent green | 00ff00 | 7f00ff00 |

```python
def rgb_to_kml(rgb_hex: str, alpha: int = 0xFF) -> str:
    r, g, b = rgb_hex[0:2], rgb_hex[2:4], rgb_hex[4:6]
    return f"{alpha:02x}{b}{g}{r}"
```

**Style substyles:**

| Substyle | Key children |
|---|---|
| IconStyle | color, colorMode (normal / random), scale, heading, Icon/href, hotSpot (x, y, xunits, yunits) |
| LabelStyle | color, colorMode, scale |
| LineStyle | color, colorMode, width (pixels), gx:outerColor, gx:outerWidth, gx:physicalWidth (metres), gx:labelVisibility |
| PolyStyle | color, colorMode, fill (0/1), outline (0/1) |
| BalloonStyle | bgColor, textColor, text (a template), displayMode (default / hide) |
| ListStyle | listItemType (check, radioFolder, checkOffOnly, checkHideChildren), bgColor, ItemIcon, maxSnippetLines |

- **hotSpot** says which pixel of the icon sits on the coordinate. For a pin with its tip at bottom centre: x = 0.5 and y = 0 as fractions, with y measured from the bottom.
- **colorMode random** picks a random colour within the range of the given channels.
- **Icon href** is often a Google-hosted URL (`maps.google.com/mapfiles/kml/...`). Offline, or in a non-Google app, those do not load. Ship icons inside the KMZ, and on import map the well-known Google icon URLs to your own icons.

**StyleMap** pairs a normal style with a highlight (hover/selected) style:

```xml
<StyleMap id="meet">
  <Pair><key>normal</key><styleUrl>#meet-n</styleUrl></Pair>
  <Pair><key>highlight</key><styleUrl>#meet-h</styleUrl></Pair>
</StyleMap>
```

**Resolution:**
- An inline Style overrides the shared style that `styleUrl` references.
- `styleUrl` can point into the same document (`#id`) or into another file (`other.kml#id`).
- Define shared styles once in the Document and reference them by id.

### 4.9 Descriptions, Snippet and balloons

- `description` holds HTML; wrap it in CDATA.
- Google Earth renders a rich HTML subset (and historically ran JavaScript in balloons). My Maps may drop HTML/JavaScript balloons on import.
- BalloonStyle `text` is a template with these placeholders:
  - `$[name]`, `$[description]`, `$[address]`, `$[geDirections]`;
  - `$[fieldName]` and `$[fieldName/displayName]` for ExtendedData fields.
- **Security:** treat `description` as untrusted HTML. Sanitise it with an allow-list (no scripts, no event handlers, no remote images unless the user agrees), or render it as plain text.

### 4.10 ExtendedData, three ways

**1. Untyped Data** is the most widely read:

```xml
<ExtendedData>
  <Data name="hdop"><displayName>HDOP</displayName><value>0.8</value></Data>
</ExtendedData>
```

**2. Typed SchemaData:**

```xml
<Schema id="wpSchema" name="waypoint">
  <SimpleField name="accuracy_m" type="float"><displayName>Accuracy (m)</displayName></SimpleField>
  <SimpleField name="category" type="string"/>
</Schema>
<!-- later, inside a Placemark -->
<ExtendedData>
  <SchemaData schemaUrl="#wpSchema">
    <SimpleData name="accuracy_m">4.2</SimpleData>
    <SimpleData name="category">meeting-point</SimpleData>
  </SchemaData>
</ExtendedData>
```

The field types are string, int, uint, short, ushort, float, double and bool.

**3. Arbitrary namespaced XML** inside ExtendedData:

```xml
<ExtendedData xmlns:nav="https://example.com/xmlns/gpx/1">
  <nav:id>0193f2c4-7a10-7c3e-9a51-1f3b5c2d8e01</nav:id>
</ExtendedData>
```

This is allowed, ignored by almost everyone, and the most structured option. When to use each:
- Data, for broad readability.
- SchemaData, for typed values.
- Your own namespace, for your app's lossless round trip.

### 4.11 Time

- `<TimeStamp><when>2026-11-07T03:20:00Z</when></TimeStamp>` is an instant.
- `<TimeSpan><begin>...</begin><end>...</end></TimeSpan>` is an interval; either end is optional.
- `when` accepts reduced precision: `2026`, `2026-11`, `2026-11-07`, or a full dateTime with `Z` or an offset.
- Time drives Google Earth's time slider. My Maps can drop time-based elements on import.
- `gx:TimeStamp` and `gx:TimeSpan` inside a LookAt or Camera set the time of the *view*, for example to show historical imagery.

### 4.12 gx:Track and gx:MultiTrack

This is how KML carries a real GPS recording:

```xml
<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2">
<Document>
  <Schema id="trk">
    <gx:SimpleArrayField name="speed" type="float"><displayName>Speed (m/s)</displayName></gx:SimpleArrayField>
    <gx:SimpleArrayField name="hacc" type="float"><displayName>Accuracy (m)</displayName></gx:SimpleArrayField>
  </Schema>
  <Placemark>
    <name>Morning recording</name>
    <gx:MultiTrack>
      <gx:interpolate>0</gx:interpolate>
      <gx:Track>
        <altitudeMode>absolute</altitudeMode>
        <when>2026-11-07T03:20:00Z</when>
        <when>2026-11-07T03:20:01Z</when>
        <gx:coord>78.042155 27.175015 171.0</gx:coord>
        <gx:coord>78.042170 27.175040 171.2</gx:coord>
        <ExtendedData>
          <SchemaData schemaUrl="#trk">
            <gx:SimpleArrayData name="speed"><gx:value>1.3</gx:value><gx:value>1.4</gx:value></gx:SimpleArrayData>
            <gx:SimpleArrayData name="hacc"><gx:value>3.8</gx:value><gx:value>3.9</gx:value></gx:SimpleArrayData>
          </SchemaData>
        </ExtendedData>
      </gx:Track>
      <!-- next gx:Track = next segment -->
    </gx:MultiTrack>
  </Placemark>
</Document>
</kml>
```

The rules:
- The `when` and `gx:coord` lists run in parallel and must have the same length.
- `gx:angles` (heading, tilt, roll) can be given per point, for animating models.
- Per-point data goes in `gx:SimpleArrayData`, one `gx:value` per point, declared by a `gx:SimpleArrayField` in a Schema.
- Segments map to several gx:Track elements inside a gx:MultiTrack. `gx:interpolate` 0 leaves the gaps open; 1 joins them.
- In Google Earth, the track draws as a line and an icon moves along it as you drag the time slider.

> [!note] A streaming wrinkle
> Writers typically emit all the `when` elements and then all the `gx:coord` elements. Streaming a long recording into gx:Track therefore means buffering one of the two lists, or making two passes over the data.

### 4.13 Containers

- **Document** is the top container. It holds the shared Styles and Schemas, and can nest, but usually there is one.
- **Folder** is for grouping and nests freely. It maps naturally to waypoint collections.
- `visibility` and `open` apply per container. ListStyle `radioFolder` makes a folder's children mutually exclusive.

### 4.14 Views

- **LookAt** has longitude, latitude, altitude, heading, tilt, range and altitudeMode. It means "look at this point from this distance".
- **Camera** has longitude, latitude, altitude, heading, tilt and roll. It means "the eye is here".

Either one can be attached to a feature, as the view to fly to.

### 4.15 Region and Lod

```xml
<Region>
  <LatLonAltBox><north>27.2</north><south>27.1</south><east>78.1</east><west>78.0</west></LatLonAltBox>
  <Lod><minLodPixels>128</minLodPixels><maxLodPixels>-1</maxLodPixels></Lod>
</Region>
```

- A Region becomes active when its box covers at least `minLodPixels` on screen (measured as the square root of the projected area) and at most `maxLodPixels`, where -1 means infinite.
- **Superoverlays** are pyramids of image tiles or features loaded region by region through NetworkLinks.

This matters for huge datasets in Google Earth. A navigator export doesn't need it, but you will meet it in imported files.

### 4.16 NetworkLink, NetworkLinkControl and Update

```xml
<NetworkLink>
  <name>Live position</name>
  <Link>
    <href>https://example.com/live.kml</href>
    <refreshMode>onInterval</refreshMode>
    <refreshInterval>30</refreshInterval>
    <viewRefreshMode>onStop</viewRefreshMode>
    <viewRefreshTime>2</viewRefreshTime>
    <viewFormat>BBOX=[bboxWest],[bboxSouth],[bboxEast],[bboxNorth]</viewFormat>
  </Link>
</NetworkLink>
```

- `refreshMode` is one of onChange, onInterval or onExpire.
- `viewRefreshMode` is one of never, onStop, onRequest or onRegion.
- `viewFormat` placeholders send the camera's view to the server. `httpQuery` can add `[clientVersion]`, `[kmlVersion]`, `[clientName]` and `[language]`.
- **NetworkLinkControl** lives in the *fetched* file. It carries minRefreshPeriod, maxSessionLength, cookie, message, linkName, expires and Update.
- **Update** applies Change, Create and Delete to objects, by id, in a previously loaded file (identified by `targetHref`).

> [!danger] Privacy
> A NetworkLink in a shared KML can phone home the moment it is opened, and keep reporting which area the user is looking at. In your importer, never fetch automatically. Either show the URL and ask, or ignore NetworkLinks entirely.

### 4.17 Overlays

- **GroundOverlay** drapes an image on the terrain. Its position is a LatLonBox (north, south, east, west, rotation) or a `gx:LatLonQuad` (four corners, for non-rectangular warps). Garmin's Custom Maps feature uses KMZ files of JPEG ground overlays to put scanned or self-made maps on devices.
- **ScreenOverlay** is fixed to the screen (logos, legends, a compass), positioned with overlayXY, screenXY and size.
- **PhotoOverlay** places a photo in 3D using a ViewVolume. It can be an image pyramid (for gigapixel photos), with the shape rectangle, cylinder or sphere.

### 4.18 Tours

A `gx:Tour` contains a `gx:Playlist` built from:
- `gx:FlyTo`, with a duration, a flyToMode (bounce or smooth) and a LookAt or Camera;
- `gx:Wait`;
- `gx:AnimatedUpdate`;
- `gx:TourControl` (pause);
- `gx:SoundCue`.

Tours are great for "fly-through of my trek" exports to Google Earth. A navigator never needs to import one.

### 4.19 KMZ in depth

- A KMZ is a ZIP archive (deflate) holding one main KML plus resources.
- **The main document** is conventionally `doc.kml` at the root. Readers generally take the first `.kml` at the root, and some insist on `doc.kml` (OpenTracks, for example).
- **Resources** are referenced by relative paths, conventionally under `files/`, e.g. `<href>files/flag.png</href>`.
- **Multi-KML KMZ:** Organic Maps exports backups as a KMZ containing many KML files. Many readers only read the first one.
- **Limits:** My Maps accepts KML/KMZ up to 5 MB unzipped.
- **Writer tips:**
  - Write `doc.kml` as the first entry.
  - Use forward slashes in paths.
  - Use UTF-8 file names, with ZIP's UTF-8 flag set.
  - Never use absolute paths.
- **Reader safety:** zip slip and zip bombs (Part 14).

### 4.20 KML 2.2 vs 2.3 in practice

- 2.3 moves Track, MultiTrack and Tour into the core, uses a new namespace, and adds XML Schema 1.1 extension points.
- Most readers, including Google Earth, recognise 2.2 + gx. Writing 2.3 risks the file being ignored.
- Read 2.3 leniently: treat `kml:Track` the same as `gx:Track`.

### 4.21 What real readers support

| Reader | Notes |
|---|---|
| Google Earth Pro (desktop) | The reference implementation of KML 2.2 + gx; also opens GPX |
| Google Earth (web and mobile) | Imports KML, KMZ, GeoJSON and zipped Shapefiles; GPX must be converted first |
| Google My Maps | Imports KML, KMZ, GPX, CSV, TSV, XLSX and Sheets. May drop HTML/JavaScript balloons, tours and time. 5 MB unzipped KML limit |
| Organic Maps | Stores bookmarks and tracks internally as KML and KMB (binary KML). Imports KML, KMZ, KMB, GPX and GeoJSON |
| QGIS / GDAL | Two drivers: KML (simple) and LIBKML (full). Styles only partly mapped |
| Garmin devices | Not used for navigation data; KMZ only for Custom Maps overlays |

### 4.22 Real-world deviations to tolerate on import

- **Namespace problems:** the KML 2.0/2.1 namespaces (`earth.google.com`), or no namespace at all.
- **Coordinate problems:**
  - Spaces after commas.
  - lat,lon swapped.
  - Altitudes present but with clampToGround. Keep them as data, but mark them as not meant for display.
- **Style problems:** rrggbb colours written by naive tools.
- **Content problems:**
  - Huge HTML descriptions with embedded base64 images.
  - Remote icons and NetworkLinks.
  - Placemarks without geometry (pure list entries).
- **Structure problems:** deep nesting of Folders and Documents.

### 4.23 Writing KML correctly

- Put shared styles in the Document: one Style per icon/colour combination, plus a StyleMap if you want a highlight style.
- Use one Folder per collection.
- **Points:** use altitudeMode absolute only if the elevation is trustworthy MSL. Otherwise use clampToGround and keep the elevation in ExtendedData.
- **Recorded tracks:** use gx:Track with `when` elements and SimpleArrayData for speed and accuracy, and gx:MultiTrack (interpolate 0) for segments.
- **Routes:** use a LineString (tessellate 1, clampToGround), with the route points as Placemarks in a Folder.
- **Descriptions:** CDATA, with minimal HTML.
- Write everything else into your own namespace inside ExtendedData, so a round trip is lossless.

### 4.24 Size (measured)

| Variant | Bytes/point raw | gzip (≈ KMZ) | Per hour raw | Per hour gzip |
|---|---|---|---|---|
| gx:Track (`when` + `gx:coord`) | 85.0 | 10.0 | 299 KiB | 35 KiB |
| LineString, no time | 26.0 | 6.6 | 91 KiB | 23 KiB |

> [!success] Verdict on KML/KMZ
> As a *presentation and GIS exchange* format it is unmatched: polygons, hierarchy, styles, overlays, time animation.
>
> As a *GPS data* format it is weak:
> - timed tracks need a Google extension;
> - there are no GNSS quality fields;
> - every reader implements a different subset;
> - its HTML and network features widen the attack surface.
>
> That makes it ideal as your secondary export and a must-support import.

---

## Part 5 - GeoJSON

### 5.1 History

- **2008:** a community specification written by people from the GIS and web-mapping world.
- **2016:** IETF RFC 7946 replaced it. The major changes were:
  - The CRS is fixed to WGS84, and the `crs` member is gone.
  - Positions SHOULD NOT have more than three values.
  - Polygons SHOULD follow the right-hand rule.
  - Geometries crossing the antimeridian SHOULD be split.
  - Guidance on coordinate precision was added.
  - Nested GeometryCollections are discouraged.
- **2017:** RFC 8142, GeoJSON Text Sequences, for streaming.
- **Media types:** `application/geo+json` and `application/geo+json-seq`.

### 5.2 Object model with examples

```json
{
  "type": "FeatureCollection",
  "bbox": [78.0421, 27.1750, 78.0445, 27.1767],
  "features": [
    {
      "type": "Feature",
      "id": "0193f2c4-7a10-7c3e-9a51-1f3b5c2d8e01",
      "geometry": { "type": "Point", "coordinates": [78.042155, 27.175015, 171.0] },
      "properties": { "name": "Taj Mahal gate", "time": "2026-11-07T03:20:00Z", "marker-color": "#e53935" }
    },
    {
      "type": "Feature",
      "id": "0193f2c5-1b22-7d10-8c11-5a6b7c8d9e0f",
      "geometry": {
        "type": "MultiLineString",
        "coordinates": [
          [[78.042155, 27.175015, 171.0], [78.042170, 27.175040, 171.2]],
          [[78.044020, 27.176610, 172.4], [78.044500, 27.176700, 172.9]]
        ]
      },
      "properties": {
        "name": "Morning walk",
        "coordTimes": [
          ["2026-11-07T03:20:00Z", "2026-11-07T03:20:01Z"],
          ["2026-11-07T03:31:10Z", "2026-11-07T03:31:11Z"]
        ],
        "stroke": "#1e88e5",
        "stroke-width": 3
      }
    }
  ]
}
```

| Type | `coordinates` holds | Rules |
|---|---|---|
| Point | One position | |
| MultiPoint | An array of positions | |
| LineString | An array of ≥2 positions | |
| MultiLineString | An array of LineString coordinate arrays | A track with gaps |
| Polygon | An array of linear rings | Each ring has ≥4 positions with first = last. The first ring is the exterior, the rest are holes. Exterior counter-clockwise, holes clockwise (SHOULD) |
| MultiPolygon | An array of Polygon coordinate arrays | |
| GeometryCollection | Uses `"geometries": [...]` instead of `coordinates` | Avoid nesting |

- **Feature:** `type`, `geometry` (may be `null`), `properties` (an object or `null`), and an optional `id` (string or number).
- **FeatureCollection:** `type` and `features`.
- **bbox:** `[west, south, east, north]`, or `[west, south, min height, east, north, max height]` in 3D. A box crossing the antimeridian has west > east.
- **Foreign members:** extra keys are allowed anywhere; readers may ignore them.

### 5.3 The important rules restated

- A position is `[longitude, latitude, height?]`, and height is metres above or below the **WGS84 ellipsoid**.
- No CRS other than WGS84 is allowed, in OGC:CRS84 axis order (longitude first).
- Implementations SHOULD NOT add more than three elements to a position, and the meaning of extra elements is undefined, so there is no standard slot for time.
- About 6 decimal places (roughly 10 cm) is suggested as sufficient.
- JSON has no NaN. Use a `null` geometry for "position unknown".

### 5.4 What GeoJSON lacks

- Time, both per feature and per vertex.
- Styling.
- Route vs track semantics, and segments distinct from multi-lines.
- Hierarchy: a FeatureCollection is flat.
- GNSS fields.

Everything goes into free-form `properties`, so interoperability depends on conventions.

### 5.5 Conventions that fill the gaps

**simplestyle-spec** (Mapbox, version 1.1.0). GitHub's GeoJSON renderer, geojson.io and many viewers honour it.

| Key | Applies to | Example |
|---|---|---|
| title, description | All | Text |
| marker-size | Points | small, medium, large |
| marker-symbol | Points | An icon name (Maki), a letter or a digit |
| marker-color | Points | "#7e7e7e" |
| stroke, stroke-opacity, stroke-width | Lines and polygon outlines | "#555555", 1.0, 2 |
| fill, fill-opacity | Polygons | "#555555", 0.6 |

**Per-vertex time conventions:**
- `properties.coordTimes`: an array of ISO strings parallel to the coordinates (an array of arrays for a MultiLineString). It was popularised by the togeojson converter.
- `properties.coordinateProperties`: newer togeojson versions put `times` (and other per-vertex arrays, such as heart rates) here.
- **One Point Feature per sample**, each with `properties.time`. Simple, but huge.
- **OGC Moving Features JSON (MF-JSON)** uses a `temporalGeometry` with `datetimes` and `coordinates`, plus `temporalProperties`. It is the standards-correct option but has little consumer support.
- **JSON-FG (OGC Features and Geometries JSON)** is an OGC effort to extend GeoJSON with time, other CRSs and more geometry types. Check its status before relying on it.

### 5.6 Streaming

- **RFC 8142:** each record is the RS control character (0x1E), then one JSON text, then a newline. Media type `application/geo+json-seq`.
- **Newline-delimited GeoJSON** (one Feature per line, no RS) is the common informal variant; GDAL's GeoJSONSeq driver handles both.
- Both are useful for append-only logs and big exports, because you can process them line by line.

### 5.7 Relatives

- **TopoJSON** stores shared arcs (topology) with quantised coordinates; it is used for administrative boundaries.
- **Geobuf** is a Protocol Buffers encoding of GeoJSON, from Mapbox.
- **FlatGeobuf** and **GeoParquet** are binary relatives covered in Part 10.

### 5.8 Size (measured)

| Variant | Bytes/point raw | gzip | Per hour raw | Per hour gzip |
|---|---|---|---|---|
| LineString + coordTimes | 50.8 | 9.0 | 179 KiB | 32 KiB |
| LineString, no time | 27.8 | 6.6 | 98 KiB | 23 KiB |

> [!success] Verdict on GeoJSON
> GeoJSON is the native language of web maps and backend APIs. Use it for your web viewer and your server API, and support it on import. Do not rely on it for device interchange or for timed tracks.

---

## Part 6 - FIT

### 6.1 History and governance

- FIT stands for Flexible and Interoperable Data Transfer. It was created by Dynastream (the ANT+ company, a Garmin subsidiary) for fitness devices; Rev 1.0 of the protocol document is dated May 2010.
- Developer data fields arrived with FIT 2.0, in the mid-2010s.
- Garmin publishes two things at developer.garmin.com/fit, free to use under Garmin's FIT licence:
  - The FIT SDK, in C, C++, C#, Java, JavaScript, Python, Objective-C/Swift and more.
  - The **Profile**, a spreadsheet (Profile.xlsx) defining every message and field.
- The SDK includes **FitCSVTool**, which converts FIT to CSV and back. It is invaluable for debugging.
- FIT is used by Garmin, Wahoo, Hammerhead, Coros, Suunto (for export) and Zwift, and accepted by Strava, TrainingPeaks and most training platforms.

### 6.2 Core concepts

- **Message:** a typed record (record, lap, session, course_point, ...), identified globally by a *global message number*. For example, record = 20.
- **Field:** identified within a message by a *field definition number* (e.g. record.position_lat = 0). The Profile gives it a base type, scale, offset and units.
- **Local message type:** a 4-bit slot (0 to 15) that the file uses as shorthand. A *definition message* binds a local type to a global message and a field layout; the *data messages* carrying that local type then follow that layout.
- **Profile:** the dictionary that gives meaning to the numbers. The file itself carries only numbers and layouts.

### 6.3 File layout

```text
+------------------+-------------------------------------------------+-----------+
| File header      | Records                                         | File CRC  |
| 12 or 14 bytes   | [hdr|definition] [hdr|data] [hdr|data] ...      | 2 bytes   |
+------------------+-------------------------------------------------+-----------+
```

| Byte | Size | Field | Notes |
|---|---|---|---|
| 0 | 1 | Header size | 14 is preferred; 12 is legacy. Always read this before parsing |
| 1 | 1 | Protocol version | Major in the high nibble: 0x10 = 1.0, 0x20 = 2.0 |
| 2-3 | 2 | Profile version | Little-endian; e.g. 2132 means 21.32 |
| 4-7 | 4 | Data size | Bytes of records, excluding the header and CRC |
| 8-11 | 4 | ".FIT" | ASCII signature |
| 12-13 | 2 | Header CRC | Optional with a 14-byte header; 0x0000 is allowed |

### 6.4 Record headers

Every record starts with a one-byte header. There are two layouts.

**Normal header** (bit 7 = 0):

| Bit | Meaning |
|---|---|
| 7 | 0 = normal header |
| 6 | 1 = definition message, 0 = data message |
| 5 | Definitions only: 1 = developer field definitions follow |
| 4 | Reserved |
| 3-0 | Local message type (0-15) |

**Compressed timestamp header** (bit 7 = 1):

| Bit | Meaning |
|---|---|
| 7 | 1 = compressed timestamp header |
| 6-5 | Local message type (0-3 only) |
| 4-0 | Time offset: the low 5 bits of the timestamp |

```python
def expand_compressed_timestamp(last_ts: int, offset5: int) -> int:
    """last_ts: most recent full timestamp seen; offset5: low 5 bits from the header."""
    if offset5 >= (last_ts & 0x1F):
        return (last_ts & ~0x1F) + offset5
    return (last_ts & ~0x1F) + offset5 + 0x20   # the 5-bit counter rolled over
```

This works as long as consecutive messages are less than 32 s apart. For longer gaps, write a normal message with a full timestamp.

### 6.5 Definition messages

| Bytes | Field |
|---|---|
| 0 | Reserved |
| 1 | Architecture: 0 = little-endian, 1 = big-endian (applies to this message's data) |
| 2-3 | Global message number |
| 4 | Number of fields, N |
| next 3 × N | Per field: field definition number, size in bytes, base type |
| if header bit 5 is set | Number of developer fields M, then 3 × M bytes: field number, size, developer data index |

Redefining a local type in the middle of a file is normal. A writer can use local type 0 for `file_id` and later redefine it for records.

### 6.6 Base types

The base type byte has the endian-ability flag in bit 7 (set for multi-byte types) and the type number in bits 4-0.

| Byte | Name | Size | Invalid value |
|---|---|---|---|
| 0x00 | enum | 1 | 0xFF |
| 0x01 | sint8 | 1 | 0x7F |
| 0x02 | uint8 | 1 | 0xFF |
| 0x83 | sint16 | 2 | 0x7FFF |
| 0x84 | uint16 | 2 | 0xFFFF |
| 0x85 | sint32 | 4 | 0x7FFFFFFF |
| 0x86 | uint32 | 4 | 0xFFFFFFFF |
| 0x07 | string | n | 0x00 (null-terminated UTF-8) |
| 0x88 | float32 | 4 | 0xFFFFFFFF |
| 0x89 | float64 | 8 | 0xFFFFFFFFFFFFFFFF |
| 0x0A | uint8z | 1 | 0x00 |
| 0x8B | uint16z | 2 | 0x0000 |
| 0x8C | uint32z | 4 | 0x00000000 |
| 0x0D | byte | n | 0xFF in every byte |
| 0x8E | sint64 | 8 | 0x7FFFFFFFFFFFFFFF |
| 0x8F | uint64 | 8 | 0xFFFFFFFFFFFFFFFF |
| 0x90 | uint64z | 8 | 0x0 |

A field equal to its invalid sentinel means "no data". A field whose size is a multiple of its base type's size is an array.

### 6.7 Scale, offset, units, components, subfields

- **Physical value = raw / scale - offset.** Examples:
  - altitude: uint16, scale 5, offset 500, so metres = raw/5 - 500, covering -500 to about 12,607 m. `enhanced_altitude` (uint32) extends the range.
  - speed: uint16, scale 1000, in m/s. `enhanced_speed` is uint32.
  - distance: uint32, scale 100, in metres.
- **Components:** one field's bits expand into others. The legacy `speed` field also populates `enhanced_speed`, and `compressed_speed_distance` packs both values together.
- **Subfields:** a field's meaning depends on another field's value. For example, `event.data` means different things for different event types.
- **Accumulated fields:** counters that wrap around and must be summed with rollover handling.
- **Developer fields:** see 6.12.

### 6.8 Time in FIT

- `timestamp` is field 253 in most messages: uint32 seconds since 1989-12-31T00:00:00Z, which is Unix time 631,065,600 (**measured**).
- Date-time values below 0x10000000 are *system time*: seconds since the device powered on, not UTC.
- `local_timestamp` (in the activity message) records the device's local time, and is the only place a time zone shows up.
- For compressed timestamps, see 6.4.

### 6.9 Positions in semicircles

```python
def deg_to_semicircles(d: float) -> int:
    return round(d * (2**31 / 180))

def semicircles_to_deg(s: int) -> float:
    return s * (180 / 2**31)
```

Resolution is 8.4e-8°, about 9.3 mm (**measured**). The invalid value is 0x7FFFFFFF.

### 6.10 Messages you will use

| Message | Global # | Purpose |
|---|---|---|
| file_id | 0 | type (activity 4, workout 5, course 6, ...), manufacturer, product, serial_number, time_created |
| device_info | 23 | Devices and sensors |
| event | 21 | Timer start/stop, laps, markers |
| record | 20 | The samples: timestamp (253), position_lat (0), position_long (1), altitude (2), heart_rate (3), cadence (4), distance (5), speed (6), power (7), enhanced_speed (73), enhanced_altitude (78), and many more |
| lap | 19 | Per-lap summary |
| session | 18 | Per-sport summary |
| activity | 34 | Overall summary, including local_timestamp |
| course | 31 | Course name and sport |
| course_point | 32 | timestamp, position, distance, type, name |
| field_description | 206 | Declares a developer field |
| developer_data_id | 207 | Registers a developer data source |

Course point types include generic, summit, valley, water, food, danger, left, right, straight, first_aid, the climb categories, sprint, the forks, slight and sharp turns, u_turn, and segment start/end. Newer profiles keep adding types.

### 6.11 Activity file vs course file

**Activity** (what a device records):
1. file_id (type = activity)
2. device_info
3. event (timer start)
4. record, record, ... interleaved with events and laps
5. lap(s)
6. session(s)
7. activity

**Course** (what you send to a device for navigation):
1. file_id (type = course)
2. course (name, sport)
3. lap (start and end positions, total distance, total timer time)
4. event (timer start)
5. record, record, ... (positions, distance, altitude; timestamps synthesised from an assumed speed)
6. course_point messages (cues along the way)
7. event (timer stop)

Devices trigger cues by *distance along the course*. Records therefore need cumulative distance, and course points need a distance (or timestamp) consistent with the records.

### 6.12 Developer fields

FIT 2.0 lets any app declare its own fields *inside the file*:
1. A `developer_data_id` message carries an application ID (a 16-byte UUID) and a developer_data_index, say 0.
2. A `field_description` message declares a field: developer_data_index 0, field_definition_number 0, a base type (say uint16), a field name ("hacc"), units ("dm") and optionally a scale.
3. Your record definition message sets header bit 5 and lists the developer field (number 0, size 2, developer index 0).

A reader that has never heard of your app can still display "hacc: 42 dm". `field_description` can also name a native message and field that the developer field corresponds to.

> [!tip] Steal this
> Self-description at the field level, and not just at the layout level, is the most valuable idea in FIT. If you ever design an internal binary format, copy it.

### 6.13 CRC

- The file CRC is a CRC-16 computed over everything from the first header byte to the end of the records, and appended little-endian. The header CRC covers bytes 0 to 11.
- FIT's nibble-table algorithm is the standard CRC-16/ARC: reflected polynomial 0xA001, check value 0xBB3D for "123456789". This was **measured** by comparing both implementations on random data.

```python
FIT_CRC_TABLE = [0x0000, 0xCC01, 0xD801, 0x1400, 0xF001, 0x3C00, 0x2800, 0xE401,
                 0xA001, 0x6C00, 0x7800, 0xB401, 0x5000, 0x9C01, 0x8801, 0x4400]

def fit_crc16(data: bytes, crc: int = 0) -> int:
    for byte in data:
        tmp = FIT_CRC_TABLE[crc & 0xF]
        crc = (crc >> 4) & 0x0FFF
        crc = crc ^ tmp ^ FIT_CRC_TABLE[byte & 0xF]
        tmp = FIT_CRC_TABLE[crc & 0xF]
        crc = (crc >> 4) & 0x0FFF
        crc = crc ^ tmp ^ FIT_CRC_TABLE[(byte >> 4) & 0xF]
    return crc

assert fit_crc16(b"123456789") == 0xBB3D
```

### 6.14 Robustness and chaining

- A file can be *chained*: several complete FIT files concatenated, each with its own header and CRC.
- A truncated file (the battery died) can usually be decoded up to the last complete record by ignoring the file CRC. FIT's sequential structure makes it a good crash-tolerant recording format.
- Do not assume readers support big-endian architecture flags or unusual base types. Test with the SDK and FitCSVTool.

### 6.15 Size (measured)

| Variant | Bytes/point raw | gzip | Per hour raw | Per hour gzip |
|---|---|---|---|---|
| record (timestamp, lat, lon, altitude) | 15.0 | 9.8 | 52.7 KiB | 34.3 KiB |
| Same, with compressed timestamp headers | 11.0 | 7.8 | 38.7 KiB | 27.4 KiB |

> [!success] Verdict on FIT
> The best binary interchange format for fitness devices, and the only practical way to send courses to bike computers and watches. It is full of design ideas worth stealing: definitions plus data, developer fields, compressed timestamps. It is not a general waypoint-sharing format, it is binary, and Garmin steers it.

---

## Part 7 - TCX

### 7.1 What it is

TCX is Garmin's Training Center Database XML, version 2, from the era of the Garmin Training Center desktop software in the mid-2000s. It is fitness-oriented: activities are organised into laps, and it also covers courses (with course points) and workouts.

### 7.2 Structure

```xml
<TrainingCenterDatabase xmlns="http://www.garmin.com/xmlschemas/TrainingCenterDatabase/v2"
                        xmlns:ns3="http://www.garmin.com/xmlschemas/ActivityExtension/v2">
  <Activities>
    <Activity Sport="Running">
      <Id>2026-11-07T03:20:00Z</Id>
      <Lap StartTime="2026-11-07T03:20:00Z">
        <TotalTimeSeconds>1800</TotalTimeSeconds>
        <DistanceMeters>5000</DistanceMeters>
        <Calories>350</Calories>
        <Intensity>Active</Intensity>
        <TriggerMethod>Manual</TriggerMethod>
        <Track>
          <Trackpoint>
            <Time>2026-11-07T03:20:00Z</Time>
            <Position>
              <LatitudeDegrees>27.175015</LatitudeDegrees>
              <LongitudeDegrees>78.042155</LongitudeDegrees>
            </Position>
            <AltitudeMeters>171.0</AltitudeMeters>
            <DistanceMeters>0.0</DistanceMeters>
            <HeartRateBpm><Value>132</Value></HeartRateBpm>
            <Cadence>85</Cadence>
            <Extensions>
              <ns3:TPX><ns3:Speed>2.78</ns3:Speed><ns3:Watts>210</ns3:Watts></ns3:TPX>
            </Extensions>
          </Trackpoint>
        </Track>
      </Lap>
    </Activity>
  </Activities>
</TrainingCenterDatabase>
```

- **Sport:** Running, Biking or Other.
- **Lap TriggerMethod:** Manual, Distance, Location, Time or HeartRate.
- **Intensity:** Active or Resting.
- **Activity Id:** the activity's start time doubles as its identity.

### 7.3 Courses

```xml
<Courses>
  <Course>
    <Name>Morning Loop</Name>
    <Lap>...</Lap>
    <Track>...</Track>
    <CoursePoint>
      <Name>Water</Name>
      <Time>2026-11-07T03:40:00Z</Time>
      <Position>...</Position>
      <PointType>Water</PointType>
    </CoursePoint>
  </Course>
</Courses>
```

- **PointType values:** Generic, Summit, Valley, Water, Food, Danger, Left, Right, Straight, First Aid, 4th Category, 3rd Category, 2nd Category, 1st Category, Hors Category, Sprint.
- **Name limits:** the schema caps course names at 15 characters and course point names at 10.

### 7.4 Quirks

- The structure is fixed and lap-oriented: every trackpoint must sit inside a lap.
- `DistanceMeters` on each point is cumulative and computed by the device. Readers either trust it or recompute it.
- Trackpoints without a Position (indoor or sensor-only data) are legal.
- Element order is strict, and some uploaders validate strictly.
- FIT has superseded TCX for activities, but Strava and TrainingPeaks still accept it.

> [!success] Verdict on TCX
> Import only. Map Lap/Track/Trackpoint to your track (a segment per lap, or one segment), and CoursePoints to waypoints or cues.

---

## Part 8 - NMEA 0183 and the receiver-side family

### 8.1 What it is

- NMEA 0183 is the National Marine Electronics Association's serial protocol for marine electronics, first released in 1983: GPS receivers, chartplotters, autopilots, depth sounders. Every GNSS chip still speaks it.
- The physical layer was originally RS-422 at 4800 baud. Today it is carried over USB, Bluetooth, TCP/UDP, or an OS API.
- The standard itself is a paid document, but the common sentences are widely documented.
- Versions matter: 2.3, 3.01, 4.0, 4.10 and 4.11 each add fields (mode indicators, signal IDs, system IDs).

### 8.2 Sentence anatomy

```text
$GNGGA,032000.00,2710.5009,N,07802.5293,E,1,11,0.8,171.0,M,-50.0,M,,*5C<CR><LF>
 ^^ ^^^                                                              ^^
 |  |   comma-separated fields; an empty field means "no data"       checksum (hex)
 |  sentence type (GGA)
 talker ID (GN = combined multi-constellation solution)
```

- A sentence starts with `$` (or `!` for encapsulated data such as AIS) and ends with CR LF. The maximum length is 82 characters, including both.
- The checksum is the XOR of every byte between `$` and `*`, written as two hex digits.
- The values in this section are illustrative; the checksums are **measured** (computed).

```python
def nmea_checksum(body: str) -> str:
    c = 0
    for ch in body.encode("ascii"):
        c ^= ch
    return f"{c:02X}"

assert nmea_checksum("GPWPL,2710.5009,N,07802.5293,E,TAJGATE") == "0B"
```

- **Talker IDs:**
  - GP: GPS
  - GL: GLONASS
  - GA: Galileo
  - GB or BD: BeiDou
  - GQ: QZSS
  - GI: NavIC
  - GN: combined solution
- **Proprietary sentences** start with `$P` plus a manufacturer code: `$PUBX` (u-blox), `$PGRM` (Garmin), `$PMTK` (MediaTek), and so on.

### 8.3 Key sentences, field by field

**GGA (fix data):**

| # | Field | Example | Notes |
|---|---|---|---|
| 1 | UTC time, hhmmss.ss | 032000.00 | |
| 2-3 | Latitude ddmm.mmmm, N/S | 2710.5009,N | |
| 4-5 | Longitude dddmm.mmmm, E/W | 07802.5293,E | |
| 6 | Fix quality | 1 | 0 invalid, 1 GNSS, 2 DGNSS/SBAS, 3 PPS, 4 RTK fixed, 5 RTK float, 6 dead reckoning, 7 manual, 8 simulator |
| 7 | Satellites used | 11 | |
| 8 | HDOP | 0.8 | |
| 9-10 | Altitude above MSL, M | 171.0,M | |
| 11-12 | Geoid separation N, M | -50.0,M | Ellipsoidal h = altitude + N |
| 13 | Age of differential data | | |
| 14 | Differential station ID | | |

**RMC (recommended minimum):** `$GNRMC,032000.00,A,2710.5009,N,07802.5293,E,2.62,45.3,071126,,,A*4E`

The fields are: time; status (A valid, V void); latitude; longitude; speed over ground in **knots**; course over ground in degrees true; date as ddmmyy; magnetic variation with E/W; and a mode indicator (A autonomous, D differential, E estimated, N invalid, ...). Version 4.1 and later add a navigational status field.

**Other position and quality sentences:**
- **GSA:** mode (M manual or A automatic), fix type (1 none, 2 2D, 3 3D), up to 12 satellite IDs, then PDOP, HDOP and VDOP. Version 4.11 adds a system ID.
- **GSV:** satellites in view, spread over several sentences: total sentences, sentence number, satellites in view, then per satellite its ID, elevation, azimuth and SNR (dB-Hz). Version 4.10 adds a signal ID.
- **VTG:** course (true and magnetic), and speed in knots and km/h, plus mode.
- **GLL:** latitude, longitude, time, status, mode.
- **ZDA:** time, day, month, *four-digit* year and local zone offset. It is the only common sentence with a full date.
- **GST:** pseudorange error statistics: RMS, error ellipse (semi-major axis, semi-minor axis, orientation), and latitude/longitude/altitude standard deviations in metres. This is the closest NMEA gets to an "accuracy in metres".

**Navigation sentences.** NMEA also carries waypoints and routes:
- **WPL** (waypoint location): `$GPWPL,2710.5009,N,07802.5293,E,TAJGATE*0B`.
- **RTE** (routes): total sentences, sentence number, c (complete) or w (working route), route ID, then the waypoint IDs.
- **RMB** (navigation to a destination): XTE, origin, destination, range, bearing, closing velocity, arrival flag.
- **BOD** (bearing from origin to destination), **XTE** (cross-track error) and **APB** (autopilot sentence).

### 8.4 Pitfalls

- ddmm.mmmm is not decimal degrees.
- RMC's year has two digits, so you need a pivot (for example, 80-99 means the 1900s).
- GGA has no date. Combine it with RMC or ZDA, and handle midnight rollover.
- Speeds are in knots: 1 knot = 0.514444 m/s.
- Empty fields mean "no data", not zero.
- With multiple constellations, some receivers use GN for solution sentences but constellation-specific talkers for satellite sentences.
- Old devices may omit the checksum. If it is present and wrong, reject the sentence.
- Old receivers suffer from GPS week rollover (1.8).

### 8.5 Getting NMEA on phones

- **Android:** `LocationManager.addNmeaListener` (`OnNmeaMessageListener`) delivers the chip's sentences with timestamps. The content and talker IDs vary by chipset.
- **iOS:** there is no access to the internal chip's NMEA. You only get NMEA from external receivers over Bluetooth or accessory protocols.

### 8.6 The neighbours

- **NMEA 2000** is an unrelated binary protocol on a CAN bus, used on boats (messages are called PGNs).
- **u-blox UBX** is the binary protocol of u-blox receivers, common in hobbyist GPS modules such as the NEO series. A frame consists of:
  - sync characters 0xB5 0x62;
  - class and ID;
  - a 2-byte little-endian length;
  - the payload;
  - a 2-byte Fletcher checksum (CK_A, CK_B).

  The NAV-PVT message carries a complete fix in a single message.
- **RTCM 3** carries correction messages for DGNSS and RTK, streamed over NTRIP (an HTTP-like protocol served by "casters").
- **RINEX** (Receiver Independent Exchange Format) holds raw observations as text: pseudorange, carrier phase, Doppler, signal strength, plus navigation messages. It is used for post-processing (PPK) to centimetre accuracy. Android's raw GNSS measurements can be logged and converted to RINEX; Google's GnssLogger app does this.

### 8.7 NMEA as a test fixture

- During field tests, record raw NMEA (alongside your processed fixes). Replay it in CI to drive your recorder and navigator deterministically: same input, same track, same off-route events.
- Existing tools (for example `gpsfake` from the gpsd project) replay NMEA logs.

> [!success] Verdict on NMEA 0183
> Not a sharing format. It is essential as a debug log and test fixture, and you need to know it to read hardware receivers.

---

## Part 9 - IGC

### 9.1 Purpose

IGC is the flight-recorder format of the FAI's International Gliding Commission, used for gliding, paragliding and hang-gliding competitions and records. The commission's GNSS Flight Recorder Approval Committee (GFAC) approves the loggers, and a file's integrity can be checked cryptographically.

### 9.2 Record types

Each line starts with a one-letter record type.

| Record | Content |
|---|---|
| A | Logger manufacturer and serial (first line) |
| H | Headers: date, pilot, glider type and ID, logger hardware and firmware, sensors |
| I | Declares extensions appended to every B record (byte ranges and codes) |
| J | Declares extensions for K records |
| C | Task declaration (waypoints) |
| D | Differential GNSS info |
| E | Events, e.g. PEV (pilot event button) |
| F | Satellite constellation in use |
| B | **Fixes**: one per sample |
| K | Less frequent data, as declared by J |
| L | Logbook and comments |
| G | Security signature |

### 9.3 B record layout

```text
B 032000 2710501N 07802529E A 00170 00171 [extensions declared by the I record]
| |      |        |         | |     |
| |      |        |         | |     GNSS altitude, metres (5 digits)
| |      |        |         | pressure altitude, metres, ISA 1013.25 hPa (5 digits)
| |      |        |         fix validity: A = 3D fix, V = 2D or no fix
| |      |        longitude DDDMMmmm + E/W (minutes x 1000)
| |      latitude DDMMmmm + N/S
| UTC time HHMMSS
record type
```

Written without the spaces, the record is `B0320002710501N07802529EA0017000171`. The core B record is 35 bytes (**measured**), so extensions start at byte 36.

### 9.4 The I record: self-describing columns

`I023638FXA3941ENL` means:
- `02`: there are two extensions.
- `3638FXA`: bytes 36 to 38 hold FXA (fix accuracy in metres).
- `3941ENL`: bytes 39 to 41 hold ENL (engine noise level, used to detect a motor glider's engine running).

This keeps fixed-width columns while still allowing new ones.

### 9.5 Tasks

C records declare the task:
1. The first C line carries the declaration time, flight date, task number, number of turnpoints and a description.
2. Then there is one C line per point (takeoff, start, each turnpoint, finish, landing), each with a latitude, longitude and name.

A task is effectively a route.

### 9.6 Security

- G records hold an approved logger's signature over the file's contents. Any edit invalidates it.
- Each manufacturer provides a validation program.

The lesson: if your app ever needs to prove "this track was recorded on this device and not edited" (races, challenges, audits), sign the export.

### 9.7 Altitude declaration

Every fix carries both pressure altitude and GNSS altitude. Newer revisions of the specification add header records (HFALG and HFALP) declaring whether the GNSS altitude is ellipsoidal or geoid-referenced, and what the pressure altitude refers to. That is exactly the vertical-datum honesty that GPX lacks.

### 9.8 Lessons for your own designs

- Fixed-width, line-oriented records are trivially streamable and robust: a truncated file loses only its last line.
- Declare extensions in the header (as the I record does) so the core layout never changes.
- Carry both altitude sources, and declare their references.
- Sign files when you need tamper evidence.

---

## Part 10 - The long tail

### 10.1 Groundspeak LOC

```xml
<loc version="1.0" src="Groundspeak">
  <waypoint>
    <name id="GC1ABCD"><![CDATA[Example cache by someone]]></name>
    <coord lat="27.175015" lon="78.042155"/>
    <type>Geocache</type>
    <link text="Cache Details">https://coord.info/GC1ABCD</link>
  </waypoint>
</loc>
```

LOC holds waypoints only. It is legacy: the geocaching world moved to GPX with `groundspeak:` extensions (3.10).

### 10.2 OziExplorer

These are text formats from the Windows mapping application, still popular in off-road and expedition circles.
- **`.wpt` (waypoints):** four header lines, then CSV with: number, name, latitude, longitude, date (Delphi days since 1899-12-30), symbol, ..., description, ..., altitude in **feet** (-777 means unknown), and so on.
- **`.plt` (tracks):** six header lines, then rows of: latitude, longitude, segment flag (1 = start a new segment), altitude in **feet** (-777 = unknown), Delphi date, date string, time string.
- **`.rte`:** routes.
- **The header names the datum.** It is often WGS 84, but not always.

Pitfalls: feet, Delphi dates, the datum line, and Windows-1252 encoding.

### 10.3 Garmin proprietary formats

- **GDB** is the MapSource/BaseCamp database: binary and undocumented. GPSBabel reverse-engineered it.
- **FPL** is Garmin's flight-plan XML for aviation: waypoints with identifiers, and route legs.
- **IMG** files are Garmin map tiles, not user data.
- Garmin devices themselves exchange user data as GPX, and FIT for activities and courses.

### 10.4 App-native binaries

- Organic Maps' **KMB** is binary KML.
- OsmAnd's **OBF** is its map data format; its docs describe converting GPX to OBF for performance.

These are not interchange formats. They are evidence that apps keep a fast internal representation and convert to a standard at the boundary.

### 10.5 CSV

- There is no standard for geodata in CSV; RFC 4180 covers only the CSV syntax.
- Importers rely on column-detection heuristics:
  - lat / latitude / y for latitude;
  - lon / lng / long / longitude / x for longitude;
  - DMS strings;
  - a WKT geometry column (My Maps understands WKT in CSV files and Sheets).
- Locale issues: European Excel exports use semicolon separators and decimal commas.
- CSV is great for spreadsheet users and bulk waypoint import, and useless for tracks with metadata.

### 10.6 Shapefile

ESRI's 1990s format is a set of files:
- `.shp` (geometry)
- `.shx` (index)
- `.dbf` (attributes, in dBase format)
- `.prj` (the CRS as WKT)
- `.cpg` (encoding)

Its limits:
- one geometry type per file;
- 10-character field names;
- 254-character strings;
- 2 GB per file;
- dates without times;
- encoding chaos.

It is still common in government and NGO GIS data. Import it through GDAL if you must; never export it from a navigator.

### 10.7 GML

The Geography Markup Language (ISO 19136) is the OGC's comprehensive XML grammar for geographic features. It is heavy and CRS-aware: axis order follows the CRS definition, so EPSG:4326 means latitude first. WFS services and national datasets use it. KML borrowed ideas from it but is far simpler.

### 10.8 OpenStreetMap formats

OSM XML and PBF hold map data: nodes, ways and relations with tags. They are not user waypoints, but two facts matter: GPS traces uploaded to OSM are GPX, and OSM stores coordinates with 7 decimals.

### 10.9 Columnar and indexed binaries

- **FlatGeobuf** stores FlatBuffers-encoded features with an optional packed Hilbert R-tree index. It is streamable, and readable through HTTP range requests. It is great for large static datasets (POI packs, trail networks), but not for timed tracks.
- **GeoParquet** is Parquet columnar files with geometry columns, for analytics over many tracks on a server (DuckDB, Spark).
- **TopoJSON and Geobuf** are covered in 5.7.

### 10.10 OGC Moving Features

The OGC's standard encodings (JSON, CSV, XML) for trajectories with time-varying properties. They are the "standards-correct" answer for timed tracks, with little consumer support.

### 10.11 Universal translators

- **GPSBabel** converts between roughly 150 formats, including obscure device formats, from the command line or a GUI. Use it as a reference implementation in tests: `gpsbabel -i gpx -f in.gpx -o kml -F out.kml`.
- **GDAL/OGR** is the GIS world's core library. Its vector drivers cover GPX, KML, LIBKML, GeoJSON, GeoJSONSeq, GPKG, FlatGeobuf, CSV, Shapefile, GML, OSM and Parquet. For example, `ogr2ogr -f GeoJSON out.geojson in.gpx tracks`. The GPX driver exposes the layers waypoints, routes, tracks, route_points and track_points.

---

## Part 11 - Comparing everything

### 11.1 Concept mapping

| Concept | GPX 1.1 | KML 2.2 | GeoJSON | FIT | TCX |
|---|---|---|---|---|---|
| Waypoint | `wpt` | Placemark + Point | Feature + Point | course_point (inside courses) | CoursePoint (courses only) |
| Name | `name` | `name` | `properties.name` (convention) | course_point.name | CoursePoint/Name |
| Description | `desc`, `cmt` | `description` (HTML) | `properties.description` | none | Notes |
| Icon | `sym` (Garmin names) | IconStyle/Icon/href | `marker-symbol` (simplestyle) | course_point.type | PointType |
| Colour | extension | IconStyle / LineStyle `color` (aabbggrr) | `marker-color`, `stroke` (simplestyle) | none | none |
| Category / folder | `type`, extensions | Folder | properties (flat) | none | none |
| Time of a point | `time` | TimeStamp / `when` | `properties.time` (convention) | `timestamp` | Time |
| Elevation | `ele` (MSL by intent) | 3rd coordinate + altitudeMode (MSL) | 3rd coordinate (ellipsoidal) | altitude / enhanced_altitude | AltitudeMeters |
| GNSS quality | `fix`, `sat`, `hdop`, `vdop`, `pdop` | ExtendedData only | properties only | some fields | none |
| Accuracy in metres | extension only | ExtendedData only | properties only | record.gps_accuracy | none |
| Route | `rte` / `rtept` | LineString (no route semantics) + Placemarks | LineString | course | Course |
| Track | `trk` / `trkseg` / `trkpt` | gx:Track (or LineString without time) | LineString / MultiLineString + coordTimes | activity records | Activity / Lap / Track |
| Segments | `trkseg` | gx:MultiTrack, MultiGeometry | MultiLineString | timer stop/start events | Laps (not quite segments) |
| Speed, heart rate, cadence | Garmin TrackPointExtension | gx:SimpleArrayData | properties arrays (convention) | native fields | native elements + TPX |
| Polygon | none | Polygon | Polygon | none | none |
| Hierarchy | none | Document / Folder | none | none | none |
| Photos | `link` | `description` img, PhotoOverlay | properties URL | none | none |
| Stable ID | none (extension) | `id` attribute | `Feature.id` | none | Activity Id (start time) |

### 11.2 Conventions side by side

| | GPX | KML | GeoJSON | FIT | NMEA | IGC |
|---|---|---|---|---|---|---|
| Axis order | Named attributes | lon,lat,alt | [lon, lat, h] | Named fields | lat then lon | lat then lon |
| Coordinate form | Decimal degrees | Decimal degrees | Decimal degrees | int32 semicircles | ddmm.mmmm + hemisphere | DDMMmmm + hemisphere |
| Elevation | `ele`, MSL by intent | MSL (EGM96) when absolute | Ellipsoidal | Metres (scale 5, offset 500) | MSL, with N separately | Pressure + GNSS |
| Time | xsd:dateTime, UTC | xsd:dateTime | No standard | uint32 s since 1989-12-31 | hhmmss.ss + ddmmyy | HHMMSS + date header |
| Colour | none | aabbggrr | #rrggbb (convention) | none | none | none |
| Extensibility | Namespaced extensions | ExtendedData, namespaces | properties, foreign members | Developer fields | Proprietary sentences | I/J records |

### 11.3 Scorecard

| Criterion (Part 2) | GPX | KML/KMZ | GeoJSON | FIT | TCX |
|---|---|---|---|---|---|
| Expressiveness | Good; no polygons or hierarchy | Excellent | Good geometry, but flat | Activities and courses | Activities and courses |
| Per-point data | Excellent (time native, plus extensions) | OK (gx:Track arrays) | Weak (conventions only) | Excellent | Good |
| Semantic clarity | Good (WGS84 stated, `ele` ambiguous) | Good | Excellent (RFC) | Excellent (Profile) | Good |
| Presentation | Weak (extensions only) | Excellent | Basic (simplestyle) | None | None |
| Extensibility | Excellent | Good | Free-form | Excellent | Limited |
| Forward compatibility | Good (lax) | Varies by reader | Good | Good | Weak (strict) |
| Round-trip fidelity | Good, with an ID extension | Good, with ExtendedData | Good | Good | Weak |
| Ecosystem (GPS world) | Widest | Google and GIS | Web and GIS | Fitness devices | Fitness, legacy |
| Size, B/point raw / gzip | 103 / 10.8 | 85 / 10.0 | 51 / 9.0 | 11 to 15 / 8 to 10 | Bigger than GPX (not measured) |
| Streamable | Yes | Mostly (see 4.12) | With the seq variants | Yes | Yes |
| Strictness | Schema exists; real files often invalid | Schema exists; readers lenient | RFC; easy | Profile; strict | Schema; strict uploaders |
| Security surface | Low (XML only) | High (HTML, NetworkLink, ZIP) | Low | Low | Low |
| Governance | Stable since 2004 | OGC, plus Google practice | IETF | Garmin | Garmin, frozen |
| Debuggability | Excellent | Good | Excellent | Needs tools | Good |

### 11.4 Measured sizes, all formats

Synthetic 1 Hz walking track, 36,000 points. Each point carries time, lat, lon and elevation unless noted.

| Encoding | Bytes/point raw | Bytes/point gzip | Per hour raw | Per hour gzip |
|---|---|---|---|---|
| GPX 1.1 | 103.0 | 10.8 | 362 KiB | 38 KiB |
| GPX + Garmin speed/course per point | 253.7 | 17.1 | 892 KiB | 60 KiB |
| KML gx:Track | 85.0 | 10.0 | 299 KiB | 35 KiB |
| KML LineString (no time) | 26.0 | 6.6 | 91 KiB | 23 KiB |
| GeoJSON LineString + coordTimes | 50.8 | 9.0 | 179 KiB | 32 KiB |
| GeoJSON LineString (no time) | 27.8 | 6.6 | 98 KiB | 23 KiB |
| CSV (time, lat, lon, ele) | 47.0 | 9.8 | 165 KiB | 35 KiB |
| FIT records | 15.0 | 9.8 | 53 KiB | 34 KiB |
| FIT, compressed timestamps | 11.0 | 7.8 | 39 KiB | 27 KiB |
| Internal: delta + zigzag + varint columns (e7) | 5.6 | 3.9 (zlib) | 20 KiB | 14 KiB |

> [!note] What the numbers say
> - After gzip, every text format lands at 7 to 17 bytes per point. Verbosity mostly costs on disk and in parsing time, not over the wire.
> - Structure-aware encoding (the last row, detailed in 13.9) beats generic compression of any interchange format by 2 to 3 times. That is why it belongs in your internal store and not in your share files.

### 11.5 Ecosystem (late 2026; re-check before relying on a detail)

| Destination | Reads | Notes |
|---|---|---|
| Garmin devices (handhelds, watches, bike computers) | GPX, FIT | KMZ only for Custom Maps overlays |
| Other bike computers | FIT, GPX (usually via companion apps) | FIT preferred for courses |
| Strava | Uploads FIT, TCX, GPX | |
| Komoot | GPX | |
| OsmAnd | GPX natively (with `osmand:` extensions); KML/KMZ import | |
| Organic Maps | Imports KML, KMZ, KMB, GPX, GeoJSON; exports KMZ, GPX, GeoJSON | Native storage is KML |
| Google My Maps | KML, KMZ, GPX, CSV, TSV, XLSX, Sheets | Subset import |
| Google Earth (web and mobile) | KML, KMZ, GeoJSON, zipped Shapefile | Convert GPX first |
| Google Earth Pro (desktop) | KML/KMZ natively; opens GPX | |
| QGIS / GDAL | Everything in this note except FIT | |
| Web maps (Leaflet, MapLibre, OpenLayers) | GeoJSON natively; plugins for GPX and KML | |
| OpenStreetMap traces | GPX | |

---

## Part 12 - Choosing and designing your interchange

### 12.1 The decision

**Export set:**

| Priority | Format | Why |
|---|---|---|
| 1 (primary) | GPX 1.1 + your extension profile | Universal reach in the GPS world, time on every point, GNSS fields, and a namespaced extension that carries everything else |
| 2 | KMZ (KML 2.2 + gx) | Google Earth, My Maps and GIS users; polygons; good presentation |
| 3 | GeoJSON | Your web viewer, backend API, and web-map users |
| 4 (optional) | FIT course | Bike computers and watches |

**Import set:**
- GPX (1.0, 1.1, gzipped), KML, KMZ, GeoJSON, FIT, TCX and CSV.
- Optionally IGC, LOC and OziExplorer, through a converter.

### 12.2 When KML should lead instead

KML is the only standard that carries certain objects through interchange:
- polygons (zones, areas);
- georeferenced image overlays;
- nested folders.

If those are core to your app, make KML/KMZ primary and write GPX as the secondary "for devices" export, accepting that polygons are lost. Organic Maps took this path: it keeps bookmarks and tracks natively in KML, and later added GPX export because users kept asking for it. That shows how strongly the GPS world gravitates towards GPX.

### 12.3 Designing your GPX extension profile

**Principles:**
1. **One namespace you control, versioned in the URI**, e.g. `https://<your-domain>/xmlns/gpx/1`. The URI does not have to resolve, but hosting the XSD there helps.
2. **A short, stable prefix** in your files. Readers must not depend on the prefix, only on the URI.
3. **Additive evolution within v1.** Add only new optional elements, and never change the meaning or units of existing ones. A breaking change gets a new namespace (`/2`), and readers keep accepting `/1`.
4. **Reuse well-known extensions** where they exist, so other apps understand your data:
   - Garmin TrackPointExtension v2 for speed, course and heart rate.
   - `gpxx:DisplayColor` (the nearest of the 16 named colours) for colour.
   - Optionally `osmand:color` and `osmand:icon` for OsmAnd users.
5. **Units are fixed and documented:** metres, seconds, m/s, degrees, and UTC times.
6. **Use GPX's own fields first** (`name`, `desc`, `sym`, `type`, `time`, `ele`, `link`). Use extensions only for what GPX cannot say.
7. **Keep per-point extensions lean.** Measured: the Garmin per-point extension costs about 150 bytes per point raw.
8. **Make every object identifiable** with a UUID, for de-duplication on re-import.
9. **Mark derived values** as derived, so no one mistakes them for measurements.

**Proposed element set** (prefix `nav`):

| Where | Element | Type | Meaning |
|---|---|---|---|
| metadata/extensions | `nav:profile` | string | "nav-gpx/1" plus the app version |
| | `nav:eleRef` | enum | How `ele` was produced: msl-egm96, msl-egm2008, msl-device, ellipsoid, baro, dem, unknown |
| | `nav:collections` | container | Collection definitions (id, name, colour, icon) |
| wpt/extensions | `nav:id` | UUID | Stable identity |
| | `nav:collection` | UUID | Membership |
| | `nav:icon` | token | Your icon ID (`sym` carries the Garmin-name fallback) |
| | `nav:color` | #RRGGBB | Exact colour |
| | `nav:hacc`, `nav:vacc` | decimal (m) | Horizontal and vertical accuracy |
| | `nav:created`, `nav:updated` | dateTime | Lifecycle times |
| | `nav:notes` | string | Rich notes (plain text or Markdown) |
| trk/extensions | `nav:id`, `nav:color`, `nav:width`, `nav:activity` | | Identity and appearance |
| | `nav:stats` | attributes distance_m, moving_s, gain_m, loss_m, derived | Your computed stats, flagged as derived |
| trkpt/extensions | `gpxtpx:TrackPointExtension` | reused | speed, course |
| | `nav:hacc`, `nav:vacc`, `nav:baro`, `nav:src` | | Accuracy, barometric height (m), source (gnss / fused / manual) |

**An XSD for the namespace:**

```xml
<?xml version="1.0" encoding="UTF-8"?>
<xsd:schema xmlns:xsd="http://www.w3.org/2001/XMLSchema"
            targetNamespace="https://example.com/xmlns/gpx/1"
            xmlns="https://example.com/xmlns/gpx/1"
            elementFormDefault="qualified">

  <xsd:simpleType name="uuidType">
    <xsd:restriction base="xsd:string">
      <xsd:pattern value="[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"/>
    </xsd:restriction>
  </xsd:simpleType>

  <xsd:simpleType name="colorType">
    <xsd:restriction base="xsd:string">
      <xsd:pattern value="#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?"/>
    </xsd:restriction>
  </xsd:simpleType>

  <xsd:simpleType name="eleRefType">
    <xsd:restriction base="xsd:token">
      <xsd:enumeration value="msl-egm96"/>
      <xsd:enumeration value="msl-egm2008"/>
      <xsd:enumeration value="msl-device"/>
      <xsd:enumeration value="ellipsoid"/>
      <xsd:enumeration value="baro"/>
      <xsd:enumeration value="dem"/>
      <xsd:enumeration value="unknown"/>
    </xsd:restriction>
  </xsd:simpleType>

  <xsd:element name="profile" type="xsd:string"/>
  <xsd:element name="eleRef" type="eleRefType"/>
  <xsd:element name="id" type="uuidType"/>
  <xsd:element name="collection" type="uuidType"/>
  <xsd:element name="icon" type="xsd:token"/>
  <xsd:element name="color" type="colorType"/>
  <xsd:element name="width" type="xsd:decimal"/>
  <xsd:element name="activity" type="xsd:token"/>
  <xsd:element name="hacc" type="xsd:decimal"/>
  <xsd:element name="vacc" type="xsd:decimal"/>
  <xsd:element name="baro" type="xsd:decimal"/>
  <xsd:element name="src" type="xsd:token"/>
  <xsd:element name="created" type="xsd:dateTime"/>
  <xsd:element name="updated" type="xsd:dateTime"/>
  <xsd:element name="notes" type="xsd:string"/>

  <xsd:element name="collections">
    <xsd:complexType>
      <xsd:sequence>
        <xsd:element name="c" maxOccurs="unbounded">
          <xsd:complexType>
            <xsd:attribute name="id" type="uuidType" use="required"/>
            <xsd:attribute name="name" type="xsd:string" use="required"/>
            <xsd:attribute name="color" type="colorType"/>
            <xsd:attribute name="icon" type="xsd:token"/>
          </xsd:complexType>
        </xsd:element>
      </xsd:sequence>
    </xsd:complexType>
  </xsd:element>

  <xsd:element name="stats">
    <xsd:complexType>
      <xsd:attribute name="distance_m" type="xsd:decimal"/>
      <xsd:attribute name="moving_s" type="xsd:decimal"/>
      <xsd:attribute name="gain_m" type="xsd:decimal"/>
      <xsd:attribute name="loss_m" type="xsd:decimal"/>
      <xsd:attribute name="derived" type="xsd:boolean" fixed="true"/>
    </xsd:complexType>
  </xsd:element>
</xsd:schema>
```

**A complete example file in the profile:**

```xml
<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="YourApp 0.4.0 (Android)"
     xmlns="http://www.topografix.com/GPX/1/1"
     xmlns:nav="https://example.com/xmlns/gpx/1"
     xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v2"
     xmlns:gpxx="http://www.garmin.com/xmlschemas/GpxExtensions/v3">
  <metadata>
    <name>Agra day out</name>
    <time>2026-11-07T09:00:00Z</time>
    <extensions>
      <nav:profile>nav-gpx/1; YourApp 0.4.0</nav:profile>
      <nav:eleRef>msl-egm2008</nav:eleRef>
      <nav:collections>
        <nav:c id="0193f2c4-0000-7000-8000-000000000001" name="Meeting points" color="#E53935" icon="flag"/>
      </nav:collections>
    </extensions>
  </metadata>

  <wpt lat="27.1750150" lon="78.0421550">
    <ele>171.0</ele>
    <time>2026-11-07T03:20:00Z</time>
    <name>Taj Mahal gate</name>
    <desc>Meet here, east gate queue</desc>
    <sym>Flag, Red</sym>
    <type>Meeting points</type>
    <extensions>
      <nav:id>0193f2c4-7a10-7c3e-9a51-1f3b5c2d8e01</nav:id>
      <nav:collection>0193f2c4-0000-7000-8000-000000000001</nav:collection>
      <nav:icon>flag</nav:icon>
      <nav:color>#E53935</nav:color>
      <nav:hacc>3.8</nav:hacc>
      <nav:created>2026-11-07T03:20:00Z</nav:created>
      <nav:updated>2026-11-07T03:25:12Z</nav:updated>
    </extensions>
  </wpt>

  <trk>
    <name>Morning walk</name>
    <type>walking</type>
    <extensions>
      <gpxx:TrackExtension><gpxx:DisplayColor>Blue</gpxx:DisplayColor></gpxx:TrackExtension>
      <nav:id>0193f2c5-1b22-7d10-8c11-5a6b7c8d9e0f</nav:id>
      <nav:color>#1E88E5</nav:color>
      <nav:activity>walking</nav:activity>
      <nav:stats distance_m="4870.2" moving_s="3412" gain_m="38.0" loss_m="35.5" derived="true"/>
    </extensions>
    <trkseg>
      <trkpt lat="27.1750150" lon="78.0421550">
        <ele>171.0</ele>
        <time>2026-11-07T03:20:00.000Z</time>
        <extensions>
          <gpxtpx:TrackPointExtension>
            <gpxtpx:speed>1.36</gpxtpx:speed>
            <gpxtpx:course>45.3</gpxtpx:course>
          </gpxtpx:TrackPointExtension>
          <nav:hacc>3.8</nav:hacc>
        </extensions>
      </trkpt>
    </trkseg>
  </trk>
</gpx>
```

Any GPX reader sees a normal waypoint and track, Garmin devices also pick up the colour and speed, and your own app recovers everything losslessly.

### 12.4 Field mapping from your internal model

| Internal field | GPX profile | KML/KMZ | GeoJSON | FIT course |
|---|---|---|---|---|
| uuid | `nav:id` | Placemark `id` + ExtendedData `nav:id` | `Feature.id` | none |
| name | `name` | `name` | `properties.name` | course.name / course_point.name |
| notes | `desc` | `description` (CDATA) | `properties.description` | none |
| icon | `sym` (Garmin name) + `nav:icon` | IconStyle href (shipped in the KMZ) + ExtendedData | `marker-symbol` + `properties.icon` | course_point.type (nearest) |
| colour | `gpxx:DisplayColor` (nearest) + `nav:color` | IconStyle / LineStyle color (aabbggrr) | `marker-color` / `stroke` | none |
| collection | `type` (name) + `nav:collection` | Folder | `properties.collection` | none |
| lat / lon | attributes, 7 decimals | coordinates lon,lat | [lon, lat] | semicircles |
| height | `ele` (converted to MSL) + `nav:eleRef` | altitude with `absolute` (MSL), or clampToGround | 3rd coordinate (ellipsoidal) | altitude (MSL) |
| time | `time` | TimeStamp / gx:Track `when` | `properties.time` / coordTimes | timestamp |
| accuracy | `nav:hacc` / `nav:vacc` | SimpleArrayData / Data | properties | record.gps_accuracy |
| speed, course | `gpxtpx:speed` / `gpxtpx:course` | SimpleArrayData | properties arrays | record.speed / enhanced_speed |
| segments | `trkseg` | gx:MultiTrack (interpolate 0) | MultiLineString | timer stop/start events |

### 12.5 Export rules

- **Elevation:** convert to MSL for GPX, KML and FIT, and keep ellipsoidal height for GeoJSON. Always declare which you wrote.
- **Coordinates:** 7 decimals in GPX and KML if your store is e7 (a lossless round trip); 6 in GeoJSON for smaller web payloads.
- **Time:** UTC with `Z`; include milliseconds only when they are not zero.
- **IDs:** always export them.
- **Simplification:** never simplify a recorded track in an export unless the user asks. Offer "simplified for sharing" explicitly, and mark it (for example with a `nav:simplified` epsilon).
- **Big exports:** stream them.
- **File names:** sanitise them, include the date, and use the right extension.
- **Media types:** `application/gpx+xml`, `application/vnd.google-earth.kmz`, `application/vnd.google-earth.kml+xml`, `application/geo+json`.

### 12.6 Import pipeline

```mermaid
flowchart LR
    A[File or share intent] --> B{Sniff the content}
    B -->|ZIP magic PK| Z[KMZ or zipped GPX: list entries safely]
    B -->|gzip magic 1F 8B| G[Decompress with a size cap]
    B -->|FIT signature at byte 8| F[FIT decoder]
    B -->|XML root gpx, kml, tcx, loc| X[XML pull parser]
    B -->|JSON object| J[GeoJSON parser]
    B -->|delimited text| C[CSV heuristics]
    Z --> X
    G --> B
    X --> N[Normalise to the internal model]
    J --> N
    F --> N
    C --> N
    N --> V[Validate and sanitise]
    V --> D[De-duplicate by ID, then by heuristics]
    D --> P[Preserve unknown extensions verbatim]
    P --> S[(Store)]
```

1. **Sniff by content, not by extension:**
   - ZIP starts with `PK\x03\x04`.
   - gzip starts with `1F 8B`.
   - FIT has `.FIT` at bytes 8 to 11.
   - For XML, the root element name plus namespace identifies GPX, KML, TCX or LOC.
   - GeoJSON is a JSON object whose `type` is FeatureCollection, Feature or a geometry type.
   - IGC starts with an A record.
   - NMEA lines start with `$`.
2. **Parse** with streaming parsers, under size limits (Part 14).
3. **Normalise:**
   - units;
   - heights: convert declared or assumed MSL to your internal ellipsoidal height, and record how;
   - times to UTC;
   - coordinates to e7.
4. **Validate:** ranges, NaN, plausible dates. Drop or flag bad points.
5. **De-duplicate:** match `nav:id`, `Feature.id` or Placemark `id` first. Otherwise use a heuristic (same name, within 5 to 10 m, same time) and offer a merge.
6. **Preserve unknown extensions** per object, as raw XML, for re-export.
7. **Summarise** for the user before committing: N waypoints, M tracks, any warnings.

### 12.7 Testing interchange

- **Golden files:** build a corpus of real-world files from many apps (Garmin, OsmAnd, Strava, Komoot, Google Earth, My Maps, Organic Maps), including broken ones, and assert the parsed results.
- **Schema validation** of every export in CI: xmllint with the GPX and KML XSDs, plus a GeoJSON validator.
- **Round-trip tests:** internal -> GPX -> internal must be lossless. Make them property-based, generating random data.
- **Cross-tool checks:** run your exports through GPSBabel and ogr2ogr, and compare point counts, bounds and times.
- **Fuzzing:** feed mutated files to the parsers (libFuzzer, AFL or Go's native fuzzing) to catch crashes and hangs.
- **Device tests:** load exports on at least one Garmin device or Garmin app, OsmAnd, and Google Earth.

### 12.8 If you ever design a new interchange format anyway

The checklist:
- [ ] It is versioned and self-identifying (magic bytes, or a root element plus a version).
- [ ] Fields are self-describing, or the schema is published.
- [ ] Units, horizontal and vertical datums, and the time scale (UTC) are explicit.
- [ ] Latitude and longitude are named, or there is a single documented axis order.
- [ ] It is forward compatible: readers ignore unknown fields, and writers never reuse field numbers.
- [ ] Objects have stable IDs.
- [ ] It is streamable: a header, then records, with an optional index at the end.
- [ ] It has integrity checks (a CRC per chunk), and optionally a signature.
- [ ] There is a reference implementation, test vectors, and a converter to GPX.

And the honest conclusion: the moment a custom format leaves your app, nobody can read it. Keep custom formats internal (Part 13), and share through GPX and KMZ.

---

## Part 13 - Internal storage

### 13.1 What the store must do

- **Record** at 1 Hz (sometimes 5 to 10 Hz) for many hours. It must survive app kills, OS kills, reboots and dead batteries, losing at most a few seconds.
- **Be gentle on battery and flash:** few, batched writes.
- **Serve the map:** answer "which waypoints and track pieces are in this viewport?" in milliseconds.
- **Serve navigation:** find the nearest route segment and the progress along the route on every fix, with no hiccups.
- **Support edits:**
  - rename, move and recolour waypoints;
  - split, trim and merge tracks;
  - undo.
- **Export and import losslessly** (Part 12).
- **Evolve:** schema migrations across app versions.
- **Optionally sync** across devices.
- **Stay small:** years of tracks on a phone.

### 13.2 Store raw, derive the rest

Raw samples are immutable facts. Everything else is *derived* and can be recomputed:
- distance;
- a smoothed track;
- simplified previews;
- statistics and elevation gain;
- map-matched geometry.

Treat derived data as a cache. Tag it with the version of the algorithm that produced it, so improving an algorithm means recomputing, not migrating.

### 13.3 Logical data model

```mermaid
erDiagram
    COLLECTION ||--o{ WAYPOINT : contains
    COLLECTION ||--o{ TRACK : contains
    COLLECTION ||--o{ ROUTE : contains
    TRACK ||--|{ SEGMENT : has
    SEGMENT ||--o{ SAMPLE : "has (hot tier)"
    TRACK ||--o{ SAMPLE_CHUNK : "compacted into (cold tier)"
    ROUTE ||--|{ ROUTE_POINT : has
    WAYPOINT ||--o{ ATTACHMENT : has
    TRACK ||--o{ ATTACHMENT : has
    IMPORT_BATCH ||--o{ WAYPOINT : provenance
```

### 13.4 Identity

- Every user-visible object gets a **UUID version 7** (RFC 9562). These are time-ordered, so new rows land at the end of B-trees, which suits SQLite better than random v4 UUIDs.
- Store UUIDs as 16-byte BLOBs, not 36-character TEXT: less than half the size, and faster to compare.
- Use SQLite's integer rowid for joins and for R*Tree ids; R*Tree requires 64-bit integer ids.
- Export the UUID (Part 12) so re-imports de-duplicate.

### 13.5 Numeric representation

| Field | Type | Unit | Notes |
|---|---|---|---|
| t_utc | int64 | ms since the Unix epoch | UTC from the fix |
| t_mono | int64 | ns, device monotonic | For ordering; valid within one boot, so store a boot id |
| lat, lon | int32 | degrees × 1e7 | 1.1 cm; exact round trip to 7 decimals |
| h_ell | int32 | mm or cm | Ellipsoidal height |
| h_baro | int32 | cm | If there is a barometer |
| hacc, vacc | int16 | dm | Accuracy radius |
| speed | int16 / int32 | cm/s | Doppler speed |
| speed_acc | int16 | cm/s | |
| bearing | int16 | centidegrees | 0 to 35999 |
| bearing_acc | int16 | centidegrees | |
| provider | int8 | enum | gnss / fused / network / manual / imported |
| flags | int16 | bitset | Segment start, outlier, paused, has_baro, ... |

**Why integers:**
- They are exact.
- They are compact: SQLite stores small integers in 1, 2, 3, 4, 6 or 8 bytes, while REAL always takes 8.
- They compress well after delta encoding.
- There are no float32 traps (1.6).

### 13.6 SQLite essentials for this workload

**Pages and B-trees.**
- A database is a file of fixed-size pages (4 KiB by default). Tables and indexes are B-trees of pages.
- Records use a compact varint-based header, and integers are stored in the fewest bytes possible.

**Rowid vs WITHOUT ROWID tables.**
- A rowid table is keyed by a 64-bit rowid, and needs separate indexes for any other key.
- A WITHOUT ROWID table is clustered on its PRIMARY KEY, which saves a separate index for `(track_id, t)` lookups.

Storage per sample (**measured**):

| Table design | Bytes/sample |
|---|---|
| Rowid table with REAL lat/lon/ele, plus a (track, t) index | 57.3 |
| WITHOUT ROWID, integers, 5 columns | 25.5 |
| WITHOUT ROWID, integers, 9 columns | 34.2 |
| Compressed chunks (13.9) | 8.3 |

**Journaling.**
- The default is a rollback journal. **WAL** (write-ahead logging) instead appends changed pages to a `-wal` file, while readers keep reading the old snapshot.
- This gives you concurrent readers with one writer, and faster commits.
- Checkpoints copy WAL pages back into the main file, automatically at about 1,000 pages by default.

**Durability (`synchronous`).**
- FULL fsyncs at every commit.
- NORMAL, in WAL mode, fsyncs only at checkpoints. A power loss can roll back the last few transactions, but the database stays consistent. App crashes (process death) lose nothing committed, because committed data has already reached the OS.
- For a recorder, NORMAL is the right trade.

**Transactions are the unit of cost.** Every commit writes at least one full page. WAL bytes written per inserted sample (**measured**):

| Rows per transaction | WAL bytes per row |
|---|---|
| 1 | 4,429 |
| 5 | 1,099 |
| 10 | 652 |
| 30 | 309 |
| 60 | 227 |
| 600 | 41 |

> [!warning] Batch your writes
> At 1 Hz, committing every sample writes about 16 MB per hour to flash in order to store about 25 bytes of data per second. Batching every 10 to 30 seconds cuts that 7 to 20 times, which saves both battery and flash wear.

**Useful pragmas:**
- `journal_mode=WAL` and `synchronous=NORMAL`.
- `foreign_keys=ON` and `busy_timeout`.
- `user_version` for migrations, and `application_id` to stamp your file type.
- `auto_vacuum=INCREMENTAL` plus `incremental_vacuum`, to return space after deleting tracks.

**Maintenance and concurrency.**
- `VACUUM` rebuilds the whole file (it needs free space equal to the database size). `ANALYZE` refreshes the query planner's statistics.
- The **R*Tree module** provides spatial index tables (13.10). Check that your SQLite build has it.
- Use one writer connection, and serialise writes through one thread or queue. Readers can be many.

### 13.7 Physical schema

```sql
PRAGMA application_id = 0x4E415631;   -- 'NAV1': identifies your file type
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE collection (
  id          INTEGER PRIMARY KEY,
  uuid        BLOB NOT NULL UNIQUE,          -- 16-byte UUIDv7
  name        TEXT NOT NULL,
  color       INTEGER,                       -- 0xRRGGBB
  icon        TEXT,
  sort_key    TEXT,
  created_at  INTEGER NOT NULL,              -- ms UTC
  updated_at  INTEGER NOT NULL,
  deleted_at  INTEGER                        -- tombstone for sync
);

CREATE TABLE waypoint (
  id            INTEGER PRIMARY KEY,
  uuid          BLOB NOT NULL UNIQUE,
  collection_id INTEGER REFERENCES collection(id),
  name          TEXT,
  notes         TEXT,
  lat_e7        INTEGER NOT NULL,
  lon_e7        INTEGER NOT NULL,
  h_ell_mm      INTEGER,                     -- ellipsoidal height
  h_src         INTEGER,                     -- gnss / baro / dem / user / imported-msl
  hacc_dm       INTEGER,
  observed_at   INTEGER,                     -- ms UTC when the position was taken
  icon          TEXT,
  color         INTEGER,
  source        TEXT,                        -- 'recorded', 'manual', 'import:<batch uuid>'
  ext_xml       TEXT,                        -- unknown GPX/KML extensions kept verbatim
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  deleted_at    INTEGER
);
CREATE INDEX waypoint_by_collection ON waypoint(collection_id) WHERE deleted_at IS NULL;
CREATE VIRTUAL TABLE waypoint_rtree USING rtree_i32(id, min_lat, max_lat, min_lon, max_lon);

CREATE TABLE track (
  id            INTEGER PRIMARY KEY,
  uuid          BLOB NOT NULL UNIQUE,
  collection_id INTEGER REFERENCES collection(id),
  name          TEXT,
  activity      TEXT,
  color         INTEGER,
  state         INTEGER NOT NULL,            -- 0 recording, 1 finalized, 2 imported, 3 interrupted
  started_at    INTEGER,
  ended_at      INTEGER,
  min_lat_e7 INTEGER, max_lat_e7 INTEGER, min_lon_e7 INTEGER, max_lon_e7 INTEGER,
  -- derived and recomputable; tagged with the algorithm version that produced them
  stats_ver     INTEGER,
  distance_m    REAL, moving_s INTEGER, gain_m REAL, loss_m REAL,
  preview       BLOB,                        -- simplified geometry for lists and thumbnails
  ext_xml       TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  deleted_at    INTEGER
);
CREATE INDEX track_by_time ON track(started_at);

CREATE TABLE segment (
  track_id    INTEGER NOT NULL REFERENCES track(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  started_at  INTEGER,
  ended_at    INTEGER,
  PRIMARY KEY (track_id, seq)
) WITHOUT ROWID;

-- Hot tier: one row per fix while recording (and for recent tracks)
CREATE TABLE sample (
  track_id     INTEGER NOT NULL,
  t_ms         INTEGER NOT NULL,             -- UTC ms
  seg          INTEGER NOT NULL,
  mono_ns      INTEGER,
  lat_e7       INTEGER NOT NULL,
  lon_e7       INTEGER NOT NULL,
  h_ell_cm     INTEGER,
  h_baro_cm    INTEGER,
  hacc_dm      INTEGER,
  vacc_dm      INTEGER,
  speed_cms    INTEGER,
  bearing_cdeg INTEGER,
  provider     INTEGER,
  flags        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (track_id, t_ms)
) WITHOUT ROWID;

-- Cold tier: finalized tracks compacted into compressed columnar chunks (13.9)
CREATE TABLE sample_chunk (
  id          INTEGER PRIMARY KEY,
  track_id    INTEGER NOT NULL REFERENCES track(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL,
  t0_ms       INTEGER NOT NULL,
  t1_ms       INTEGER NOT NULL,
  n           INTEGER NOT NULL,
  codec       INTEGER NOT NULL,              -- format version + compression id
  payload     BLOB NOT NULL,
  UNIQUE (track_id, seq)
);
CREATE VIRTUAL TABLE chunk_rtree USING rtree_i32(id, min_lat, max_lat, min_lon, max_lon);

CREATE TABLE route (
  id            INTEGER PRIMARY KEY,
  uuid          BLOB NOT NULL UNIQUE,
  collection_id INTEGER REFERENCES collection(id),
  name          TEXT,
  mode          TEXT,                        -- 'routed' or 'direct'
  geometry      BLOB,                        -- dense geometry from the router, encoded
  cumdist       BLOB,                        -- cumulative distance per vertex (13.14)
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  deleted_at    INTEGER
);

CREATE TABLE route_point (
  route_id  INTEGER NOT NULL REFERENCES route(id) ON DELETE CASCADE,
  seq       INTEGER NOT NULL,
  kind      INTEGER NOT NULL,                -- via / shaping
  lat_e7    INTEGER NOT NULL,
  lon_e7    INTEGER NOT NULL,
  name      TEXT,
  PRIMARY KEY (route_id, seq)
) WITHOUT ROWID;

CREATE TABLE attachment (
  id          INTEGER PRIMARY KEY,
  uuid        BLOB NOT NULL UNIQUE,
  owner_kind  INTEGER NOT NULL,              -- waypoint / track
  owner_id    INTEGER NOT NULL,
  mime        TEXT NOT NULL,
  sha256      BLOB NOT NULL,                 -- the file lives outside the DB, named by hash
  taken_at    INTEGER,
  lat_e7      INTEGER,
  lon_e7      INTEGER,
  created_at  INTEGER NOT NULL
);

PRAGMA user_version = 1;
```

Notes on the schema:
- `sample` deliberately has no foreign key, to keep the hot insert path cheap. The writer guarantees consistency.
- The `ext_xml` columns hold unknown extension subtrees from imports, so exports can write them back (12.6).
- Everything derived lives in clearly marked columns or blobs, which can be dropped and recomputed.

### 13.8 The write path while recording

```mermaid
sequenceDiagram
    participant L as Location callback
    participant B as RAM buffer
    participant W as Writer thread
    participant DB as SQLite (WAL)
    L->>B: fix (1 Hz)
    B->>B: filter and annotate (accuracy gate, segment flag)
    loop every 10 to 30 s, and on pause, stop or backgrounding
        B->>W: batch of samples
        W->>DB: BEGIN, INSERT x N, UPDATE track bbox and stats, COMMIT
    end
    Note over DB: checkpoints run in the background
```

- **Keep receiving fixes in the background:** a foreground service on Android (type location), and background location mode on iOS.
- **Flush triggers:**
  - every N seconds or every M samples;
  - on pause or stop;
  - when the app is backgrounded;
  - on low battery.

  The amount of data held in RAM is your loss budget for a hard crash.
- **Crash recovery on startup:** find tracks whose state is "recording". If the process is not actually recording any more:
  1. Mark the track interrupted.
  2. Close its segment at the last sample.
  3. Offer to resume it (as a new segment) or to finish it.
- **An optional append-only side log**, for paranoid recording or if you avoid SQLite:
  - Use one file per track of length-prefixed records, each with a CRC-32C.
  - fsync it on the same cadence as the database.
  - On startup, replay it into SQLite up to the last valid CRC.

  FIT's own structure (definitions plus data, ignoring a missing trailing CRC) works as such a log.
- **Never hold a transaction open across a whole recording.** Long transactions block checkpoints and let the WAL grow without bound.

### 13.9 Compaction into chunks

When a track is finalized (or once it is older than N days), move its samples from the row table into compressed columnar chunks:
1. Split the samples into chunks of 512 to 2,048, also breaking at segment boundaries.
2. Encode each column: the first value absolute, then deltas (delta-of-delta for timestamps), zigzag, varint.
3. Concatenate the columns, compress (zlib or zstd), and store the result with its bounding box in `sample_chunk` and `chunk_rtree`.
4. Delete the rows from `sample` *in the same transaction*.
5. Write the codec version into every chunk, so old chunks stay readable forever.

**Byte layout before compression:**

```text
+--------+---------+-----------+-------------------------------------------------+
| u8 ver | u8 mask | uvarint n | columns, each a run of zigzag-varint deltas     |
+--------+---------+-----------+-------------------------------------------------+
mask bits: 0 time, 1 lat, 2 lon, 3 h_ell, 4 hacc, 5 speed, 6 bearing, 7 another mask byte follows
time column: delta-of-delta of t_ms (at 1 Hz, almost all zeros)
lat, lon:    deltas of e7 integers
```

**A reference implementation** (Python, for clarity; port it to your app's language):

```python
def zigzag(n: int) -> int:
    return (n << 1) ^ (n >> 63)

def unzigzag(u: int) -> int:
    return (u >> 1) ^ -(u & 1)

def put_uvarint(buf: bytearray, u: int) -> None:
    while u >= 0x80:
        buf.append((u & 0x7F) | 0x80)
        u >>= 7
    buf.append(u)

def get_uvarint(b: bytes, i: int):
    shift = u = 0
    while True:
        byte = b[i]; i += 1
        u |= (byte & 0x7F) << shift
        shift += 7
        if byte < 0x80:
            return u, i

def enc_delta(buf: bytearray, values) -> None:
    prev = 0
    for v in values:
        put_uvarint(buf, zigzag(v - prev)); prev = v

def enc_dod(buf: bytearray, values) -> None:
    prev = prev_d = 0
    for v in values:
        d = v - prev
        put_uvarint(buf, zigzag(d - prev_d)); prev, prev_d = v, d

def dec_delta(b: bytes, i: int, n: int):
    out, prev = [], 0
    for _ in range(n):
        u, i = get_uvarint(b, i); prev += unzigzag(u); out.append(prev)
    return out, i

def dec_dod(b: bytes, i: int, n: int):
    out, prev, prev_d = [], 0, 0
    for _ in range(n):
        u, i = get_uvarint(b, i); prev_d += unzigzag(u); prev += prev_d; out.append(prev)
    return out, i
```

**Results** (**measured**, bytes per sample):

| Encoding | 4 fields (t, lat, lon, h), e7 | 4 fields, e6 | 7 fields, e7 (+ hacc, speed, bearing) |
|---|---|---|---|
| delta + zigzag + varint, raw | 5.6 | 4.4 | 9.6 |
| + zlib level 9 (1,024-sample chunks) | 3.9 | 2.9 | 7.6 |
| + xz | 3.5 | 2.6 | 6.6 |
| Stored as SQLite chunk rows (zlib) | | | 8.3 |
| *For comparison:* SQLite row per sample, 9 integer columns | | | 34.2 |
| *For comparison:* FIT records | 15.0 (11.0 with compressed timestamps) | | |
| *For comparison:* gzipped GPX | 10.8 | | |

> [!note] Reading the table
> - The 7th decimal (e7) records sub-centimetre noise, which is random and therefore incompressible. It costs about 1 byte per sample over e6. e6 (11 cm) is still far below GNSS accuracy, so quantising to e6 when compacting is a defensible choice. Keep e7 if you want bit-exact round trips of imported survey-grade data.
> - zstd was not available in the benchmark environment. Expect it to compress about as well as zlib, or better, and much faster.
> - Reading a whole track means selecting its chunks ordered by `seq`, then decompressing and decoding them: microseconds per chunk.

### 13.10 Spatial indexing

The goal is to answer "what is in this viewport?" without scanning everything.

**The SQLite R*Tree.**
- It is a virtual table that stores bounding boxes (a min and max per dimension) under an integer id. Queries find overlapping boxes in logarithmic time.
- The default `rtree` stores 32-bit floats, rounding bounds outward, so queries are conservative.
- `rtree_i32` stores 32-bit integers, which fits e7 coordinates exactly. It was **measured** as available in SQLite 3.53; check at startup that your platform's build has it.

**Index the right granularity:**
- waypoints: one box each, degenerate with min = max;
- track chunks: one box per chunk;
- route segments: one per few hundred metres.

Do not index individual samples: that means millions of entries for no benefit.

**A viewport query:**

```sql
SELECT w.*
FROM waypoint_rtree AS r
JOIN waypoint AS w ON w.id = r.id
WHERE r.max_lat >= :south_e7 AND r.min_lat <= :north_e7
  AND r.max_lon >= :west_e7  AND r.min_lon <= :east_e7
  AND w.deleted_at IS NULL;
```

**Query patterns:**
- **Antimeridian viewports:** split them into two queries, west..180 and -180..east.
- **Nearest neighbour:** R*Tree has no built-in KNN.
  1. Search a box around the point.
  2. Compute exact distances in code.
  3. Grow the box until you have k results that are closer than the box's inner radius.

  SQLite also lets you register custom geometry callbacks for more advanced queries.
- **Consistency:** maintain the R*Tree in the same transaction as the base row (or with triggers).

**Alternatives:**
- A geohash, S2 or H3 cell column with an ordinary B-tree index: cheap, and good for "same cell" and proximity queries.
- Quadkeys, for tile-aligned queries.
- GeoPackage standardises R*Tree maintenance with triggers (13.11).

At low zoom, don't query chunks at all. Draw the track previews (simplified geometry stored on the track row) instead.

### 13.11 GeoPackage as part of the store

**What it is.** GeoPackage is an OGC standard (1.0 in 2014): an SQLite database with mandated metadata tables:
- `gpkg_spatial_ref_sys` holds the CRS definitions. It must include WGS84 (4326) plus the "undefined" entries.
- `gpkg_contents` has one row per data table (features, tiles or attributes), with a bbox and an SRS.
- `gpkg_geometry_columns` gives each table's geometry column name and type, its SRS, and its Z and M flags.
- `gpkg_extensions` (optional) registers extensions.
- Spatial indexes are R*Tree tables named `rtree_<table>_<column>`, kept in sync by triggers.

**A geometry blob** is a GeoPackage header followed by standard WKB:

```text
+-----+-----+---------+-------+-----------+--------------------+--------------+
| 'G' | 'P' | version | flags | srs_id    | envelope (0-64 B)  | WKB geometry |
+-----+-----+---------+-------+-----------+--------------------+--------------+
flags: bit 0 byte order of the header values; bits 1-3 envelope contents
       (0 none, 1 xy, 2 xyz, 3 xym, 4 xyzm); bit 4 empty geometry; bit 5 extended type
```

The file is identified by `application_id` 'GPKG' plus a `user_version` giving the spec version.

**Pros:**
- QGIS, ArcGIS and GDAL open it directly, so a power user can inspect or analyse their own data.
- It can also hold raster tiles for offline maps.
- It is still just SQLite.

**Cons for tracks:**
- Geometry is one blob per feature. A whole track becomes a single LINESTRING ZM blob, or every sample becomes its own point feature, which is about 10 times heavier.
- There are no per-vertex attributes beyond Z and M.
- The metadata tables and triggers add overhead.
- Writing during recording is awkward.

**Recommended use:** keep your own schema for samples (13.7), and either expose waypoints and tracks as GeoPackage-compliant feature tables or views, or generate a `.gpkg` on export ("Export everything for GIS").

### 13.12 Alternatives considered

| Option | Pros | Cons | Verdict |
|---|---|---|---|
| SQLite, own schema | Everywhere; transactional; crash-safe; R*Tree; SQL for edits | You must design write batching and compaction | **Recommended core** |
| SQLite + SpatiaLite | Full spatial SQL (GEOS, PROJ) | Large native dependency; painful mobile builds | Server or desktop only |
| GeoPackage | GIS-native; a standard | Awkward for high-rate per-vertex data | Export format, or views |
| Realm / ObjectBox / Core Data | Object APIs | Opaque files; weaker for bulk numeric data; lock-in | Fine for metadata, not samples |
| Key-value (LMDB, LevelDB, RocksDB) | Very fast appends | You build indexes, queries and migrations yourself | Only with a strong reason |
| One file per track (FIT, Protobuf, custom) | Simple; append-friendly; easy backup | Cross-track queries need a separate index; partial writes need care | Good as a recording log or archive tier |
| Parquet / GeoParquet | Superb for analytics across many tracks | Not for transactional mobile use | Backend only |

If you prefer a schema language for chunk payloads over hand-rolled varints, Protocol Buffers gives the same encoding for free. In proto3, `repeated sint32` fields are packed and zigzag-encoded by default:

```proto
syntax = "proto3";
message TrackChunk {
  uint32 codec_version = 1;
  int64  t0_ms = 2;
  repeated sint64 dt_dod_ms = 3;   // delta-of-delta of timestamps
  repeated sint32 dlat_e7 = 4;     // deltas
  repeated sint32 dlon_e7 = 5;
  repeated sint32 dh_cm = 6;
  repeated uint32 hacc_dm = 7;
  repeated uint32 speed_cms = 8;
  repeated uint32 bearing_cdeg = 9;
  // never renumber or reuse field numbers; add new ones only
}
```

### 13.13 Derived data and processing

**Filtering.** Never delete raw samples; set flags instead.
- **Accuracy gate:** drop or flag fixes whose `hacc` exceeds a threshold (say 25 to 50 m), and network-provider fixes when recording a GNSS track.
- **Speed gate:** flag fixes that imply impossible speeds for the activity (teleports).
- **Stationary jitter:** when you stand still, GNSS positions wander and inflate the distance. Suppress movement within a small radius, or use the Doppler speed to detect stops.

**Smoothing.**
- A Kalman filter in the local plane smooths tracks and improves speeds. Its state is position and velocity; its measurement is position, with variance taken from `hacc`, plus optionally the Doppler velocity. Phones already filter internally, so keep it light.
- For elevation, fuse the barometer (relative changes) with GNSS (absolute level) using a complementary or Kalman filter.

**Statistics.**
- **Distance:** sum the segment lengths of filtered points, within segments only (haversine or equirectangular).
- **Moving time:** time when speed exceeds an activity-specific threshold, roughly 0.3 to 0.5 m/s for walking and higher for cycling.
- **Elevation gain and loss:** raw GNSS elevation noise adds hundreds of metres of fake gain over a day. Countermeasures:
  - Smooth first.
  - Use hysteresis: count a climb only after the elevation has risen more than a threshold (typically 3 to 10 m) above the last valley.
  - Prefer barometric data.
  - Or correct against a DEM on a server.

**Simplification** (for previews, sharing and rendering):
- **Douglas-Peucker:** keep the point farthest from the chord if it is more than epsilon away, then recurse on both halves. It preserves shape within a tolerance in metres. Run it in the local metric plane, never in raw degrees.
- **Visvalingam-Whyatt:** repeatedly remove the point that forms the smallest triangle with its neighbours. It gives smoother visual results.
- Store several levels of detail as derived blobs, e.g. epsilon 2 m for the map and 20 m for list thumbnails.

```python
def douglas_peucker(points, eps):
    """points: list of (x, y) in metres on the local plane. Returns the indices to keep."""
    if len(points) < 3:
        return list(range(len(points)))
    keep = {0, len(points) - 1}
    stack = [(0, len(points) - 1)]
    while stack:
        a, b = stack.pop()
        ax, ay = points[a]; bx, by = points[b]
        dx, dy = bx - ax, by - ay
        seg2 = dx * dx + dy * dy
        best, idx = -1.0, None
        for i in range(a + 1, b):
            px, py = points[i]
            t = 0.0 if seg2 == 0 else max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / seg2))
            qx, qy = ax + t * dx, ay + t * dy
            d2 = (px - qx) ** 2 + (py - qy) ** 2
            if d2 > best:
                best, idx = d2, i
        if idx is not None and best > eps * eps:
            keep.add(idx)
            stack += [(a, idx), (idx, b)]
    return sorted(keep)
```

**Map matching** (optional, usually done on a server) snaps noisy tracks onto the road or trail graph with an HMM-based matcher, such as Valhalla's Meili or OSRM's match service.

### 13.14 Data structures for navigation

- **Route geometry:** keep the dense polyline from the router plus a **cumulative distance array** (distance from the start to each vertex). Progress, remaining distance, ETA and cue triggering then become array lookups.
- **Nearest segment:**
  - Normally, search only a window of segments around the last matched index, because progress is mostly monotonic.
  - Fall back to a spatial index (an R*Tree or a uniform grid of segment ids) when the user jumps ahead or rejoins.
- **Off-route detection:** trigger when XTE exceeds a threshold (say 30 to 50 m, scaled by accuracy) for several consecutive fixes or seconds. The hysteresis prevents false alarms from a single bad fix.
- **Along-track position:** `cumdist[i]` plus the along-track distance within segment i.
- **What to persist:** precompute these structures on load and keep them in memory. Persist only the inputs: the route points, the router's output, and the settings.
- **Track following** uses the same structures, with the track standing in for the route.

### 13.15 Schema evolution

- `PRAGMA user_version` holds the schema version. On open, run the migrations from N up to the latest inside one transaction.
- Additive changes are cheap (`ALTER TABLE ... ADD COLUMN`). Renames and type changes need a table rebuild: create the new table, copy, drop the old one, rename.
- Blob formats carry their own version (the codec byte), and you keep old decoders forever.
- Test migrations against a database fixture from every released version.
- Never let a migration depend on the network or on user interaction.

### 13.16 Sync and multi-device

- Give every syncable row a UUIDv7, an `updated_at`, and a `deleted_at` tombstone. Never hard-delete a synced row until every device has acknowledged the deletion.
- **Conflict policy:**
  - Last-writer-wins per field is usually enough for waypoints and metadata.
  - Tracks are immutable once finalized; an edit creates a new version or a derived track.
- **Clock skew:** device clocks disagree. A hybrid logical clock (HLC) gives a total order that respects causality.
- **Samples** sync as finalized chunks: compact, and content-addressed by hash.
- Real-time collaboration on shared collections may justify CRDTs (Automerge, Yjs), but that is a separate project.

### 13.17 Attachments

- Store files outside the database, named by their SHA-256 content hash, with metadata rows in SQLite. This gives you de-duplication, integrity checks and simple backups.
- **Photos.** EXIF has a GPS block:
  - latitude and longitude as degree/minute/second rationals, with N/S/E/W references;
  - altitude, with an above/below sea level flag;
  - a UTC date and time stamp.
- **Geotagging from the track.** If a photo has no GPS data, you can geotag it by matching its timestamp against the track. Watch out for camera clock offsets and time zones: EXIF `DateTimeOriginal` is *local* time, and the offset lives in a separate optional tag.
- When the user shares photos externally, offer to strip their location.

### 13.18 Platform notes

**Android:**
- **Location:** use `FusedLocationProviderClient` (Google Play services), or `LocationManager` with the GPS provider for pure GNSS. Record which provider each fix came from.
- **Background:** run a foreground service declared with `foregroundServiceType="location"` (types became mandatory for all foreground services in Android 14). Request the background location permission if recording continues with the UI closed.
- **Altitude:** `getAltitude()` is ellipsoidal. `getMslAltitudeMeters()` and the `AltitudeConverter` API arrived in API 34.
- **SQLite:** the platform SQLite version depends on the Android release. Room sits on top of it. Alternatively, bundle a recent SQLite build (for example AndroidX's bundled driver) to control the version and modules such as R*Tree.
- **Storage:** keep the database and attachments in app-specific storage. Use the Storage Access Framework or share intents for exports, and never put the live database in shared storage.
- **Battery management:** the foreground service with its ongoing notification is what keeps recording alive. Test on OEMs with aggressive battery managers.

**iOS:**
- **Location:** request When-In-Use authorisation plus the background location mode, and set `allowsBackgroundLocationUpdates`. On iOS 17+, `CLLocationUpdate.liveUpdates` and `CLBackgroundActivitySession` modernise this.
- **Altitude:** `altitude` is MSL; `ellipsoidalAltitude` is available from iOS 15.
- **Accuracy:** a negative `horizontalAccuracy` means the fix is invalid.
- **SQLite:** use the system library through GRDB or SQLite.swift, or Core Data (which itself sits on SQLite).
- **Files:** keep the database in Application Support. Use the document picker and share sheet for exports, and declare document types for `.gpx`, `.kml`, `.kmz` and `.geojson` so other apps can hand you files.
- **Time:** `Date`'s reference epoch is 2001-01-01.

**Cross-platform stacks** (Flutter, React Native, Kotlin Multiplatform) use the same SQLite and the same design.

### 13.19 Capacity planning (measured)

The scenario: 8 hours of 1 Hz recording every day for a year, which is 10.5 million samples.

| Representation | Bytes/sample | Per year |
|---|---|---|
| GPX files on disk | 103 | about 1.08 GB |
| GPX, gzipped | 10.8 | about 114 MB |
| SQLite row per sample (REAL columns + index) | 57.3 | about 602 MB |
| SQLite WITHOUT ROWID, 9 integer columns | 34.2 | about 360 MB |
| FIT records | 15.0 | about 158 MB |
| Compressed columnar chunks in SQLite (7 fields) | 8.3 | about 87 MB |

A typical user records far less. The point is that row-per-sample storage is fine for the hot tier, and compaction keeps years of history small.

### 13.20 Testing the store

- **Crash tests:** in a loop, `kill -9` the process at random moments during recording. After each one, reopen the database, check `PRAGMA integrity_check`, and confirm that the data lost is no more than the flush interval.
- **Power-loss approximation:** use emulator snapshot restores or a fault-injecting SQLite VFS.
- **Codec property tests:** `decode(encode(x)) == x` for random tracks, including the edge cases:
  - empty and single-point tracks;
  - huge jumps;
  - the antimeridian;
  - negative coordinates;
  - duplicate timestamps.
- **Replay tests:** feed NMEA or recorded-fix logs through the pipeline and assert deterministic samples, stats and chunks.
- **Migration tests:** open fixture databases from every past version.
- **Performance budgets:**
  - a viewport query in under 10 ms on a low-end phone with years of data;
  - recording CPU and I/O within a fixed budget.

### 13.21 Reference architecture

```mermaid
flowchart TB
    subgraph Device
        LOC[Location provider] --> FLT[Filter and annotate]
        FLT --> BUF[RAM buffer, 10 to 30 s]
        BUF --> HOT[(sample rows, hot tier)]
        HOT -->|on finalize| CMP[Compactor]
        CMP --> COLD[(sample_chunk, compressed columns)]
        COLD --> IDX[(R-tree indexes)]
        WPT[(waypoints, collections, routes)] --> IDX
        HOT --> DER[Derived: stats, previews, LOD]
        COLD --> DER
    end
    DER --> UI[Map and lists]
    IDX --> UI
    COLD --> EXP[Exporters: GPX profile, KMZ, GeoJSON, FIT]
    WPT --> EXP
    IMP[Importers: sniff, sanitise, normalise] --> WPT
    IMP --> COLD
```

---

## Part 14 - Import and export security checklist

Treat every imported file as hostile.

**XML (GPX, KML, TCX, LOC):**
- [ ] Disable DTD processing, external entities (XXE) and entity expansion ("billion laughs"):
  - Java/Kotlin: secure-processing mode, and disallow doctype declarations.
  - Go: `encoding/xml` does not fetch external entities.
  - Python: use `defusedxml`.
- [ ] Cap the file size, element depth, attribute count, text length and number of points.
- [ ] Reject or strip control characters, and handle invalid UTF-8.

**Archives (KMZ, zipped GPX):**
- [ ] Zip slip: reject entries with absolute paths or `..` segments, and never extract to disk using entry names directly.
- [ ] Zip bombs: cap the total uncompressed size and the compression ratio, and stream with limits.
- [ ] Ignore symlinks and special files.
- [ ] Don't recurse into nested archives.

**Content:**
- [ ] HTML in KML descriptions or GPX `desc`: sanitise it with an allow-list, or show it as plain text. No scripts, no event handlers, and no remote images by default.
- [ ] Remote references (KML NetworkLink, Icon href, GroundOverlay images, links): never fetch them automatically. That would leak the user's IP address, and their viewport, to whoever wrote the file.
- [ ] Coordinates: reject NaN, Infinity and out-of-range values, and flag impossible jumps.
- [ ] Timestamps: reject absurd dates, and don't let one bad time reorder everything.
- [ ] Strings: cap their length, and strip bidirectional-text control characters from names (they enable spoofing).
- [ ] JSON: cap the nesting depth and the size of numbers.
- [ ] FIT and other binaries: bounds-check every length field, reject data messages whose definition is missing, and cap field sizes.

**Exports (privacy):**
- [ ] Offer privacy zones: hide points within user-defined areas (home, work), or trim the first and last few hundred metres of a track.
- [ ] Strip device identifiers and internal metadata unless the user wants them included.
- [ ] Optionally strip EXIF GPS data from photos.
- [ ] Make clear what is included; waypoint notes can be personal.

---

## Part 15 - Pointers on single-location share encodings

These are not the focus of this note; they are here so you recognise them.

| Encoding | Example form | Precision | Notes |
|---|---|---|---|
| geo URI (RFC 5870) | `geo:27.175015,78.042155;u=5` | As written | Latitude first. Optional altitude, `crs` (default wgs84) and `u` (uncertainty in metres). Android adds a non-standard query form, `geo:0,0?q=27.175015,78.042155(Taj%20Mahal%20gate)`. iOS does not route geo: URIs to Apple Maps |
| https deep link | `https://example.com/p/27.175015,78.042155` | As written | App Links / Universal Links open your app, with a web page as the fallback. Organic Maps shares compact encoded short links inherited from MAPS.ME |
| Google Encoded Polyline | see below | 1e-5 (or 1e-6, "polyline6") | Lines in URLs and APIs. No time or elevation. OSRM and Valhalla commonly use precision 6 |
| HERE Flexible Polyline | Header + body | Configurable | Adds a header carrying the precision and an optional third dimension (altitude, elevation, level, custom) |
| Geohash | 8 characters | 19 m × 38 m at the equator (**measured**) | Interleaved lat/lon bits in base32; a shared prefix means the same parent cell, but neighbours can have different prefixes. Good for indexing |
| Open Location Code (Plus Codes) | 8 digits + "+" + 2 or 3 more | 10 digits ≈ 13.8 m × 13.9 m; 11 digits ≈ 2.8 m × 3.5 m (**measured**) | Open, from Google. 20-symbol alphabet without vowels. Can be shortened relative to a locality name. Google Maps accepts them |
| DIGIPIN | 10 characters | About 4 m × 4 m | India Post, with IIT Hyderabad and ISRO's NRSC. Open source; launched May 2025. A 16-symbol alphabet, and a hierarchical grid that covers India only |
| what3words | `///three.word.address` | 3 m × 3 m | Proprietary and licensed, with a closed algorithm and word lists. Researchers have documented confusable addresses |
| MGRS / UTM | `4QFJ 12345 67890` (the textbook example) | 1 m with 10 digits | Zone, latitude band, 100 km square, then easting and northing. Used by militaries, search and rescue, and topographic maps |
| Maidenhead locator | `ML97ae` for the example coordinates (**measured**) | Sub-square ≈ 9 km × 5 km | Amateur radio |

**Google's encoded polyline algorithm, with its official test vector** (verified by implementing it):
1. Round each coordinate × 1e5.
2. Take the delta from the previous point.
3. Zigzag it: shift left one bit, inverting the result if the value was negative.
4. Split it into 5-bit chunks, setting 0x20 on every chunk except the last.
5. Add 63 to each chunk and emit it as ASCII.

```text
input:  (38.5, -120.2), (40.7, -120.95), (43.252, -126.453)
output: _p~iF~ps|U_ulLnnqC_mqNvxq`@
```

A QR code wrapping a `geo:` URI or an https link is the practical way to share a location in person, even offline.

---

## Part 16 - Glossary

| Term | Meaning |
|---|---|
| A-GNSS | Assisted GNSS: network-supplied orbits and time for a fast first fix |
| altitudeMode | KML element saying how to interpret a coordinate's altitude |
| Antimeridian | The ±180° meridian, where longitude wraps around |
| BD-09 / GCJ-02 | Obfuscated Chinese coordinate systems, offset from WGS84 |
| CDATA | XML section holding raw, unescaped text |
| Chunk | A block of samples stored together in compressed columnar form |
| Course / course point | Fitness-device route with cues for turns, water, summits and so on |
| CRS / EPSG code | Coordinate reference system, and its registry identifier |
| CRS84 | WGS84 with longitude-first axis order; GeoJSON's CRS |
| Datum | Ellipsoid plus its anchoring to the Earth |
| Delta encoding | Storing the differences between consecutive values |
| DEM | Digital elevation model (e.g. SRTM, Copernicus GLO-30) |
| DOP | Dilution of precision: a satellite-geometry quality factor |
| ECEF | Earth-centred, Earth-fixed X, Y, Z coordinates |
| EGM96 / EGM2008 | Global geoid models |
| Ellipsoidal height | Height above the WGS84 ellipsoid; what GNSS computes |
| ENU | Local east-north-up metric frame around a reference point |
| Epoch | The zero point of a time count (Unix 1970, GPS 1980, FIT 1989, ...) |
| FIT | Garmin's binary activity and course format |
| Geodesic | The shortest path on the ellipsoid |
| Geoid | Gravity-defined mean sea level surface |
| GeoJSON | IETF JSON format for geographic features (RFC 7946) |
| GeoPackage | OGC standard SQLite container for geodata |
| GNSS | Global Navigation Satellite Systems: GPS, GLONASS, Galileo, BeiDou, QZSS, NavIC |
| GPX | GPS Exchange Format, TopoGrafix XML (1.1 since 2004) |
| Haversine | Great-circle distance formula on a sphere |
| HLC | Hybrid logical clock, for ordering events across devices |
| ITRF | International Terrestrial Reference Frame |
| KML / KMZ | Keyhole Markup Language (OGC standard) and its zipped form |
| LOD | Level of detail |
| Map matching | Snapping noisy positions onto a road or trail graph |
| MSL / orthometric height | Height above mean sea level (the geoid) |
| Multipath | GNSS signal reflections causing position errors |
| NMEA 0183 | Text sentence protocol output by GNSS receivers |
| NTRIP | Protocol for streaming RTCM corrections over the internet |
| PPP / RTK / SBAS | Precision augmentation methods (Part 1.7) |
| Pressure altitude | Barometric altitude against the 1013.25 hPa standard atmosphere |
| Projection | Mapping of the ellipsoid onto a plane (Web Mercator, UTM) |
| R*Tree | Spatial index over bounding boxes (built into SQLite) |
| RINEX | Text format for raw GNSS observations, used for post-processing |
| Route | Planned, sparse sequence of points to navigate through |
| RTCM 3 | Binary correction-message standard for DGNSS and RTK |
| Segment | Continuous span of a track |
| Semicircle | FIT's angle unit: 2³¹ semicircles = 180° |
| Simple Features | OGC/ISO geometry model (Point, LineString, Polygon, ...) |
| simplestyle-spec | Convention for styling keys in GeoJSON properties |
| TCX | Garmin's Training Center XML |
| Track | Recorded, dense, timestamped breadcrumb |
| UUIDv7 | Time-ordered UUID (RFC 9562) |
| Varint | Variable-length integer encoding, 7 bits per byte |
| WAL | SQLite's write-ahead log journal mode |
| Waypoint | Single named point |
| Web Mercator | EPSG:3857, the slippy-map projection |
| WGS84 | The GPS datum and ellipsoid |
| WKT / WKB | Well-known text and binary geometry encodings |
| XSD | XML Schema definition language |
| XTE | Cross-track error: distance off the planned line |
| Zigzag | Signed-to-unsigned mapping that keeps small negatives small |

---

## Part 17 - References

**GPX**
- GPX 1.1 schema documentation (TopoGrafix): https://www.topografix.com/GPX/1/1/
- OsmAnd GPX format and extensions: https://www.osmand.net/docs/technical/osmand-file-formats/osmand-gpx
- OsmAnd favourites stored as GPX: https://osmand.net/docs/user/personal/favorites

**KML**
- Google KML reference: https://developers.google.com/kml/documentation/kmlreference
- OGC KML 2.3 standard (12-007r2): https://portal.ogc.org/files/12-007r2
- OGC KML 2.3 conformance test suite: https://docs.ogc.org/ts/14-068r2/14-068r2.html

**GeoJSON**
- RFC 7946, GeoJSON: https://www.rfc-editor.org/rfc/rfc7946
- RFC 8142, GeoJSON Text Sequences: https://www.rfc-editor.org/rfc/rfc8142
- simplestyle-spec: https://github.com/mapbox/simplestyle-spec

**FIT**
- FIT SDK and protocol documentation: https://developer.garmin.com/fit/
- FIT protocol article: https://developer.garmin.com/fit/articles/fit-protocol/fit_protocol.html

**Ecosystem facts used in this note**
- Organic Maps import FAQ: https://organicmaps.app/faq/bookmarks/how-to-import/
- Organic Maps export FAQ: https://organicmaps.app/faq/bookmarks/how-to-export/
- Organic Maps GSoC 2024 ideas (KML as internal storage; demand for GPX export): https://github.com/organicmaps/organicmaps/wiki/GSoC-2024-ideas
- Organic Maps issue #995 (multi-KML KMZ backups; doc.kml expectations): https://github.com/organicmaps/organicmaps/issues/995
- Google My Maps import formats and limits: https://support.google.com/mymaps/answer/3024836
- Google Earth import formats: https://developers.google.com/maps/documentation/earth/import-data

**Share encodings**
- RFC 5870, geo URI: https://www.rfc-editor.org/rfc/rfc5870
- Encoded Polyline Algorithm: https://developers.google.com/maps/documentation/utilities/polylinealgorithm
- Open Location Code: https://github.com/google/open-location-code
- DIGIPIN (India Post): https://github.com/INDIAPOST-gov/digipin

**Storage**
- SQLite R*Tree module: https://www.sqlite.org/rtree.html
- SQLite write-ahead logging: https://www.sqlite.org/wal.html
- SQLite WITHOUT ROWID tables: https://www.sqlite.org/withoutrowid.html
- GeoPackage specification: https://www.geopackage.org/spec/
- RFC 9562, UUIDs including version 7: https://www.rfc-editor.org/rfc/rfc9562

**Tools and geodesy**
- GPSBabel: https://www.gpsbabel.org/
- GDAL vector drivers: https://gdal.org/en/stable/drivers/vector/index.html
- GeographicLib (Karney geodesics): https://geographiclib.sourceforge.io/
- FlatGeobuf: https://flatgeobuf.org/
