-- BigQuery (sandbox, EU). Dataset: stan_hunter
-- Column names are Serbian (the domain language); see the glossary in README.md.
-- This file mirrors the live dataset (columns, partitioning and the view, read from INFORMATION_SCHEMA on 10 Dec 2026).
--
-- The sandbox shapes the model: no DML (INSERT / UPDATE / DELETE), no streaming inserts,
-- and every partition expires after 60 days.
--   * rows arrive through batch load jobs (WRITE_APPEND)
--   * an "update" is a new row with the same id; the views take the newest row per id
--   * a "delete" is a row in a small side table (listings_inactive, listings_hidden) that the scoring view
--     or the queries leave out; the side tables are rewritten with CREATE OR REPLACE TABLE ... AS SELECT

CREATE SCHEMA IF NOT EXISTS `stan-hunter.stan_hunter` OPTIONS (location = 'EU');

-- One row per ingest of a listing (normally one per id; a screenshot update adds a newer row with the same id).
CREATE TABLE IF NOT EXISTS `stan-hunter.stan_hunter.listings` (
  id                 STRING,           -- "<source>_<source id>", e.g. 4zida_6afb84a9...
  izvor              STRING,           -- source: 4zida | cityexpert | nekretnine | halo | fb | fb:...
  url                STRING,
  naslov             STRING,           -- title
  cena               INT64,            -- monthly rent, EUR
  m2                 FLOAT64,
  sobe               FLOAT64,          -- rooms (0.5 = studio, 1.5, 2, 2.5 ...)
  opstina            STRING,           -- municipality
  naselje            STRING,           -- neighbourhood
  namesten           STRING,           -- furnished: da | polunamešten | ne | nepoznato
  placanje           STRING,           -- payment term (month | day)
  objavljeno         TIMESTAMP,        -- published at (source)
  slika              STRING,           -- cover photo URL
  prosao_filter      BOOL,             -- passes the personal filter
  upisano            TIMESTAMP,        -- ingested at
  depozit_eur        FLOAT64,          -- deposit
  kucni_ljubimci     STRING,           -- pets allowed: da | ne | nepoznato
  provizija          STRING,           -- agency fee, free text (LLM-extracted)
  bez_provizije      STRING,           -- no agency fee: da | ne | nepoznato
  rezije_eur         FLOAT64,          -- monthly utilities estimate (LLM-extracted)
  min_period_meseci  INT64,            -- minimum lease, months (LLM-extracted)
  sumnjiv_oglas      BOOL,             -- scam flag (LLM)
  sumnjiv_razlog     STRING,           -- scam flag reason (LLM)
  oglasivac          STRING,           -- advertiser: agencija | vlasnik
  grejanje           STRING,           -- heating type
  kvalitet           FLOAT64,          -- photo quality 1-5 (Claude vision: mean of condition + furnishing)
  kvalitet_opis      STRING            -- photo description, up to 8 words (Claude vision)
)
PARTITION BY DATE(upisano)
OPTIONS (partition_expiration_days = 60);

-- Listings the nightly Cleanup found dead. Nothing is deleted from `listings`; listings_scored leaves these ids out.
-- The Cleanup rewrites the whole table every night (workflows/cleanup-inactive-listings.json).
CREATE TABLE IF NOT EXISTS `stan-hunter.stan_hunter.listings_inactive` (
  id             STRING    OPTIONS (description = 'id from stan_hunter.listings'),
  izvor          STRING    OPTIONS (description = 'source'),
  neaktivan_od   TIMESTAMP OPTIONS (description = 'the night the listing was first found inactive'),
  razlog         STRING    OPTIONS (description = '404 or status_<x> (4zida API), nema_u_pretrazi (CityExpert), star_30d (Halo, Nekretnine.rs)'),
  dana_na_sajtu  INT64     OPTIONS (description = 'days from the first ingest to neaktivan_od')
)
PARTITION BY DATE(neaktivan_od)
OPTIONS (partition_expiration_days = 60);

