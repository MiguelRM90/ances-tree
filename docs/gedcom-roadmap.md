# GEDCOM Capabilities Roadmap (Unmapped Standard Features)

> Related documents: [gedcom-mapping.md](gedcom-mapping.md) (what AncesTree currently maps) · [data-model.md](data-model.md) (current `family.json` schema & v1 scope) · [storage.md](storage.md) · [decisions.md](decisions.md)

[gedcom-mapping.md](gedcom-mapping.md) documents how AncesTree's native `family.json` model projects onto GEDCOM 5.5.1 and 7.0—and which native fields (such as Spanish dual surnames or per-parent pedigree) GEDCOM cannot express natively.

This document is the **reverse catalog**: everything the GEDCOM standard (`5.5.1`, `5.5.5`, and `7.0`) can store that **AncesTree currently drops or flattens** because `family.json` v1 does not yet model it. It was compiled against FamilySearch's 892-line `maximal70.ged` compatibility report and the official GEDCOM 5.5.5 test corpus (`555SAMPLE.GED`, `REMARR.GED`, `SSMARR.GED`).

---

## Why AncesTree Does Not Persist Everything Yet

AncesTree follows a strict architectural principle: **`family.json` is the sole source of truth, and the UI only edits what the model represents**. Storing hidden, uneditable GEDCOM blobs inside `family.json` would create silent data drift between what the user sees on screen and what gets exported. Therefore, supporting any item below means extending `family.json` (and its UI/validation), not bolting on opaque pass-through strings.

---

## Summary Matrix by Tier

| Tier  | Domain Area                                                                          | Effort      | Genealogical Value  | Target Release          |
| ----- | ------------------------------------------------------------------------------------ | ----------- | ------------------- | ----------------------- |
| **1** | Core tree refinements (union places, name pieces, parentless `FAM`, date periods)    | Low         | High                | v1.x                    |
| **2** | Extended life events (baptism, burial, census, emigration), attributes & coordinates | Medium      | High                | v1.x / v2               |
| **3** | Sources, citations, repositories, witnesses (`ASSO`), & first-class `SNOTE`          | High        | Very High (v2 core) | v2                      |
| **4** | GEDZIP (`.gdz`), image cropping (`CROP`), audio/video, & media on unions/events      | Medium–High | Medium              | v2+                     |
| **5** | Audit metadata (`SUBM`, `UID`, `EXID`, `RESN`), LDS temple ordinances, & vendor tags | Low–Medium  | Low / Out of scope  | Out of scope / Optional |

---

## Tier 1 — Core Tree & Immediate Model Refinements

These items affect the core `Tree Level 1` compatibility report and fit naturally into the existing `Person`, `Union`, and `GenealogicalDate` entities with minimal schema expansion.

### 1.1 Marriage & Divorce Places (`FAM.MARR.PLAC`, `FAM.DIV.PLAC`) and Pre-/Post-Marital Events

- **GEDCOM tags**: `FAM.MARR.PLAC`, `FAM.DIV.PLAC`, plus family lifecycle events: `ENGA` (engagement), `MARB` (marriage bann), `MARC` (marriage contract), `MARL` (marriage license), `MARS` (marriage settlement), `DIVF` (divorce filed), `ANUL` (annulment).
- **Current behavior**: `Person.birth` and `Person.death` store `{ date, place }`, whereas `Union` only stores `startDate`, `endDate`, and `notes`. On import, `FAM.MARR.PLAC`, `FAM.DIV.PLAC`, and non-`MARR`/`DIV` family events are dropped.
- **Future `family.json` option**: Add `startPlace: string` / `endPlace: string` (or `events: FamilyEvent[]`) to `Union`, and an optional `ANUL` / `ENGAGED` type or milestone list.

### 1.2 Structured Name Pieces & Typed Alternate Names

- **GEDCOM tags**:
  - Name pieces: `NPFX` (prefix, e.g., `Lt. Cmndr.`), `GIVN` (given name), `NICK` (nickname), `SPFX` (surname prefix, e.g., `de`, `van der`), `SURN` (surname), `NSFX` (suffix, e.g., `jr.`).
  - Alternate names with `NAME.TYPE`: `BIRTH`, `MAIDEN`, `MARRIED`, `IMMIGRANT`, `PROFESSIONAL`, `AKA`, `OTHER` (+ `PHRASE`).
