// GET /api/reviews — Google reviews for the homepage/contact widget.
// Zero dependencies. Edge-compatible handler, matches the style of chat.mjs.
//
// SOURCE 1 (preferred): Google Business Profile API — every review, newest first.
//   GBP_CLIENT_ID, GBP_CLIENT_SECRET — OAuth web client in Cloud project tdc-website-514513.
//   GBP_REFRESH_TOKEN — offline token for thetimdaly@gmail.com (scope business.manage).
//   GBP_ACCOUNT_ID / GBP_LOCATION_ID — optional; default to The Daly Creative's IDs below.
//
// SOURCE 2 (fallback): Google Places API (New) — Google only ever returns 5 reviews.
// ENV for the fallback (one of the two is required):
//   GOOGLE_PLACE_ID     — direct Place ID, e.g. ChIJN1t_tDeuEmsRUsoyG83frY4
//   GOOGLE_PLACE_QUERY  — human-readable query ("The Daly Creative Fremantle WA").
//                         Used when GOOGLE_PLACE_ID is unset. Handy when the
//                         business is hard to find via the Place ID Finder
//                         (e.g. Google's "Daly" → "Daily" autocorrect quirk).
//   GOOGLE_PLACES_API_KEY  — always required.
//   GOOGLE_PLACE_CID    — optional. The listing's Maps CID; defaults to TDC's.
//                         Text-search results are only accepted if their
//                         googleMapsUri carries this CID, so a similarly
//                         named business can never be shown by mistake.
//
// Response:
//   { rating, total, source, seeAllUrl, reviews: [{ author, avatar, profileUri, rating, text, relativeTime, lang }], fetchedAt }

const PLACE_DETAILS_URL = (id) => `https://places.googleapis.com/v1/places/${encodeURIComponent(id)}`;
const SEARCH_TEXT_URL = 'https://places.googleapis.com/v1/places:searchText';
const DETAILS_FIELD_MASK = 'rating,userRatingCount,reviews';
const SEARCH_FIELD_MASK = 'places.id,places.googleMapsUri,places.rating,places.userRatingCount,places.reviews';
const DEFAULT_CID = '11023459336690584245';
const DEFAULT_PLACE_ID = 'ChIJsTC2N5gf6kARtcpnp9wx-5g'; // The Daly Creative, same listing as the CID above // The Daly Creative (matches the footer review link)
const CACHE_TTL_MS = 60 * 60 * 1000;     // 1 hour in warm instance memory, so new reviews show the same day
const MIN_STARS = 4;                     // hide 1–3 star reviews
const MAX_REVIEWS = 6;                   // newest 6 shown; the widget links to the rest
const GBP_ACCOUNT_ID = '110167265763271103740';
const GBP_LOCATION_ID = '3633235585205427591'; // The Daly Creative
const SEE_ALL_URL = `https://search.google.com/local/reviews?placeid=${DEFAULT_PLACE_ID}`;
const ALLOWED_ORIGIN = /^https:\/\/((www\.)?thedalycreative\.(com|net|xyz|info|shop|store)|tdc-website-v27[a-z0-9-]*\.vercel\.app)$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

let cache = { data: null, expires: 0 };

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'public, s-maxage=3600, stale-while-revalidate=86400',
      ...headers,
    },
  });

// Normalise either a Place Details response or a searchText entry into one shape.
const normalise = (place) => {
  const raw = Array.isArray(place?.reviews) ? place.reviews : [];
  const reviews = raw
    .filter((r) => (r.rating || 0) >= MIN_STARS)
    .slice(0, MAX_REVIEWS)
    .map((r) => ({
      author: r.authorAttribution?.displayName || 'Google reviewer',
      avatar: r.authorAttribution?.photoUri || null,
      profileUri: r.authorAttribution?.uri || null,
      rating: r.rating || 0,
      text: (r.text?.text || r.originalText?.text || '').slice(0, 700),
      relativeTime: r.relativePublishTimeDescription || '',
      lang: r.text?.languageCode || r.originalText?.languageCode || 'en',
    }));
  return {
    rating: place?.rating || 0,
    total: place?.userRatingCount || 0,
    source: 'places',
    seeAllUrl: SEE_ALL_URL,
    reviews,
    fetchedAt: new Date().toISOString(),
  };
};

// ---------- Business Profile API ----------
const STARS = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };
let gbpToken = { value: null, expires: 0 };

const relativeTime = (iso) => {
  const days = Math.floor((Date.now() - Date.parse(iso)) / 86400000);
  if (!Number.isFinite(days) || days < 1) return 'today';
  if (days === 1) return 'a day ago';
  if (days < 7) return `${days} days ago`;
  const weeks = Math.round(days / 7);
  if (days < 30) return weeks === 1 ? 'a week ago' : `${weeks} weeks ago`;
  const months = Math.floor(days / 30);
  if (days < 365) return months <= 1 ? 'a month ago' : `${months} months ago`;
  const years = Math.floor(days / 365);
  return years === 1 ? 'a year ago' : `${years} years ago`;
};

// Google appends machine translations as "(Translated by Google) … (Original) …". Keep the original.
const cleanComment = (c = '') => {
  const m = c.match(/\(Original\)\s*([\s\S]*)$/);
  return (m ? m[1] : c.replace(/\s*\(Translated by Google\)[\s\S]*$/, '')).trim();
};