-- Listings hidden with the delete button in Telegram. /top and questions leave them out; the row stays in
-- `listings`, so the listing never comes back as new (workflows/telegram-intake-polling.json, PlanButtons).
CREATE TABLE IF NOT EXISTS `stan-hunter.stan_hunter.listings_hidden` (
  id        STRING    OPTIONS (description = 'id from stan_hunter.listings'),
  skriveno  TIMESTAMP OPTIONS (description = 'when it was hidden'),
  razlog    STRING    OPTIONS (description = 'rucno = the delete button in Telegram')
)
PARTITION BY DATE(skriveno)
OPTIONS (partition_expiration_days = 60);

-- Favourites, added and removed with the Telegram buttons and shown by /favoriti.
CREATE TABLE IF NOT EXISTS `stan-hunter.stan_hunter.listings_favorites` (
  id      STRING    OPTIONS (description = 'id from stan_hunter.listings'),
  dodato  TIMESTAMP OPTIONS (description = 'when it was added with the favourites button')
)
PARTITION BY DATE(dodato)
OPTIONS (partition_expiration_days = 60);

-- listings_backup also exists in the dataset: a copy of `listings` made before a table rebuild
-- (CREATE OR REPLACE TABLE ... AS SELECT * FROM listings). The sandbox expires it after 60 days.

-- Scoring view: the single source of truth for the 0-100 score.
-- Used by new-listing Telegram messages, /top, /favoriti and screenshot updates. Deterministic: same row -> same score.
CREATE OR REPLACE VIEW `stan-hunter.stan_hunter.listings_scored` AS
WITH base AS (
  SELECT *,
    -- the first time the listing was seen, for the age of sources that cannot be re-checked (Halo, Nekretnine.rs)
    MIN(upisano) OVER (PARTITION BY id) AS prvi_put,
    -- the title counts only when naselje is empty, because advertisers write things like "5 min od Vracara"
    TRANSLATE(LOWER(CONCAT(IFNULL(opstina, ''), ' ', IFNULL(naselje, ''),
      IF(NULLIF(TRIM(IFNULL(naselje, '')), '') IS NULL, CONCAT(' ', IFNULL(naslov, '')), '')
    )), 'čćšđž', 'ccsdz') AS mesto
  FROM `stan-hunter.stan_hunter.listings`
  -- the nightly Cleanup marks inactive listings instead of deleting them; they are left out here
  WHERE id NOT IN (SELECT id FROM `stan-hunter.stan_hunter.listings_inactive` WHERE id IS NOT NULL)
  QUALIFY ROW_NUMBER() OVER (PARTITION BY id ORDER BY upisano DESC) = 1
),
with_location AS (
  SELECT *,
    -- Location tier 1-5 (my own judgement of the neighbourhoods); the first match wins, outskirts first.
    CASE
      WHEN REGEXP_CONTAINS(mesto, r'mirijevo|mokri lug|kumodraz|medakovic|jajinci|ristin|kaludjerica|zarkovo') THEN 2
      -- neighbourhoods farther from the centre are 4, even in a municipality that is 5 (Savski venac)
      WHEN REGEXP_CONTAINS(mesto, r'senjak|dedinje|topcider|careva cuprija|sajam') THEN 4
      -- "Centar" in Vozdovac is the centre of Vozdovac, not the city centre
      WHEN REGEXP_CONTAINS(mesto, r'vozdovac') AND REGEXP_CONTAINS(mesto, r'centar') THEN 4
      WHEN REGEXP_CONTAINS(mesto, r'vracar|dorcol|stari grad|savski venac|kalenic|crveni krst|krunski venac|centar|terazije|skupstina') THEN 5
      -- bulbul?der catches Bulbulder and the old typo bulbuder
      WHEN REGEXP_CONTAINS(mesto, r'deram|cvetkova|lion|bulbul?der|autokomanda|vozdovacka crkva|cubura|belvil|blok 2[1-689]|blok 30') THEN 4
      WHEN REGEXP_CONTAINS(mesto, r'konjarnik|banjica|brace jerkovic|bezanijska kosa|vojvode vlahovica|ustanick') THEN 3
      ELSE 3
    END AS lok,
    -- Halo and Nekretnine.rs cannot be checked, so their age counts (NULL for the other sources)
    IF(izvor IN ('halo', 'nekretnine'), DATE_DIFF(CURRENT_DATE('Europe/Belgrade'), DATE(prvi_put, 'Europe/Belgrade'), DAY), NULL) AS neprovereno_dana
  FROM base
)
SELECT * EXCEPT (mesto, prvi_put),
  ROUND(SAFE_DIVIDE(cena, m2), 2) AS cena_po_m2,
  -- Score 0-100: a nice flat first, then a nice location; size matters only below 30 m2 or 1.5 rooms.
  -- Each part is normalised to 0-1 before weighting:
  --   photo quality 50% (unknown counts as 0.3), location 25%,
  --   price 15% (300 EUR = 1, 600 EUR = 0.5, 900 EUR = 0; unknown = 0),
  --   size 5% (full from 30 m2 and 1.5 rooms; unknown = 0.5), furnished 5%.
  -- A listing that cannot be re-checked loses 1 point per day after its 10th day.
  GREATEST(0, ROUND(100 * (
      0.50 * IFNULL(GREATEST(0, LEAST(1, (kvalitet - 1) / 4)), 0.3)
    + 0.25 * (lok - 1) / 4
    + 0.15 * IFNULL(GREATEST(0, LEAST(1, 0.5 + 0.5 * (600 - cena) / 300)), 0)
    + 0.05 * (0.7 * IFNULL(GREATEST(0, LEAST(1, (m2 - 20) / 10)), 0.5) + 0.3 * IFNULL(GREATEST(0, LEAST(1, (sobe - 0.5) / 1)), 0.5))
    + 0.05 * CASE namesten WHEN 'da' THEN 1 WHEN 'polunamešten' THEN 0.6 WHEN 'semi' THEN 0.6 WHEN 'ne' THEN 0 ELSE 0.4 END
  )) - IFNULL(GREATEST(0, neprovereno_dana - 10), 0)) AS ocena