- **Current behavior**:
  - `NPFX`, `NICK`, and `NSFX` are discarded; `SPFX` + `SURN` are only used as fallback if the `/Surname/` slice is empty.
  - Secondary `1 NAME` lines are stripped of `/` delimiters and stored as plain strings in `Person.alsoKnownAs: string[]`, then re-exported as `TYPE AKA`.
- **Future `family.json` option**: Expand `alsoKnownAs` to `{ value: string, type?: NameType }[]` and optionally store `prefix`, `nickname`, `surnamePrefix`, `suffix` on `Person`.

### 1.3 Parentless Family Records (`0 @F@ FAM` with `CHIL` and no `HUSB`/`WIFE`)

- **GEDCOM tags**: `0 @F2@ FAM` with `1 MARR`, `1 CHIL @I1@`, and neither `HUSB` nor `WIFE`.
- **Current behavior**: `import.js` intentionally skips creating a `Union` or `ParentChild` edges because AncesTree's graph requires two distinct person IDs for a `Union` and a concrete `parentId` for `ParentChild`.
- **Future `family.json` option**: Create two placeholder parents (`isPlaceholder: true`) on import when a parentless `FAM` has `MARR` or multiple `CHIL` records (sibling groups), so sibling relationships and parental marriage dates survive without losing graph invariants.

### 1.4 Date Periods, Dual Years, Times & Alternative Calendar Algebra

- **GEDCOM tags**:
  - Date periods: `FROM <date>`, `TO <date>`, `FROM <date> TO <date>`.
  - Split/dual years (Old Style / New Style): `1750/51`.
  - Event times & sort dates: `DATE.TIME` (`16:02`, `15:43:20.48Z`) and `SDATE` (sort date).
  - Non-Gregorian calendars: `JULIAN` (`@#DJULIAN@`), `HEBREW` (`@#DHEBREW@`), `FRENCH_R` (`@#DFRENCH R@`), and extension calendars (`_CALENDAR`).
- **Current behavior**: `parseDate()` preserves every unrecognized string verbatim in `date.raw` with `kind: 'UNKNOWN'` and `[null, null]` bounds, so nothing is lost on round-trip, but chronological validation rules cannot compare them.
- **Future `domain/date/` option**: Support `FROM`/`TO` intervals, dual-year `[YYYY, YYYY+1]` bounds, optional `time` field, and Julian/French Republican calendar conversion to Julian Day Numbers.

---

## Tier 2 — Extended Life Events, Biographical Attributes & Places

This tier represents the largest volume of `Tree Level 2` genealogical data in real-world GEDCOM exports (Gramps, Ancestry, MyHeritage, FamilySearch).

### 2.1 Individual Life Events (Beyond `BIRT` and `DEAT`)

| Category                      | GEDCOM Tags                                           | Meaning                                                                             |
| ----------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **Birth & Childhood**         | `CHR`, `BAPM`, `CHRA`, `BLES`, `ADOP` (`DATE`/`PLAC`) | Christening, infant/adult baptism, blessing, adoption event details                 |
| **End of Life**               | `BURI`, `CREM`, `PROB`, `WILL`                        | Burial, cremation, probate, will                                                    |
| **Religious Milestones**      | `BARM`, `BASM`, `CONF`, `FCOM`, `ORDN`                | Bar/Bat Mitzvah, confirmation, first communion, ordination                          |
| **Migration & Civic**         | `EMIG`, `IMMI`, `NATU`, `CENS`, `GRAD`, `RETI`        | Emigration, immigration, naturalization, census, graduation, retirement             |
| **Custom Events**             | `EVEN` + `TYPE`                                       | Arbitrary user-defined event with a custom label                                    |
| **Negative Assertions (7.0)** | `NO <TAG>` (e.g., `NO DIV`, `NO NATU`, `NO EMIG`)     | Explicit proof that an event did _not_ occur (optionally with `DATE`/`NOTE`/`SOUR`) |