async function gbpAccessToken() {
  if (gbpToken.value && gbpToken.expires > Date.now() + 60000) return gbpToken.value;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GBP_CLIENT_ID,
      client_secret: process.env.GBP_CLIENT_SECRET,
      refresh_token: process.env.GBP_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  });
  if (!res.ok) throw new Error(`token ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const t = await res.json();
  gbpToken = { value: t.access_token, expires: Date.now() + (t.expires_in || 3600) * 1000 };
  return gbpToken.value;
}

async function fetchFromGbp() {
  const account = process.env.GBP_ACCOUNT_ID || GBP_ACCOUNT_ID;
  const location = process.env.GBP_LOCATION_ID || GBP_LOCATION_ID;
  const token = await gbpAccessToken();
  const url = `https://mybusiness.googleapis.com/v4/accounts/${account}/locations/${location}/reviews?pageSize=50&orderBy=updateTime%20desc`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`reviews ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  const reviews = (data.reviews || [])
    .map((r) => ({ ...r, stars: STARS[r.starRating] || 0, text: cleanComment(r.comment) }))
    .filter((r) => r.stars >= MIN_STARS && r.text) // star-only reviews have no text to show
    .sort((a, b) => Date.parse(b.createTime) - Date.parse(a.createTime))
    .slice(0, MAX_REVIEWS)
    .map((r) => ({
      author: r.reviewer?.isAnonymous ? 'Google reviewer' : r.reviewer?.displayName || 'Google reviewer',
      avatar: r.reviewer?.profilePhotoUrl || null,
      profileUri: null,
      rating: r.stars,
      text: r.text.slice(0, 700),
      relativeTime: relativeTime(r.createTime),
      lang: 'en',
    }));
  return {
    rating: data.averageRating || 0,
    total: data.totalReviewCount || 0,
    source: 'gbp',
    seeAllUrl: SEE_ALL_URL,
    reviews,
    fetchedAt: new Date().toISOString(),
  };
}

async function fetchByPlaceId(placeId, apiKey) {
  const res = await fetch(PLACE_DETAILS_URL(placeId), {
    method: 'GET',
    headers: { 'X-Goog-Api-Key': apiKey, 'X-Goog-FieldMask': DETAILS_FIELD_MASK },
  });
  if (!res.ok) return { error: true, status: res.status, detail: (await res.text()).slice(0, 300) };
  return { place: await res.json() };
}

async function fetchByQuery(query, apiKey, cid) {
  const res = await fetch(SEARCH_TEXT_URL, {
    method: 'POST',
    headers: {
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': SEARCH_FIELD_MASK,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ textQuery: query, maxResultCount: 10, includePureServiceAreaBusinesses: true }),
  });
  if (!res.ok) return { error: true, status: res.status, detail: (await res.text()).slice(0, 300) };
  const resp = await res.json();
  const places = Array.isArray(resp.places) ? resp.places : [];
  // Only accept the result whose Maps link carries our CID. Never fall back to "first result".
  const place = places.find((p) => new RegExp(`[?&]cid=${cid}(\\D|$)`).test(p.googleMapsUri || ''));
  if (!place) {
    console.warn('[reviews] no result matched CID', cid, places.map((p) => p.googleMapsUri));
    return { error: true, status: 404, detail: 'No result matched GOOGLE_PLACE_CID for GOOGLE_PLACE_QUERY' };
  }
  console.info('[reviews] matched place id', place.id, '(set GOOGLE_PLACE_ID to this to skip search)');
  return { place };
}

async function fetchByQueries(queries, apiKey, cid) {
  let last;
  for (const q of [...new Set(queries.filter(Boolean))]) {
    last = await fetchByQuery(q, apiKey, cid);
    if (!last.error || last.status !== 404) return last;
  }
  return last;
}

export async function GET(request) {
  const origin = request.headers.get('origin') || '';
  if (origin && !ALLOWED_ORIGIN.test(origin)) return json({ error: 'Forbidden' }, 403);

  const apiKey = process.env.GOOGLE_PLACES_API_KEY;
  const placeId = process.env.GOOGLE_PLACE_ID || DEFAULT_PLACE_ID;
  const placeQuery = process.env.GOOGLE_PLACE_QUERY;
  const placeCid = (process.env.GOOGLE_PLACE_CID || DEFAULT_CID).trim();
  const hasGbp = process.env.GBP_CLIENT_ID && process.env.GBP_CLIENT_SECRET && process.env.GBP_REFRESH_TOKEN;
  if (!hasGbp && (!apiKey || (!placeId && !placeQuery))) return json({ error: 'Reviews are not configured yet.' }, 503);

  const now = Date.now();
  if (cache.data && cache.expires > now) {
    return json(cache.data, 200, { 'x-cache': 'HIT' });
  }

  if (hasGbp) {
    try {
      const payload = await fetchFromGbp();
      cache = { data: payload, expires: now + CACHE_TTL_MS };
      return json(payload, 200, { 'x-cache': 'MISS' });
    } catch (err) {
      console.warn('[reviews] Business Profile API failed, falling back to Places:', err.message);
    }
  }
  if (!apiKey) {
    if (cache.data) return json(cache.data, 200, { 'x-cache': 'STALE' });
    return json({ error: 'Reviews unavailable' }, 502);
  }

  try {
    // Prefer explicit Place ID; fall back to text search by query.
    const result = placeId ? await fetchByPlaceId(placeId, apiKey) : await fetchByQueries([placeQuery, 'The Daly Creative', 'The Daly Creative Perth'], apiKey, placeCid);

    if (result.error) {
      // Fall back to stale cache if we have one — better than a broken section
      if (cache.data) return json(cache.data, 200, { 'x-cache': 'STALE' });
      return json({ error: `Upstream ${result.status}`, detail: result.detail }, result.status === 404 ? 404 : 502);
    }

    const payload = normalise(result.place);
    cache = { data: payload, expires: now + CACHE_TTL_MS };
    return json(payload, 200, { 'x-cache': 'MISS' });
  } catch (err) {
    if (cache.data) return json(cache.data, 200, { 'x-cache': 'STALE-ERR' });
    return json({ error: 'Internal error' }, 500);
  }
}
