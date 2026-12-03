/**
 * Featured home placement on fetchFeedPage (mocked HTTP)
 *
 * cc-social sends `featured` {ulid, mode, ends_at, post} as a sibling of `data`,
 * only on the first page of /v1/feeds/timeline and /v1/feeds/following, and
 * omits the key when nothing is live. `post` is a skinny FeedResource row
 * (no body/media), so fetchFeedPage hydrates it through POST /v1/posts and
 * hands the placement to the caller on every return path, including the
 * empty-page early return.
 */

if (!globalThis.window) {
  globalThis.window = globalThis;
}
import "fake-indexeddb/auto";

import test from "node:test";
import assert from "node:assert/strict";
import { CcPlatformSdk } from "../dist/platformSdk.js";

const baseUrl = "https://api.example.com";

const FEATURED = {
  ulid: "01jplacement000000000000000a",
  mode: "timed",
  ends_at: "2026-12-02T20:43:00Z",
  // What the API really sends: a FeedResource row, no body/title/media.
  post: { ulid: "01jfeaturedpost0000000000a", type: "post", commentCount: 4, isLikedByProfileUser: true },
};

const FEATURED_POST = {
  id: "01jfeaturedpost0000000000a",
  ulid: "01jfeaturedpost0000000000a",
  title: "Featured headline",
  body: "Featured body",
};

// A hydrated placement: placement keys as sent, post from /v1/posts plus feed-row metadata.
function assertFeatured(featured, mode = FEATURED.mode) {
  assert.equal(featured.ulid, FEATURED.ulid);
  assert.equal(featured.mode, mode);
  assert.equal(featured.ends_at, FEATURED.ends_at);
  assert.equal(featured.post.ulid, FEATURED_POST.ulid);
  assert.equal(featured.post.title, "Featured headline");
  assert.equal(featured.post.body, "Featured body");
  assert.equal(featured.post.commentCount, 4);
  assert.equal(featured.post.isLikedByProfileUser, true);
}

function createSdk(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), method: init?.method || "GET", body: init?.body ? JSON.parse(init.body) : null });
    let result = handler(String(url));
    // The featured post is hydrated through the same batched POST /v1/posts.
    if (String(url) === `${baseUrl}/v1/posts`) {
      result = { data: [...(Array.isArray(result?.data) ? result.data : []), FEATURED_POST] };
    }
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  const sdk = new CcPlatformSdk({
    baseUrl,
    tokens: { accessToken: "test-token" },
    fetchImpl,
    dbName: `featured-${Math.random().toString(36).slice(2)}`,
  });
  return { sdk, calls };
}

const fullPost = (ulid) => ({ id: ulid, ulid, title: `title ${ulid}`, body: `body ${ulid}` });

test("fetchFeedPage returns featured on a full-post-object page (timeline)", async () => {
  const { sdk, calls } = createSdk(() => ({
    data: [fullPost("p1"), fullPost("p2")],
    featured: FEATURED,
  }));

  const page = await sdk.fetchFeedPage(null, "/v1/feeds/timeline?types=post,video", "timeline-key");

  assert.equal(calls[0].url.startsWith(`${baseUrl}/v1/feeds/timeline`), true);
  assert.deepEqual(page.ulids, ["p1", "p2"]);
  assertFeatured(page.featured);
});

test("fetchFeedPage returns featured on a ulid-only page that is hydrated through /v1/posts (following)", async () => {
  const { sdk } = createSdk((url) => {
    if (url.startsWith(`${baseUrl}/v1/feeds/following`)) {
      return { data: [{ ulid: "h1" }, { ulid: "h2" }], featured: { ...FEATURED, mode: "first_view" } };
    }
    if (url === `${baseUrl}/v1/posts`) {
      return { data: [fullPost("h1"), fullPost("h2")] };
    }
    throw new Error(`Unexpected request: ${url}`);
  });

  const page = await sdk.fetchFeedPage(null, "/v1/feeds/following", "following-key");

  assert.deepEqual(page.ulids, ["h1", "h2"]);
  assert.equal(page.posts.length, 2);
  assertFeatured(page.featured, "first_view");
});

test("fetchFeedPage returns featured on the empty-page early return", async () => {
  const { sdk } = createSdk(() => ({ data: [], featured: FEATURED }));

  const page = await sdk.fetchFeedPage(null, "/v1/feeds/timeline", "empty-key");

  assert.deepEqual(page.ulids, []);
  assert.deepEqual(page.posts, []);
  assert.equal(page.nextCursor, null);
  assertFeatured(page.featured);
});

test("fetchFeedPage returns featured on the non-array early return", async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const { sdk } = createSdk(() => ({ data: {}, featured: FEATURED }));
    const page = await sdk.fetchFeedPage(null, "/v1/feeds/timeline", "nonarray-key");
    assert.deepEqual(page.ulids, []);
    assertFeatured(page.featured);
  } finally {
    console.warn = warn;
  }
});