- **Current behavior**: Only `BIRT`, `DEAT`, and `ADOP.FAMC.ADOP` (pedigree link) are imported into `Person`. All other events are skipped.
- **Future `family.json` option**: Add `events: LifeEventRecord[]` (`{ id, tag, type?, date, place, notes, negated? }`) on `Person` (already noted for post-v1 in [data-model.md](data-model.md#L326)).

### 2.2 Individual & Family Attributes

| GEDCOM Tag         | Meaning                              | Notes for Future Support                                                 |
| ------------------ | ------------------------------------ | ------------------------------------------------------------------------ |
| `OCCU`             | Occupation                           | Frequently repeated across census years                                  |
| `EDUC`             | Education                            | Degree or schooling level                                                |
| `RELI`             | Religion                             | Individual or event-level affiliation                                    |
| `RESI`             | Residence                            | Address / place + date range                                             |
| `PROP`             | Possessions / property               | Land, estate records                                                     |
| `TITL`             | Nobility or professional title       | Distinct from `NAME.NPFX`                                                |
| `DSCR`             | Physical description                 | Height, eye/hair color from military/passport records                    |
| `CAST`             | Caste / social rank                  | Historical census records                                                |
| `NCHI`, `NMR`      | Number of children / marriages       | Summary counts recorded in historical documents                          |
| `IDNO`, `SSN`      | National ID / Social Security Number | **PII caution**: requires explicit privacy/redaction warnings on export  |
| `NATI` (free text) | Non-ISO nationality string           | AncesTree currently keeps `NATI` only when it matches ISO 3166-1 alpha-2 |
| `FACT` + `TYPE`    | Generic biographical fact            | Catch-all attribute in 5.5.1 / 7.0                                       |

### 2.3 Rich Event Context, Addresses & Geolocation

- **GEDCOM tags**:
  - `CAUS` (cause of death or event), `AGE` (and `HUSB.AGE` / `WIFE.AGE` at marriage), `AGNC` (responsible agency/parish/court).
  - `ADDR` (`ADR1`, `CITY`, `STAE`, `POST`, `CTRY`), `PHON`, `EMAIL`, `FAX`, `WWW`.
  - `PLAC.FORM` (jurisdiction hierarchy template, e.g., `City, County, State, Country`) and `PLAC.MAP` (`LATI` / `LONG`, e.g., `N18.150944`, `E168.150944`).
- **Current behavior**: `place` is a flat free-text string on `Person.birth` and `Person.death`.
- **Future `family.json` option**: Promote `Place` to a normalized entity with hierarchy and coordinates (planned as a `v1→v2` migration in [data-model.md](data-model.md#L114)).

---

## Tier 3 — Sources, Citations, Witnesses & Shared Notes (Core v2 Scope)

### 3.1 Sources & Repositories (`SOUR`, `REPO`)

- **GEDCOM tags**:
  - Level-0 records: `0 @S1@ SOUR` (`TITL`, `AUTH`, `ABBR`, `PUBL`, `TEXT`, `DATA.EVEN`, `DATA.AGNC`, `REPO`), `0 @R1@ REPO` (`NAME`, `ADDR`, contact info).
  - Inline citations on `INDI`, `FAM`, `NAME`, `BIRT`, `DEAT`, `MARR`, `NOTE`, `OBJE`: `SOUR @S1@` with `PAGE`, `QUAY` (0–3 certainty assessment), `DATA.DATE`, `DATA.TEXT`, `EVEN` + `ROLE`, `CALN` + `MEDI` (`BOOK`, `PHOTO`, `TOMBSTONE`, `MANUSCRIPT`, etc.).
- **Current behavior**: Ignored on import; AncesTree has no citation model yet ([data-model.md](data-model.md#L324)).
- **Future `family.json` option**: Add `sources[]`, `repositories[]`, and `citations[]` collections linked to entities and specific fields, enabling verifiable primary-source genealogy.

### 3.2 Associations & Non-Family Roles (`ASSO`, `ALIA`)

- **GEDCOM tags**: `ASSO @I3@` (or `@VOID@` + `PHRASE`) with `ROLE`: `GODP` (godparent), `WITN` (witness), `OFFICIATOR`, `CLERGY`, `FRIEND`, `NGHBR` (neighbor), `FATH`, `MOTH`, `SPOU`, `MULTIPLE`, `OTHER`; plus `ALIA @I3@` (possible duplicate/alias pointer) and `ANCI` / `DESI` (ancestor/descendant interest).
- **Current behavior**: Ignored; only `ParentChild` and `Union` edges exist in the graph.

### 3.3 First-Class Shared Notes & Multilingual Translations (`SNOTE`, `TRAN`, `LANG`, `MIME`)

- **GEDCOM tags**: `0 @N1@ SNOTE`, `NOTE.MIME` (`text/plain`, `text/html`), `NOTE.LANG`, and `TRAN` (translations of notes, names, or places).
- **Current behavior**: `0 @N1@ SNOTE` and `0 @N1@ NOTE` text is resolved and **inlined** into `person.notes` / `union.notes`, so the text survives round-trip, while `MIME`, `LANG`, `TRAN`, and shared-note identity (avoiding duplication when multiple people cite `@N1@`) are lost.

---

## Tier 4 — Advanced Multimedia & GEDZIP (`.gdz`)

- **GEDZIP (`.gdz`) packaging**:
  - GEDCOM 7.0 defines `.gdz` (a ZIP archive containing `gedcom.ged` plus local media files). AncesTree currently imports standalone `.ged`/`.gedcom` files (registering `OBJE` metadata for safe relative paths under `photos/` or `documents/`) and exports its own native `.zip` archive (containing `family.json`, `family.ged`, `manifest.json`, `photos/`, `documents/`).
  - Supporting `.gdz` import/export in `src/storage/archive.js` would let users exchange GEDCOM 7.0 + photos in a single standard file.
- **Image region cropping (`OBJE.CROP`)**: `TOP`, `LEFT`, `HEIGHT`, `WIDTH` percentages/pixels for tagging faces in group photos.
- **Audio, video & derived transcripts (`MEDI AUDIO|VIDEO`, `FILE.TRAN`)**: Currently `MediaObject.kind` only supports `PHOTO` and `DOCUMENT`.
- **Media attached to Unions, Events, or Sources**: `MediaLink` currently targets `person` (`targetType: 'person'`); the schema reserves `targetType: 'union'` for future expansion.
- **Permanently out of scope (by security/privacy design)**: External `http(s)://` URLs and local `file:///` paths in `OBJE.FILE` are rejected by `safeMediaPath()` to enforce strict CSP, zero external network requests, and offline-first integrity.

---

## Tier 5 — Audit Metadata, External IDs & Intentionally Out-of-Scope Structures

### 5.1 Submitters, File Provenance & Change Audit (`SUBM`, `CREA`, `CHAN`, `RESN`)

- **GEDCOM tags**: `0 @U1@ SUBM` (researcher/author record), `HEAD.SUBM`, `HEAD.COPR` (copyright), `HEAD.DEST`, `HEAD.LANG`, `CREA` (record creation timestamp), `CHAN.DATE.TIME` / `CHAN.NOTE`, and `RESN` (`CONFIDENTIAL`, `LOCKED`, `PRIVACY`).
- **Current behavior**: `Person.createdAt` / `updatedAt` are stored in `family.json`, and `updatedAt` exports to `1 CHAN / 2 DATE` (date only). `SUBM`, `COPR`, `DEST`, and `RESN` are not stored.
- **Note on `RESN`**: Supporting `PRIVACY` / `CONFIDENTIAL` flags in the future would let users redact living or sensitive individuals automatically when exporting a public GEDCOM.

### 5.2 Persistent & External Identifiers (`UID`, `EXID`, `REFN`)

- **GEDCOM tags**: `UID` (UUIDv4 for cross-app deduplication), `EXID` + `TYPE` (external registry ID, e.g., FamilySearch PID or national archive URL), `REFN` + `TYPE` (user-assigned reference number).
- **Current behavior**: AncesTree generates fresh `crypto.randomUUID()` IDs on GEDCOM import and does not store foreign `UID`/`EXID`/`REFN` tags. Preserving `UID` and `EXID` in a future version would enable smart merge/deduplication when re-importing updated GEDCOMs from external platforms.

### 5.3 Latter-day Saint (LDS) Temple Ordinances

- **GEDCOM tags**: `BAPL`, `CONL`, `ENDL`, `INIL`, `SLGC`, `SLGS`, `TEMP` (temple code), and ordinance `STAT` (`BIC`, `CANCELED`, `DNS`, `DNS_CAN`, `STILLBORN`, etc.).
- **Status**: **Intentionally out of scope** for AncesTree's general-purpose civil/historical genealogy model.

### 5.4 Vendor-Specific Extensions (`HEAD.SCHMA`, `_TAG`, `0 @X@ _RECORD`)

- **GEDCOM tags**: Custom underscore tags declared in `HEAD.SCHMA` (e.g., `_SKYPEID`, `_JABBERID`, `_LOC`, `_PARTY`, `_CREATOR`) and custom level-0 extension records.
- **Status**: Ignored by design unless explicitly mapped (such as AncesTree's own `_SURN2`, `_CERT`, `_REL`, `_UTYPE`, `_ROLE`, `_HASH`).