FROM with_location;

-- Optional English view for analysis / dashboards (no workflow depends on it).
CREATE OR REPLACE VIEW `stan-hunter.stan_hunter.listings_en` AS
SELECT
  id, izvor AS source, url, naslov AS title, cena AS price_eur, m2, sobe AS rooms,
  opstina AS municipality, naselje AS neighbourhood, namesten AS furnished,
  placanje AS payment_term, objavljeno AS published_at, slika AS image_url,
  prosao_filter AS passes_filter, upisano AS ingested_at, depozit_eur AS deposit_eur,
  kucni_ljubimci AS pets_allowed, provizija AS agency_fee, bez_provizije AS no_agency_fee,
  rezije_eur AS utilities_eur, min_period_meseci AS min_lease_months,
  sumnjiv_oglas AS suspicious, sumnjiv_razlog AS suspicious_reason,
  oglasivac AS advertiser, grejanje AS heating,
  kvalitet AS photo_quality, kvalitet_opis AS photo_description
FROM `stan-hunter.stan_hunter.listings`
QUALIFY ROW_NUMBER() OVER (PARTITION BY id ORDER BY upisano DESC) = 1;

-- Useful checks
-- New listings per day and source:
-- SELECT DATE(upisano, 'Europe/Belgrade') AS day, izvor, COUNT(DISTINCT id) AS new_listings,
--        COUNT(DISTINCT IF(prosao_filter, id, NULL)) AS passing_filter
-- FROM `stan-hunter.stan_hunter.listings` GROUP BY day, izvor ORDER BY day DESC, izvor;
--
-- Ids with more than one row (a screenshot update adds one on purpose; parallel backfills added a few by accident):
-- SELECT id, COUNT(*) AS n FROM `stan-hunter.stan_hunter.listings` GROUP BY id HAVING COUNT(*) > 1;
--
-- Load job status:
-- SELECT job_id, state, error_result.message, creation_time
-- FROM `region-eu`.INFORMATION_SCHEMA.JOBS_BY_PROJECT
-- WHERE job_type = 'LOAD' ORDER BY creation_time DESC LIMIT 10;