test("fetchFeedPage leaves featured off when the envelope omits the key (every path)", async () => {
  for (const data of [[fullPost("a1")], [{ ulid: "a2" }], []]) {
    const { sdk } = createSdk((url) => {
      if (url === `${baseUrl}/v1/posts`) return { data: [fullPost("a2")] };
      return { data };
    });
    const page = await sdk.fetchFeedPage(null, "/v1/feeds/timeline", `omit-${data.length}-${JSON.stringify(data).length}`);
    assert.equal("featured" in page, false);
    assert.equal(page.featured, undefined);
  }
});

test("fetchFeedPage passes an explicit featured: null through as null", async () => {
  const { sdk } = createSdk(() => ({ data: [fullPost("n1")], featured: null }));
  const page = await sdk.fetchFeedPage(null, "/v1/feeds/timeline", "null-key");
  assert.equal(page.featured, null);
  assert.deepEqual(page.ulids, ["n1"]);
});

test("fetchFeedPage ignores a malformed featured value instead of inventing one", async () => {
  for (const bad of ["nope", 7, [FEATURED], {}, { ...FEATURED, post: null }, { ...FEATURED, ulid: 9 }]) {
    const { sdk } = createSdk(() => ({ data: [fullPost("m1")], featured: bad }));
    const page = await sdk.fetchFeedPage(null, "/v1/feeds/timeline", `bad-${JSON.stringify(bad).length}`);
    assert.equal("featured" in page, false);
  }
});

test("fetchFeedPage keeps boostedAds and affiliateProducts working next to featured", async () => {
  const { sdk } = createSdk((url) => {
    if (url === `${baseUrl}/v1/posts`) return { data: [fullPost("b1")] };
    return {
      data: [{ ulid: "b1" }],
      boostedAds: [{ ulid: "ad1", isAd: true, adType: "boosted" }],
      adFrequency: 5,
      adFirstSlot: 2,
      affiliateProducts: [{ ulid: "af1" }],
      affiliateFrequency: 7,
      featured: FEATURED,
    };
  });

  const page = await sdk.fetchFeedPage(null, "/v1/feeds/timeline", "mixed-key");

  assert.deepEqual(page.boostedAds, [{ ulid: "ad1", isAd: true, adType: "boosted" }]);
  assert.equal(page.adFrequency, 5);
  assert.equal(page.adFirstSlot, 2);
  assert.equal(page.affiliateProducts.length, 1);
  assert.equal(page.affiliateFrequency, 7);
  assertFeatured(page.featured);
});

test("a cursor page without featured carries none and still paginates", async () => {
  const { sdk, calls } = createSdk(() => ({
    data: [fullPost("c1")],
    nextCursor: "next-2",
  }));

  const page = await sdk.fetchFeedPage("cursor-1", "/v1/feeds/timeline", "cursor-key");

  assert.equal(calls[0].url.includes("cursor=cursor-1"), true);
  assert.equal(page.featured, undefined);
  assert.deepEqual(page.ulids, ["c1"]);
});

test("fetchFeedPage reads featured nested in a data object; the top-level key wins", async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const { sdk } = createSdk(() => ({ data: { featured: FEATURED } }));
    const page = await sdk.fetchFeedPage(null, "/v1/feeds/timeline", "nested-key");
    assertFeatured(page.featured);

    const { sdk: sdk2 } = createSdk(() => ({ featured: null, data: { featured: FEATURED } }));
    const page2 = await sdk2.fetchFeedPage(null, "/v1/feeds/timeline", "prec-key");
    assert.equal(page2.featured, null);
  } finally {
    console.warn = warn;
  }
});

test("fetchFeedPage drops the placement when its post cannot be hydrated, and keeps the page", async () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    const gone = { ...FEATURED, post: { ulid: "01jdeletedpost000000000000" } };
    const { sdk } = createSdk(() => ({ data: [fullPost("d1")], featured: gone }));
    const page = await sdk.fetchFeedPage(null, "/v1/feeds/timeline", "gone-key");
    assert.deepEqual(page.ulids, ["d1"]);
    assert.equal("featured" in page, false);
  } finally {
    console.warn = warn;
  }
});

test("recordFeaturedPlacementEvent posts the event type for the placement", async () => {
  const { sdk, calls } = createSdk(() => ({ recorded: true }));

  const res = await sdk.recordFeaturedPlacementEvent(FEATURED.ulid, "view");

  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, `${baseUrl}/v1/featured-placements/${FEATURED.ulid}/events`);
  assert.deepEqual(calls[0].body, { type: "view" });
  assert.deepEqual(res, { recorded: true });
});

test("recordFeaturedPlacementEvent sends preview only when asked", async () => {
  const { sdk, calls } = createSdk(() => ({ recorded: false }));

  const res = await sdk.recordFeaturedPlacementEvent(FEATURED.ulid, "open", { preview: true });

  assert.deepEqual(calls[0].body, { type: "open", preview: true });
  assert.equal(res.recorded, false);
});
