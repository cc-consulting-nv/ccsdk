import { type CacheAdapter, createCache, DEFAULT_DB_NAME } from "./cache/cacheDB.js";
import { HttpClient, type HttpClientOptions, type RefreshContext } from "./httpClient.js";
import { HybridTokenProvider, RefreshCoordinator, type SessionStore, type StorageLike, type TokenProvider } from "./auth.js";
import { MultipartUpload, type MultipartUploadOptions, type UploadResult } from "./multipartUpload.js";
import {
  watchPostProcessing,
  type PostProcessingWatcher,
  type WatchPostProcessingOptions,
} from "./postProcessing.js";
import { sanitizeFileName } from "./utils/s3Key.js";
import { sameSubject, tokenSubject } from "./utils/jwt.js";
import { resolveMimeType, validateMediaFile, type MediaType } from "./media.js";
import {
  type ApiEnvelope,
  type AuthTokens,
  type ActingContext,
  type UserProfile,
  type CurrentUser,
  type SuggestedUser,
  type AffiliateProduct,
  type BoostedAd,
  type FeaturedPlacement,
  type FeaturedPlacementEventResponse,
  type FeaturedPlacementEventType,
  type FeedPage,
  type Post,
  type Poll,
  type Playlist,
  type Ulid,
  type SearchResult,
  type AudioSearchResult,
  type Badge,
  type BadgeProgress,
  type UploadJob,
  type SongChannel,
  type ChatGroup,
  type ChatMessage,
  type ChatMessagesPage,
  type ChatAttachment,
  type SendChatMessagePayload,
  type EditChatMessagePayload,
  type ChatMuteState,
  type CreateChatGroupPayload,
  type AppSettings,
  type NotificationType,
  type GenrePreferencesResponse,
  type GenrePreferenceUpdate,
  type TrendingGenre,
  type TrendingUser,
  type TrendingHashtag,
  type TrendingSong,
  type ArtistEntitlements,
  type ArtistSubscriptionCheckoutInput,
  type ArtistSubscriptionCheckoutResult,
  type SignupConfig,
  type DemographicResponseInput,
  type AgreementAcceptanceInput,
  type DashboardSummary,
  type DashboardTimeseries,
  type DashboardListeningDistribution,
  type DashboardHourlyActiveUsers,
  type AudioAd,
  type AdSlot,
  type AdBannerSlot,
  type AdSlotOptions,
  type AdSlotResponse,
  type AdVideoBreaksResponse,
  type AdClickResponse,
  type AdImpressionInput,
  type BoostPostInput,
  type FeedMixOptions,
  type ModerationQueuePost,
  type ModerationQueueResponse,
  type ModerationActionResponse,
  type BlogPost,
  type BlogPostListItem,
  type BlogCategory,
  type BlogListOptions,
  type BlogListResponse,
  type BlogSearchOptions,
  type CreateBlogPostInput,
  type UpdateBlogPostInput,
  // Passkey types
  type Passkey,
  type PasskeyRegisterOptionsResponse,
  type PasskeyAuthenticateOptionsResponse,
  type PasskeyAuthenticateResponse,
  type PasskeyCheckResponse,
  type PasskeyListResponse,
  type PasskeyRegisterResponse,
  type PasskeyUpdateResponse,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  // Poll types
  type PollUserVote,
  type BatchPollsResponse,
  // Push notification types
  type PushNotificationRegisterResponse,
  // Branding types
  type Branding,
  // Group types
  type Group,
  type GroupListResponse,
  type CreateGroupRequest,
  type GroupPost,
  type GroupMember,
  type GroupModerationLogEntry,
  type UpdateGroupRequest,
  // Image types
  type ImageVariants,
  type AppViolation,
  // Story types
  type Story,
  type StoryFeedResponse,
  type StoryViewersResponse,
  type CreateStoryInput,
} from "./types.js";

/**
 * OAuth2 error code returned when a refresh token is rejected. Passport answers
 * this after rotating the token, so it is the signal that a concurrent refresh
 * won the race rather than that the session ended.
 */
const OAUTH_INVALID_GRANT = "invalid_grant";

/** `reason` the API adds to an `invalid_grant` when the refresh token was rotated by a concurrent refresh. */
const REFRESH_TOKEN_ROTATED = "refresh_token_rotated";

/** Largest delay `setTimeout` accepts (2^31-1 ms); larger values fire at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** POSTs one locked refresh may send: first try, one 5xx/ambiguous-401 retry, one adopt-or-cookie retry. */
const MAX_REFRESH_POSTS = 3;
/** Sleeps between POSTs: the 5xx retry waits 1 s; the invalid_grant path polls 2 x 400 ms then waits refreshRetryDelayMs. */
const SERVER_ERROR_RETRY_MS = 1000;
const ADOPT_POLL_MS = 800;
/** Slack on top of the hold budget for the storage reads after the last POST. */
const LOCK_WAIT_MARGIN_MS = 1000;

/** `value` when it's a finite positive number (capped at `max`), else `fallback`. 0 and NaN fall back. */
function positiveMs(value: unknown, fallback: number, max = MAX_TIMER_MS): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(value, max) : fallback;
}

/**
 * Normalised refresh timing options. The lock wait is never below the
 * worst-case hold of one locked refresh, so a waiter doesn't give up and
 * refresh unlocked while the holder is still within its budget:
 * holdBudget = MAX_REFRESH_POSTS x requestTimeout + max(1 s, 0.8 s + retryDelay),
 * lockWait = max(refreshLockTimeoutMs, holdBudget + 1 s).
 */
function resolveRefreshTimings(options: CcPlatformSdkOptions) {
  // ponytail: 10 min ceiling keeps holdBudget + margin under MAX_TIMER_MS.
  const requestTimeoutMs = positiveMs(options.refreshRequestTimeoutMs, 8_000, 600_000);
  const retryDelay = Number(options.refreshRetryDelayMs ?? 400);
  const retryDelayMs = Number.isFinite(retryDelay) ? Math.min(Math.max(retryDelay, 0), 5000) : 400;
  const holdBudgetMs =
    MAX_REFRESH_POSTS * requestTimeoutMs + Math.max(SERVER_ERROR_RETRY_MS, ADOPT_POLL_MS + retryDelayMs);
  const minLockWaitMs = holdBudgetMs + LOCK_WAIT_MARGIN_MS;
  const lockWaitMs = Math.max(positiveMs(options.refreshLockTimeoutMs, minLockWaitMs), minLockWaitMs);
  // A timeout marker older than this gives no grace: the pass is for the
  // refresh right after the timed-out one, not one minutes later.
  const timeoutGraceMs = 2 * requestTimeoutMs;
  return { requestTimeoutMs, retryDelayMs, holdBudgetMs, lockWaitMs, timeoutGraceMs };
}

/** Both bearers decode to the same JWT `sub`. Opaque or missing tokens fail (unlike `sameSubject`). */
function verifiedSameSubject(a: string | null | undefined, b: string | null | undefined): boolean {
  const sub = tokenSubject(a);
  return sub !== null && sub === tokenSubject(b);
}

/**
 * Whether a failed refresh means *this session is over* rather than *try again
 * later*. Only two shapes qualify:
 *
 * - the OAuth `invalid_grant` error body, on any status — the grant itself was
 *   rejected, so no retry can succeed;
 * - a *shaped* 401: a JSON body bearing a `message` string (Laravel/Passport's
 *   `{"message":"Unauthenticated."}`), i.e. an auth-middleware decision.
 *
 * Deliberately NOT a bare 401. Proxies, WAFs, captive portals, and gateways
 * answer 401 — usually with an empty or HTML body — to anything while a
 * machine is re-authenticating after sleep or a network change. Reading those
 * as definitive destroys a live session: the stored refresh token is wiped
 * and the app's logout cascade revokes the healthy session server-side.
 * Ambiguous 401s get one retry and are otherwise transient.
 *
 * Deliberately NOT the whole 4xx range: 429 and 408 are transient
 * backpressure/timeout signals, and a captive portal will answer 400 to
 * anything. Reading those as definitive destroys a live session.
 */
function isDefinitiveAuthRejection(status: unknown, payload: unknown): boolean {
  if (payload && typeof payload === "object" && (payload as { error?: unknown }).error === OAUTH_INVALID_GRANT) {
    return true;
  }
  if (
    status === 401 &&
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    typeof (payload as { message?: unknown }).message === "string"
  ) {
    return true;
  }
  return false;
}

/**
 * A 401 whose body carries no recognizable auth-rejection shape — empty, raw
 * text/HTML, or JSON without `message`/`error`. That is the signature of a
 * middlebox rather than of the API, so it must never destroy a session.
 */
function isAmbiguousAuthRejection(status: unknown, payload: unknown): boolean {
  return status === 401 && !isDefinitiveAuthRejection(status, payload);
}

/** One watched segment sent to v1/video-views. */
export interface VideoViewSegment {
  post_ulid: string;
  start_second: number;
  end_second: number;
  last_position: number;
  /** UUID shared by every segment of one play; a new one per play. */
  play_id?: string;
}

const MAX_VIDEO_VIEWS_PER_REQUEST = 100;

// ============================================================================
// Moderation Feed Types (025-moderation-feed)
// ============================================================================

export type ModerationFeedContentType = 'post' | 'comment' | 'profile' | 'playlist';
export type ModerationFeedItemStatus = 'pending' | 'resolved' | 'dismissed' | 'appeal' | 'appeal_denied';
export type ModerationFeedPriority = 'high' | 'normal';
export type ModerationFeedSource = 'user' | 'ai' | 'all';

export interface ModerationFeedUserSummary {
  ulid: string;
  username: string;
  name: string;
  avatar_url?: string | null;
  is_banned?: boolean;
  violation_points?: number;
}

export interface ModerationFeedReportDetail {
  reporter: ModerationFeedUserSummary;
  violation_type: string | null;
  reason: string | null;
  created_at: string;
}

export interface ModerationFeedAIFlag {
  detection_type: 'nsfw' | 'bloody' | 'violence' | 'hate' | 'spam';
  confidence_score: number;
  flagged_at: string | null;
  hive_group_id: string | null;
}

export interface ModerationFeedItem {
  id: string;
  content_type: ModerationFeedContentType;
  content_ulid: string | null;
  content_preview: string;
  content_deleted: boolean;
  creator: ModerationFeedUserSummary | null;
  report_count: number;
  reports: ModerationFeedReportDetail[];
  ai_flags: ModerationFeedAIFlag[];
  status: ModerationFeedItemStatus;
  priority: ModerationFeedPriority;
  created_at: string;
  resolved_at: string | null;
  resolved_by: ModerationFeedUserSummary | null;
  resolution_action: string | null;
}

export interface ModerationFeedPaginationMeta {
  cursor: string | null;
  has_more: boolean;
  total?: number;
}

export interface ModerationFeedResponse {
  data: ModerationFeedItem[];
  meta: ModerationFeedPaginationMeta;
}

export interface ModerationFeedItemResponse {
  data: ModerationFeedItem;
}

export interface ModerationFeedFilters {
  content_type?: ModerationFeedContentType;
  violation_type?: string;
  status?: ModerationFeedItemStatus;
  source?: ModerationFeedSource;
  date_from?: string;
  date_to?: string;
  cursor?: string;
  limit?: number;
}

export interface ModerationFeedActionRequest {
  action: string;
  reason?: string;
  violation_type?: string;
  notify_creator?: boolean;
}

export interface ModerationFeedUserStatus {
  violation_points: number;
  is_banned: boolean;
  ban_expires_at: string | null;
}

export interface ModerationFeedActionResponse {
  success: boolean;
  item: ModerationFeedItem | null;
  user_status?: ModerationFeedUserStatus;
}

export interface ModerationFeedHistoryAction {
  action: string;
  action_label: string;
  moderator: ModerationFeedUserSummary;
  reason: string | null;
  metadata: Record<string, unknown> | null;
  created_at: string;
}

export interface ModerationFeedContentHistoryResponse {
  content_type: ModerationFeedContentType;
  content_ulid: string;
  actions: ModerationFeedHistoryAction[];
}

export interface ModerationFeedUserViolation {
  violation_type: string;
  violation_label: string;
  points: number;
  content_type: ModerationFeedContentType | null;
  content_ulid: string | null;
  moderator: ModerationFeedUserSummary;
  created_at: string;
}

export type ModerationFeedUserHistoryStatus = 'good_standing' | 'warned' | 'timeout' | 'banned';

export interface ModerationFeedUserHistoryResponse {
  user: ModerationFeedUserSummary;
  total_points: number;
  status: ModerationFeedUserHistoryStatus;
  violations: ModerationFeedUserViolation[];
}

export interface ModerationFeedStatsResponse {
  pending_count: number;
  pending_by_type: {
    post: number;
    comment: number;
    profile: number;
    playlist: number;
  };
  resolved_today: number;
  high_priority_count: number;
  appeal_count: number;
}

class InvalidAuthResponseError extends Error {
  constructor(context: string) {
    super(`Invalid auth token response from ${context}`);
    this.name = "InvalidAuthResponseError";
  }
}

/**
 * Thrown by a refresh handler when the server *definitively* rejected the
 * refresh (4xx) and the session cannot be recovered — as opposed to a
 * transient failure (offline, 5xx, timeout) where the session is still alive
 * and a later request should be allowed to refresh again.
 *
 * {@link HttpClient} only latches its logout cascade on this error, so a
 * transient blip can never wedge the client into permanent 401s.
 *
 * @category Authentication
 */
export class AuthSessionExpiredError extends Error {
  /** Marks a definitive auth rejection, carried across the refresh boundary. */
  readonly status: number;

  /**
   * Duck-typing marker. {@link HttpClient} tests this property rather than
   * using `instanceof`, so an error thrown by a handler bundled against a
   * different copy of the SDK is still recognised as definitive.
   */
  readonly isAuthSessionExpired = true as const;

  constructor(message = "Session expired", status = 401) {
    super(message);
    this.name = "AuthSessionExpiredError";
    this.status = status;
  }
}

/**
 * Thrown by a refresh handler when the refresh failed for a reason that may
 * clear on its own — offline, 5xx, rate limited, request timeout. Carries a
 * non-401 status so {@link HttpClient} leaves its logout cascade unlatched and
 * a later request is allowed to refresh again.
 *
 * The counterpart to {@link AuthSessionExpiredError}. Needed because a bare
 * `Error` is deliberately read as *definitive*: a handler that cannot describe
 * its failure gets the safe legacy behaviour, so declaring "transient" has to
 * be explicit.
 *
 * @category Authentication
 */
export class TransientRefreshError extends Error {
  /** 503: transient by construction, so it can never satisfy the 401 test. */
  readonly status = 503 as const;

  constructor(message = "Token refresh failed") {
    super(message);
    this.name = "TransientRefreshError";
  }
}

/**
 * Convert a snake_case string to camelCase.
 */
function snakeToCamel(str: string): string {
  return str.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

/**
 * Recursively convert all snake_case keys in an object to camelCase.
 * Handles Date objects, functions, and other non-serializable types safely.
 */
function snakeToCamelObject<T>(obj: T): T {
  if (obj === null || obj === undefined) {
    return obj;
  }
  // Handle primitive types (string, number, boolean, bigint, symbol)
  if (typeof obj !== "object") {
    return obj;
  }
  // Handle Date objects - convert to ISO string for IndexedDB compatibility
  if (obj instanceof Date) {
    return obj.toISOString() as T;
  }
  // Handle arrays
  if (Array.isArray(obj)) {
    return obj.map(snakeToCamelObject) as T;
  }
  // Handle plain objects only (exclude functions, class instances, etc.)
  if (typeof obj === "object" && obj.constructor === Object) {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj as Record<string, unknown>)) {
      // Skip functions and symbols (not serializable to IndexedDB)
      if (typeof value === "function" || typeof value === "symbol") {
        continue;
      }
      result[snakeToCamel(key)] = snakeToCamelObject(value);
    }
    return result as T;
  }
  // For other object types (class instances, etc.), return as-is
  return obj;
}

/**
 * Normalize poll data from snake_case (API) to camelCase (frontend).
 */
function normalizePoll(poll: Record<string, unknown>): Poll {
  return snakeToCamelObject(poll) as unknown as Poll;
}

/**
 * Generate a simple hash of an object for quick comparison.
 * Uses a fast string-based hash (djb2) for efficiency.
 */
function hashObject(obj: unknown): string {
  const str = JSON.stringify(obj, Object.keys(obj as object).sort());
  let hash = 5381;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) + hash) ^ str.charCodeAt(i);
  }
  return (hash >>> 0).toString(36);
}

/**
 * Extract engagement-related fields from a post for hashing.
 * These are the fields that the engagement polling endpoint returns.
 */
function extractEngagementData(post: Record<string, unknown>): Record<string, unknown> {
  return {
    postEngagement: post.postEngagement,
    userReaction: post.userReaction,
    userRating: post.userRating,
    ratingStats: post.ratingStats,
    // Include fields the engagement API may return
    isDeleted: post.isDeleted,
    isHidden: post.isHidden,
    isSensitive: post.isSensitive,
    otherRepostUsers: post.otherRepostUsers,
  };
}

/**
 * Check if SDK logging is enabled via environment variable.
 * Checks Vite (import.meta.env), browser (window/localStorage), and Node.js (process.env) environments.
 */
function isLoggingEnabled(): boolean {
  // Check Vite environment (browser/build-time) - Vite exposes env vars via import.meta.env
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const importMeta = (globalThis as any).import?.meta;
    if (importMeta?.env) {
      const viteValue = (importMeta.env as Record<string, unknown>).VITE_SDK_ENABLE_LOGGING;
      if (viteValue !== undefined) {
        return viteValue === "true" || viteValue === true || viteValue === "1" || viteValue === 1;
      }
    }
  } catch {
    // Ignore errors when checking import.meta (may not be available in all environments)
  }
  
  // Check browser environment (window object or localStorage)
  if (typeof window !== "undefined") {
    // Check for global variable set by consuming app
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const windowAny = window as any;
    if (windowAny.__SDK_ENABLE_LOGGING__ !== undefined) {
      return windowAny.__SDK_ENABLE_LOGGING__ === true || windowAny.__SDK_ENABLE_LOGGING__ === "true";
    }
    
    // Check localStorage (useful for runtime toggling)
    try {
      const stored = localStorage.getItem("SDK_ENABLE_LOGGING");
      if (stored !== null) {
        return stored === "true" || stored === "1";
      }
    } catch {
      // Ignore localStorage errors (e.g., in private browsing)
    }
  }
  
  // Check Node.js environment
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const processEnv = (globalThis as any).process?.env;
    if (processEnv) {
      const nodeValue = processEnv.SDK_ENABLE_LOGGING || processEnv.VITE_SDK_ENABLE_LOGGING;
      if (nodeValue !== undefined) {
        return nodeValue === "true" || nodeValue === "1";
      }
    }
  } catch {
    // Ignore errors when checking process.env
  }
  
  // Default to false (logging disabled)
  return false;
}

/**
 * Configuration options for the CC Platform SDK.
 */
export interface CcPlatformSdkOptions {
  /** Base URL of the API server (e.g., 'https://api.example.com') */
  baseUrl: string;
  /** Initial authentication tokens */
  tokens?: AuthTokens;
  /** Token storage provider (default: HybridTokenProvider) */
  tokenProvider?: TokenProvider;
  /**
   * Synchronous key-value storage used for the default token provider and for
   * persisting the acting context across restarts.
   *
   * Defaults to `localStorage` where available, and to an in-memory no-op
   * store otherwise. React Native has no `localStorage`, so pass a
   * `StorageLike` (e.g. MMKV) or acting-context selection will silently fail
   * to survive app restarts.
   */
  storage?: StorageLike;
  /**
   * Optional async session store for persisting tokens outside the token provider.
   * Use this for native secure storage or other async persistence backends.
   */
  sessionStore?: SessionStore;
  /**
   * Optional cache implementation. If omitted, a Dexie/IndexedDB-backed cache
   * is created. Supply a platform-specific {@link CacheAdapter} on React
   * Native, where IndexedDB does not exist.
   */
  cache?: CacheAdapter;
  /**
   * Optional database name for the IndexedDB cache. Default: "CcPlatformSdkCache"
   * Use a unique name per app to avoid cache collisions (e.g., "MusicCatalogCache")
   */
  dbName?: string;
  /**
   * Optional refresh handler. Called on a 401 for the bearer the SDK still
   * holds, should return fresh tokens. `context.rejectedAccessToken` is the
   * bearer the server rejected.
   */
  onRefreshTokens?: (context: RefreshContext) => Promise<AuthTokens>;
  /**
   * Called when refresh fails.
   */
  onUnauthorized?: () => Promise<void> | void;
  /**
   * Enable SDK debug logging. If not specified, checks environment variables:
   * - VITE_SDK_ENABLE_LOGGING (Vite/browser environments)
   * - SDK_ENABLE_LOGGING (Node.js environments)
   * Defaults to false if not set.
   */
  enableLogging?: boolean;
  /**
   * Enable MessagePack format for API responses.
   * MessagePack is a binary format that's ~15% smaller than JSON and faster to parse.
   * Requires server support (Accept: application/msgpack header).
   * Defaults to false (JSON responses).
   */
  useMsgpack?: boolean;
  /**
   * Optional fetch implementation override (e.g., for tests).
   * Defaults to the global fetch function.
   */
  fetchImpl?: typeof fetch;
  /**
   * When true, send credentials on auth/session endpoints so refresh can use an httpOnly cookie.
   * Keep this disabled for native apps and legacy bearer-only deployments.
   */
  useRefreshCookie?: boolean;
  /**
   * Name of the Web Locks API lock that serialises `/auth/refresh` across tabs
   * of the same origin. Default: `cc-refresh:<baseUrl>:<dbName>`, so SDK
   * instances for different API hosts (tenants) or different SessionManager
   * profiles in one origin don't block each other. Also prefixes the
   * `last-refresh-at` storage key. Ignored for locking when the lock is not
   * used (see `crossTabRefreshLock`).
   */
  refreshLockName?: string;
  /**
   * Whether `refreshToken()` takes the cross-tab Web Locks lock.
   * `'auto'` (default): only in a browser-like environment (`window` and
   * `document` exist, which includes Capacitor/WebViews) that has
   * `navigator.locks`. Node also ships `navigator.locks`, but there one
   * process-wide lock would serialise every user's refresh on an SSR server.
   * `true`: use `navigator.locks` whenever it exists. `false`: never lock.
   */
  crossTabRefreshLock?: boolean | "auto";
  /**
   * How long to wait for the cross-tab refresh lock before refreshing without
   * it, so a hung tab can't block the others. Default and floor: the
   * worst-case hold of one locked refresh plus 1 s, i.e.
   * 3 x `refreshRequestTimeoutMs` + max(1000, 800 + `refreshRetryDelayMs`) + 1000
   * (26200 ms with defaults). Smaller values are raised to that floor.
   */
  refreshLockTimeoutMs?: number;
  /**
   * Cookie mode only: delay before the single retry after a refresh answers
   * `invalid_grant` (another tab rotated the cookie). Default: 400 ms,
   * clamped to 0-5000; NaN falls back to 400.
   */
  refreshRetryDelayMs?: number;
  /**
   * Cookie mode only: whether the `invalid_grant` retry may go out with no
   * body `refresh_token`, letting the server use the refresh cookie. Default
   * `true`. `SessionManager` sets `false` on the SDKs it builds: its profiles
   * share one cookie jar, so a cookie-only retry could rotate another
   * profile's session. A retry with a stored refresh token of this user still runs.
   */
  cookieOnlyRefreshRetry?: boolean;
  /**
   * Abort a `/auth/refresh` request after this many ms. A timed-out refresh is
   * transient (returns `null`, no sign-out) and releases the cross-tab lock.
   * Default: 8000 ms. 0, negative or NaN fall back to the default; capped at
   * 600000 ms.
   */
  refreshRequestTimeoutMs?: number;
}

/**
 * CC Platform SDK - The main entry point for interacting with the CC Platform API.
 *
 * This SDK provides a cache-aware, type-safe interface to the CC Platform API.
 * It uses IndexedDB (via Dexie) for offline caching and TanStack Query patterns
 * for efficient data fetching.
 *
 * ## Features
 *
 * - **Authentication**: Multiple auth methods (email/password, OAuth, magic link)
 * - **Feeds**: Fetch trending, following, discover, and genre-based feeds
 * - **Posts**: Create, update, delete, and interact with posts
 * - **Users**: Profile management, follow/block/mute relationships
 * - **Playlists**: Create and manage user playlists
 * - **Search**: Search posts, users, hashtags, and audio
 * - **Offline Caching**: All data cached in IndexedDB for offline access
 *
 * @example
 * ```typescript
 * import { CcPlatformSdk, HybridTokenProvider } from '@cc-consulting-nv/ccsdk';
 *
 * // Create SDK instance
 * const sdk = new CcPlatformSdk({
 *   baseUrl: 'https://api.example.com',
 *   tokenProvider: new HybridTokenProvider(localStorage),
 * });
 *
 * // Login
 * await sdk.login('user@example.com', 'password');
 *
 * // Fetch feed
 * const feed = await sdk.fetchTrendingFeed();
 *
 * // Get user profile
 * const { data: profile } = await sdk.getUserProfile('johndoe');
 * ```
 */
export class CcPlatformSdk {
  /** SDK version for cache busting - v2 adds requestAuthCode */
  static readonly SDK_VERSION = "1.9.3";
  private readonly tokens: TokenProvider;
  private readonly sessionStore?: SessionStore;
  private readonly cachePromise: Promise<CacheAdapter>;
  private readonly client: HttpClient;
  private readonly refreshCoordinator = new RefreshCoordinator();
  private readonly postBatchDelay = 100;
  private postBatchQueue: Set<Ulid> = new Set();
  private postPendingResolvers: Map<
    Ulid,
    Array<{ resolve: (post: Post) => void; reject: (err: unknown) => void }>
  > = new Map();
  private postBatchTimer: ReturnType<typeof setTimeout> | null = null;

  // User profile batching - debounce and batch up to 20 ULIDs
  private readonly userBatchDelay = 50;
  private readonly userBatchMaxSize = 20;
  private userBatchQueue: Map<Ulid, string | number | undefined> = new Map(); // userId -> hintUpdatedAt
  private userPendingResolvers: Map<
    Ulid,
    Array<{ resolve: (user: UserProfile | null) => void; reject: (err: unknown) => void }>
  > = new Map();
  private userBatchTimer: number | null = null;

  // Per-id refresh dedupe so background SWR refreshes don't pile up.
  // Users use a Set (the underlying queueUserFetch already de-dupes by Map key,
  // so the Set just suppresses repeat scheduling). Groups have no batching layer
  // and use a Promise map so concurrent callers reuse the same in-flight GET.
  private userRefreshInFlight: Set<Ulid> = new Set();
  private groupRefreshInFlight: Map<Ulid, Promise<Group>> = new Map();

  // Negative cache: short tombstone for entities the API returned 404 for.
  // Stops retry storms on deleted/banned profiles or removed groups. Value
  // is the epoch ms when the tombstone expires (default 60s after the 404).
  // Cleared whenever a successful write happens for that id.
  private readonly negativeCacheTtlMs = 60 * 1000;
  private userNotFound: Map<Ulid, number> = new Map();
  private groupNotFound: Map<Ulid, number> = new Map();

  // Engagement fetching - debounced and single-flight
  private readonly engagementBatchDelay = 100;
  private engagementBatchQueue: Set<Ulid> = new Set();
  private engagementPendingResolvers: Array<{
    ulids: Ulid[];
    resolve: (data: Record<string, unknown>) => void;
    reject: (err: unknown) => void;
  }> = [];
  private engagementBatchTimer: ReturnType<typeof setTimeout> | null = null;
  private engagementInFlight: Promise<Record<string, unknown>> | null = null;

  // Notification counts - single-flight request deduplication
  private notificationCountsInFlight: Promise<{
    total_count: number;
    read_count: number;
    read_count_false: number;
    seen_count: number;
    seen_count_false: number;
  }> | null = null;

  // Session refresh - single-flight request deduplication
  private refreshSessionInFlight: Promise<AuthTokens | null> | null = null;

  // ready() memoization - the first restore/refresh attempt, run once.
  private readyPromise: Promise<void> | null = null;

  // Sign-out epoch - bumped at sign-out (local or broadcast from another
  // tab). In-flight token refreshes capture it at start and refuse to
  // persist tokens if it changed, so a refresh that resolves mid-logout
  // can't resurrect the cleared session. Note: app-supplied onRefreshTokens
  // callbacks that do their own fetch instead of routing through
  // sdk.refreshToken() bypass this guard entirely.
  private signOutEpoch = 0;

  // True from the start of a local sign-out until its cache wipe finished.
  // Blocks token refreshes from starting and cache unfencing from firing
  // during the wipe (a 401 on the logout request itself can otherwise spawn
  // a refresh that re-persists tokens and lifts the fence mid-wipe).
  private signOutInProgress = false;

  // Latched when ANOTHER tab signs out. A refresh that starts after the
  // broadcast captures the post-bump epoch (passing the epoch guard), and
  // in cookie-refresh mode could mint fresh tokens before the originating
  // tab's server-side revocation lands. Cleared only by an explicit new
  // session installed through updateSession() (login/setSession) — NOT by
  // restoreSession(), which could be re-loading the stale store.
  private remoteSignedOut = false;
  /**
   * A `/auth/refresh` POST timed out, so the server may have rotated the
   * refresh token we sent and we never saw the new pair. The next
   * `invalid_grant` gets one transient pass, honoured only within
   * `refreshTimings.timeoutGraceMs` of the timeout. Epoch ms, 0 when unset.
   * Mirrored (as a timestamp, never a token) under `refreshTimeoutAtKey` so
   * other tabs get the same pass. Cleared whenever a session is installed or
   * cleared (updateSession), so sign-out and new sign-ins drop it.
   */
  private refreshTimedOutAt = 0;

  // Cross-tab sign-out propagation. Tabs share IndexedDB + localStorage, so
  // a sign-out in one tab must fence the others before their in-flight
  // requests write the old user's data back into the shared cache.
  private sessionChannel: BroadcastChannel | null = null;

  // Acting context for delegated user access
  private actingContext: ActingContext | null = null;

  // Storage key for the persisted acting context. Namespaced by dbName so that
  // sibling instances (one per profile, under SessionManager) never read or
  // clobber each other's acting context.
  private readonly actingContextKey: string;

  // Synchronous key-value storage backing token persistence and actingContext.
  // Never undefined: falls back to a no-op store where no platform storage exists.
  private readonly storage: StorageLike;

  // Logging state - check option first, then environment variable
  private readonly enableLogging: boolean;
  private readonly useRefreshCookie: boolean;
  private readonly refreshLockName: string;
  private readonly refreshTimings: ReturnType<typeof resolveRefreshTimings>;

  constructor(private readonly options: CcPlatformSdkOptions) {
    // Determine logging state: explicit option > environment variable > false
    this.enableLogging = options.enableLogging !== undefined 
      ? options.enableLogging 
      : isLoggingEnabled();
    // Injected storage > localStorage > no-op. Resolved once and shared by the
    // default token provider and actingContext persistence, so a React Native
    // consumer passing `storage` gets both without a second option.
    this.storage = options.storage ?? (
      typeof localStorage !== "undefined" ? localStorage : {
        getItem: () => null,
        setItem: () => { },
        removeItem: () => { },
      }
    );
    // Use HybridTokenProvider by default (access token in memory, refresh token in storage)
    // This is more secure as access tokens are cleared on page refresh
    this.tokens = options.tokenProvider ?? new HybridTokenProvider(
      this.storage,
      options.tokens,
    );
    this.sessionStore = options.sessionStore;
    this.useRefreshCookie = options.useRefreshCookie === true;
    this.refreshLockName =
      options.refreshLockName ?? `cc-refresh:${options.baseUrl.replace(/\/$/, "")}:${options.dbName ?? DEFAULT_DB_NAME}`;
    this.refreshTimings = resolveRefreshTimings(options);
    this.cachePromise = options.cache ? Promise.resolve(options.cache) : createCache(undefined, options.dbName);
    this.actingContextKey = `actingContext:${options.dbName ?? DEFAULT_DB_NAME}`;

    const clientOptions: HttpClientOptions = {
      baseUrl: options.baseUrl.replace(/\/$/, ""),
      fetchImpl: options.fetchImpl,
      getAuthTokens: () => this.tokens.getTokens(),
      // isActing() drops an expired context, so its dead token is never sent.
      getActingContext: () => (this.isActing() ? this.actingContext : null),
      onRefreshTokens: options.onRefreshTokens
        ? (context) => this.refreshCoordinator.run(() => options.onRefreshTokens!(context))
        : undefined,
      onUnauthorized: options.onUnauthorized,
      onActingContextRejected: () => this.clearActingContext(),
      useMsgpack: options.useMsgpack,
    };

    this.client = new HttpClient(clientOptions);

    if (typeof BroadcastChannel !== "undefined") {
      this.sessionChannel = new BroadcastChannel(
        `cc-platform-sdk:session:${options.dbName ?? DEFAULT_DB_NAME}`,
      );
      this.sessionChannel.onmessage = (event: MessageEvent) => {
        if ((event?.data as { type?: string } | undefined)?.type === "signout") {
          this.onRemoteSignOut();
        }
      };
      // Don't keep a Node process alive just for the channel. No-op in browsers.
      const ch = this.sessionChannel as unknown as { unref?: () => void };
      if (typeof ch.unref === "function") ch.unref();
    }
  }

  /**
   * Another tab signed out. Drop this tab's tokens (in-memory AND persisted —
   * with a per-tab sessionStore the originating tab can't reach this tab's
   * store, and restoreSession() would otherwise resurrect the signed-out
   * session) and fence cache writes so in-flight requests can't repopulate
   * the shared IndexedDB. The originating tab owns the IndexedDB wipe.
   */
  private onRemoteSignOut(): void {
    this.signOutEpoch += 1;
    this.remoteSignedOut = true;
    this.setActingContext(null);
    void this.updateSession(null).catch(() => {
      /* store unavailable - in-memory tokens were already cleared (setTokens
         runs synchronously before the persist inside updateSession) */
    });
    void this.cachePromise.then((cache) => cache.fenceWrites()).catch(() => {
      /* cache unavailable - nothing to fence */
    });
  }

  /**
   * Begin a sign-out epoch: invalidate in-flight token refreshes, fence
   * cache writes, broadcast the sign-out to other tabs, and give an
   * in-flight refresh a bounded window to settle before clearSession() runs.
   *
   * Every await is time-capped — a wedged IndexedDB open or a black-holed
   * refresh request must not be able to hang sign-out. Stragglers that
   * outlive the cap are defused by the epoch / signOutInProgress guards in
   * performRefreshToken() and updateSession().
   */
  private async beginSignOut(): Promise<void> {
    this.signOutEpoch += 1;
    this.signOutInProgress = true;
    // Delegated-access material is session-scoped: wipe it (and its
    // localStorage copy) with the session, or the next login would silently
    // send the previous session's X-Acting-Context headers.
    this.setActingContext(null);
    try {
      this.sessionChannel?.postMessage({ type: "signout" });
    } catch {
      /* channel closed - nothing to broadcast */
    }
    const timeout = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    try {
      await Promise.race([
        this.cachePromise.then((cache) => cache.fenceWrites()),
        timeout(1000),
      ]);
    } catch {
      /* cache unavailable - nothing to fence */
    }
    if (this.refreshSessionInFlight) {
      try {
        await Promise.race([this.refreshSessionInFlight, timeout(2000)]);
      } catch {
        /* settle only - outcome is irrelevant once the epoch advanced */
      }
      // Drop the slot even if the refresh is still pending: a black-holed
      // refresh kept here would be handed to the NEXT session's first
      // refreshToken() call, eventually resolve null (epoch guard), and get
      // misread as a hard auth failure for the fresh session.
      this.refreshSessionInFlight = null;
    }
  }

  /**
   * Await a sign-out step with a time cap. A wedged session store or
   * IndexedDB must not be able to hang sign-out forever — most importantly,
   * it must not keep `signOutInProgress` latched, which would silently break
   * every future login in this tab. Rejections propagate (callers need to
   * know a wipe failed); a capped-but-still-pending op is logged and its
   * eventual rejection is swallowed.
   */
  private async awaitCapped(op: Promise<unknown>, label: string, ms: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finished = await Promise.race([
      op.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
      }),
    ]).finally(() => clearTimeout(timer));
    if (!finished) {
      void op.catch(() => {
        /* already reported as capped */
      });
      // eslint-disable-next-line no-console
      console.warn(`[CcPlatformSdk] ${label} still pending after ${ms}ms - continuing sign-out`);
    }
  }

  /**
   * Conditional logging helper. Only logs if logging is enabled.
   */
  private log(...args: unknown[]): void {
    if (this.enableLogging) {
      console.log(...args);
    }
  }

  setTokens(tokens: AuthTokens | null): void {
    this.tokens.setTokens(tokens);

    // Any path that installs a usable session lifts the cache write fence —
    // login, setSession(), restoreSession(), or a direct setTokens() call.
    // Epoch-guarded so an unfence scheduled just before a sign-out can never
    // fire after that sign-out's fence went up.
    if (this.hasAuthTokens(tokens)) {
      this.client.resetAuthLatch();
      const epochAtSet = this.signOutEpoch;
      void this.cachePromise
        .then((cache) => {
          // Re-verify at run time: the epoch must not have moved, no wipe may
          // be in progress, and a session must still actually exist (an
          // updateSession undo may have cleared it between scheduling and now).
          if (
            this.signOutEpoch === epochAtSet &&
            !this.signOutInProgress &&
            this.hasAuthTokens(this.tokens.getTokens())
          ) {
            cache.unfenceWrites();
          }
        })
        .catch(() => {
          /* cache unavailable - nothing to unfence */
        });
    }
  }

  /**
   * Release resources held by this SDK instance: the cross-tab session
   * channel and the cache's background trim timer. Call when replacing or
   * discarding an instance (HMR, React StrictMode double-mounts, tests,
   * multi-instance apps) — otherwise the channel's message handler keeps the
   * instance alive and reacting to sign-out broadcasts for the page lifetime.
   */
  async dispose(): Promise<void> {
    if (this.sessionChannel) {
      this.sessionChannel.onmessage = null;
      try {
        this.sessionChannel.close();
      } catch {
        /* already closed */
      }
      this.sessionChannel = null;
    }
    if (this.postBatchTimer !== null) {
      clearTimeout(this.postBatchTimer);
      this.postBatchTimer = null;
    }
    if (this.userBatchTimer !== null) {
      clearTimeout(this.userBatchTimer);
      this.userBatchTimer = null;
    }
    if (this.engagementBatchTimer !== null) {
      clearTimeout(this.engagementBatchTimer);
      this.engagementBatchTimer = null;
    }
    // Only stop the trim schedule on a cache this instance created — an
    // injected options.cache may be shared with other live SDK instances.
    if (!this.options.cache) {
      try {
        (await this.cachePromise).stopTrimSchedule();
      } catch {
        /* cache unavailable - no timer to stop */
      }
    }
  }

  /**
   * Force-reopen the underlying IndexedDB cache connection.
   *
   * iOS Safari/WKWebView occasionally drops IndexedDB connections under memory
   * pressure or when the app is backgrounded. The cache layer auto-recovers on
   * the next read, but callers can invoke this proactively (e.g. on a
   * `visibilitychange` -> visible event) to avoid the first post-resume read
   * surfacing an error.
   *
   * Safe to call repeatedly; no-op when the connection is healthy.
   */
  async reopenCache(): Promise<void> {
    try {
      const cache = await this.cachePromise;
      await cache.reopen();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn("[CcPlatformSdk] reopenCache failed:", err);
    }
  }

  private hasAuthTokens(tokens: AuthTokens | null | undefined): tokens is AuthTokens {
    return Boolean(tokens?.accessToken || tokens?.refreshToken);
  }

  private async persistSession(tokens: AuthTokens | null): Promise<void> {
    if (!this.sessionStore) return;

    if (this.hasAuthTokens(tokens)) {
      await this.sessionStore.saveTokens(tokens);
      return;
    }

    await this.sessionStore.clearTokens();
  }

  private async updateSession(tokens: AuthTokens | null): Promise<void> {
    const epochAtStart = this.signOutEpoch;
    const normalizedTokens = this.hasAuthTokens(tokens) ? tokens : null;
    // A new, refreshed, adopted or cleared session: any earlier timeout's
    // grace belonged to the session being replaced.
    this.setRefreshTimeoutMarker(false);

    // Keep the refresh token in memory + sessionStore even when an httpOnly
    // refresh cookie is in use. Multi-tenant API hosts (e.g. customer-owned
    // parent domains) now refuse the cookie-only refresh path for cross-tenant
    // safety, so the SDK must be able to send `refresh_token` in the body on
    // reload. The companion sessionStore decides where (or whether) to persist.
    // Cache unfencing rides on setTokens() (epoch-guarded there).
    this.setTokens(normalizedTokens);
    await this.persistSession(normalizedTokens);

    // A sign-out that began while persistSession was in flight owns the final
    // state — undo this persist so the cleared session stays cleared, and
    // throw so callers (login flows) fail loudly instead of returning tokens
    // that were just discarded. Epoch-only on purpose: a stuck
    // signOutInProgress flag must not be able to silently undo future logins.
    if (normalizedTokens && this.signOutEpoch !== epochAtStart) {
      this.setTokens(null);
      await this.persistSession(null);
      throw new Error(
        "Session update discarded: a sign-out began while it was being persisted",
      );
    }

    // This instance has a confirmed fresh session - lift the remote sign-out
    // latch so token refreshes may run again.
    if (normalizedTokens) {
      this.remoteSignedOut = false;
    }
  }

  /**
   * Set the in-memory session and persist it via the configured session store.
   */
  async setSession(tokens: AuthTokens | null): Promise<void> {
    await this.updateSession(tokens);
  }

  /**
   * Restore any previously persisted session into the active token provider.
   *
   * If the restored access token is not live (expired, missing, or missing
   * `expiresAt`), this refreshes so the resolved token is a usable bearer —
   * not merely a stored refresh token. Covers cookie-mode reloads that persist
   * only a refresh token. Refresh is skipped when there is nothing to refresh
   * with (no refresh token / cookie).
   */
  async restoreSession(): Promise<AuthTokens | null> {
    const restored = await this.restoreStoredSession();
    if (!restored) {
      return null;
    }

    // Refresh when there is no provably live access token:
    // - expired access (expiresAt in the past)
    // - refresh-only store (no accessToken after cookie-mode reload)
    // - unknown expiry (missing expiresAt → isAccessTokenValid is false)
    // refreshToken() reuses refreshSessionInFlight and calls
    // restoreStoredSession() (NOT this method) internally, so no loop.
    const canRefresh = Boolean(restored.refreshToken || this.useRefreshCookie);
    if (canRefresh && !this.isTokenValid(restored)) {
      const refreshed = await this.refreshToken();
      if (refreshed) return refreshed;
    }

    return restored;
  }

  /**
   * Raw restore: load persisted tokens into the in-memory provider without any
   * expiry-driven refresh. The refresh path calls this to avoid re-entering
   * restoreSession()'s refresh logic.
   */
  private async restoreStoredSession(): Promise<AuthTokens | null> {
    const currentTokens = this.getTokens();
    if (!this.sessionStore) {
      return this.hasAuthTokens(currentTokens) ? currentTokens : null;
    }

    const storedTokens = await this.sessionStore.loadTokens();
    if (this.hasAuthTokens(storedTokens)) {
      const resolved = this.mergeStoredSession(currentTokens, storedTokens);
      const tokensChanged =
        !this.hasAuthTokens(currentTokens) ||
        currentTokens.accessToken !== resolved.accessToken ||
        currentTokens.refreshToken !== resolved.refreshToken ||
        currentTokens.expiresAt !== resolved.expiresAt;

      if (tokensChanged) {
        this.setTokens(resolved);
      }
      return resolved;
    }

    if (this.hasAuthTokens(currentTokens)) {
      return currentTokens;
    }

    return null;
  }

  /**
   * Reconcile a stored snapshot against what is already in memory.
   *
   * A refresh-only store must not destroy a live in-memory access token. Hosts
   * that keep the bearer out of persistent storage — refresh-cookie mode, or a
   * deliberate "persist refresh only" policy — produce a snapshot with no
   * `accessToken` by design, not because the session ended. Overwriting memory
   * with it forced a network refresh on every restore, and left no bearer at
   * all whenever that refresh could not run. Under {@link SessionManager} that
   * is how switching to a background profile produced a session with no token
   * and a failing `/me`.
   *
   * A stored access token still wins: another tab may have refreshed and
   * persisted a newer one. The stored refresh token also wins, since it may
   * have been rotated after the in-memory copy was taken.
   */
  private mergeStoredSession(current: AuthTokens | null, stored: AuthTokens): AuthTokens {
    if (stored.accessToken) return stored;
    if (!current?.accessToken) return stored;

    return {
      accessToken: current.accessToken,
      expiresAt: current.expiresAt,
      refreshToken: stored.refreshToken ?? current.refreshToken,
    };
  }

  /**
   * Resolves after the first restore/refresh attempt settles (token populated,
   * or guest confirmed). Safe to await before firing authenticated requests on
   * app load. Idempotent — returns the same settled promise on later calls and
   * never rejects (a failed restore just resolves to a guest state).
   *
   * @example
   * ```typescript
   * await sdk.ready();
   * // in-memory bearer is now populated (or the user is definitively a guest)
   * ```
   */
  ready(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = this.restoreSession().then(
        () => undefined,
        () => undefined,
      );
    }
    return this.readyPromise;
  }

  /**
   * Resolve a usable bearer for this session, restoring and refreshing if needed.
   *
   * Unlike {@link ready}, this is **not** memoized — it re-evaluates on every
   * call. `ready()` answers "has the first restore settled?" once and forever,
   * so a session that settled as a guest, or whose bearer was cleared while it
   * sat idle, can never be revived by awaiting it again. Use this when a session
   * must be live *now*: {@link SessionManager} calls it when a background
   * profile becomes active again.
   *
   * A token whose expiry is unknown counts as not live and triggers a refresh,
   * matching {@link restoreSession}. If the refresh is rejected outright (4xx)
   * the session is cleared and this returns `null`.
   *
   * @returns Live tokens including an `accessToken`, or `null` if none could be
   *   established — the caller should treat that as needing re-authentication.
   *
   * @example
   * ```typescript
   * const tokens = await sdk.ensureLiveSession();
   * if (!tokens) redirectToLogin();
   * ```
   */
  async ensureLiveSession(): Promise<AuthTokens | null> {
    if (this.isAccessTokenValid()) {
      return this.getTokens();
    }

    await this.restoreSession();

    // restoreSession() falls through to the stored tokens when a refresh fails
    // transiently, so presence alone does not mean the bearer is usable.
    const tokens = this.getTokens();
    return tokens?.accessToken && this.isAccessTokenValid() ? tokens : null;
  }

  /**
   * Clear the active session and remove any persisted tokens.
   */
  async clearSession(): Promise<void> {
    await this.updateSession(null);
  }

  getTokens(): AuthTokens | null {
    return this.tokens.getTokens();
  }

  /**
   * Whether a token is present. This is a **presence** check only — an expired
   * access token still reads as authenticated. For a validity check that
   * respects `expiresAt`, use {@link isAccessTokenValid}.
   */
  isAuthenticated(): boolean {
    const tokens = this.tokens.getTokens();
    return Boolean(tokens?.accessToken);
  }

  /**
   * True if there is an access token AND it has not passed its `expiresAt`.
   *
   * Missing `expiresAt` is treated as "unknown → not provably valid" and
   * returns false, so callers refresh rather than trust an unverifiable token.
   *
   * @param skewMs - Clock-skew buffer; a token expiring within this window
   *   counts as already expired (default 30s).
   */
  isAccessTokenValid(skewMs = 30_000): boolean {
    return this.isTokenValid(this.tokens.getTokens(), skewMs);
  }

  /**
   * Expiry check for a specific token object (not the in-memory provider).
   * Missing token/`expiresAt`/NaN date → false from both valid and expired:
   * the "unknown" state, so neither helper falsely asserts liveness or death.
   */
  private isTokenValid(tokens: AuthTokens | null, skewMs = 30_000): boolean {
    if (!tokens?.accessToken || !tokens.expiresAt) return false;
    const expiresAt = new Date(tokens.expiresAt).getTime();
    if (Number.isNaN(expiresAt)) return false;
    return Date.now() + skewMs < expiresAt;
  }

  private isTokenExpired(tokens: AuthTokens | null, skewMs = 30_000): boolean {
    if (!tokens?.accessToken || !tokens.expiresAt) return false;
    const expiresAt = new Date(tokens.expiresAt).getTime();
    if (Number.isNaN(expiresAt)) return false;
    return Date.now() + skewMs >= expiresAt;
  }

  /**
   * True if a token exists but its `expiresAt` is in the past (needs refresh).
   * Returns false when there is no token, or when expiry is unknown.
   *
   * @param skewMs - Clock-skew buffer; a token expiring within this window
   *   counts as already expired (default 30s).
   */
  isAccessTokenExpired(skewMs = 30_000): boolean {
    return this.isTokenExpired(this.tokens.getTokens(), skewMs);
  }

  /**
   * Set the acting context for delegated user access.
   * All subsequent API requests will include acting context headers.
   */
  setActingContext(context: ActingContext | null): void {
    this.actingContext = context;

    // Persist so it survives page reloads / app restarts
    if (context) {
      this.storage.setItem(this.actingContextKey, JSON.stringify(context));
    } else {
      this.storage.removeItem(this.actingContextKey);
    }
  }

  /**
   * Get the current acting context.
   */
  getActingContext(): ActingContext | null {
    // Return in-memory value if available
    if (this.actingContext) {
      return this.actingContext;
    }

    // Try to load from storage if not in memory
    const stored = this.storage.getItem(this.actingContextKey);
    if (stored) {
      try {
        this.actingContext = JSON.parse(stored);
        return this.actingContext;
      } catch {
        // Invalid JSON, clear it
        this.storage.removeItem(this.actingContextKey);
      }
    }

    return null;
  }

  /**
   * Clear the acting context.
   */
  clearActingContext(): void {
    this.actingContext = null;

    // Remove from storage
    this.storage.removeItem(this.actingContextKey);
  }

  /**
   * Check if currently acting as another user.
   */
  isActing(): boolean {
    if (!this.actingContext) return false;

    // Check if token has expired
    const expiresAt = new Date(this.actingContext.expiresAt).getTime();
    if (Date.now() >= expiresAt) {
      // Token expired, clear it
      this.clearActingContext();
      return false;
    }

    return true;
  }

  // ---------------------------------------------------------------------------
  // Authentication
  // ---------------------------------------------------------------------------

  /**
   * Get the current authenticated user's profile
   * Returns null immediately if no auth token is set (avoids unnecessary API call)
   */
  async getCurrentUser(): Promise<CurrentUser | null> {
    // Check if we have tokens before making the API call
    const tokens = this.tokens.getTokens();
    if (!tokens?.accessToken) {
      return null;
    }

    try {
      const response = await this.client.get<ApiEnvelope<UserProfile>>("/v1/users/me");
      const profile = this.unwrap<UserProfile>(response);
      if (!profile) return null;

      // CRITICAL: Use JSON serialization to ensure we have a plain object without any methods
      const raw = JSON.parse(JSON.stringify(profile)) as Record<string, unknown>;
      // Normalize field names (username, followersCount, etc.) for consistent SDK interface
      const plainProfile = this.normalizeUserProfile(raw) as UserProfile & Record<string, unknown>;

      // Extract badges array from profile (API may return strings or objects with 'name')
      const rawBadges = (plainProfile as Record<string, unknown>).badges;
      const badges: string[] = [];
      if (Array.isArray(rawBadges)) {
        for (const badge of rawBadges) {
          if (typeof badge === "string") {
            badges.push(badge);
          } else if (badge && typeof badge === "object" && "name" in badge) {
            badges.push((badge as { name: string }).name);
          }
        }
      }

      // Extract roles from API (for role-based UI gating)
      const rawRoles = (plainProfile as Record<string, unknown>).roles;
      const roles: string[] = Array.isArray(rawRoles)
        ? rawRoles.filter((r): r is string => typeof r === "string")
        : [];

      // Create enhanced user with badges and roles (no methods - use utility functions instead)
      const currentUser: CurrentUser = {
        ...plainProfile,
        badges,
        roles,
      };

      return currentUser;
    } catch {
      return null;
    }
  }

  /**
   * Update the current user's profile
   * Supports both Promise and callback patterns
   * When callback is provided, the PATCH request fires and returns immediately (non-blocking)
   * The read-after-write hook is called when the response arrives
   */
  async updateCurrentUser(
    payload: Partial<{
      displayName: string;
      username: string;
      bio: string;
      avatarUrl: string;
      website: string;
      background: string;
      accountSetup: boolean;
      acceptTermsOfService: boolean;
      birthday: string;
    }>,
    callback?: (error: Error | null, profile: UserProfile | null) => void
  ): Promise<UserProfile> {
    // Read-after-write hook: Fetch updated profile after write completes
    const readAfterWrite = async (response: ApiEnvelope<UserProfile>): Promise<UserProfile> => {
      const cache = await this.cachePromise;
      
      // If the API returns the updated user data, use it
      if (response.data) {
        // CRITICAL: Use JSON serialization to ensure we have a plain object without any methods
        // This strips functions, symbols, and other non-serializable values
        const rawData = JSON.parse(JSON.stringify(response.data)) as Record<string, unknown>;
        const normalized = this.normalizeUserProfile(rawData);
        await cache.setUser(normalized.ulid, normalized);
        return normalized;
      }

      // Fallback: The API returns 202 Accepted without user data, so fetch fresh profile
      let updatedProfile: UserProfile | null = null;

      if (this.actingContext) {
        // When acting, fetch the managed user's profile directly by ULID
        this.log('📡 SDK: Fetching managed user profile after update:', this.actingContext.managedUserUlid);
        const result = await this.getUserProfileById(this.actingContext.managedUserUlid);
        if (result.data) {
          // Use JSON serialization to ensure plain object
          updatedProfile = JSON.parse(JSON.stringify(result.data)) as UserProfile;
        }
      } else {
        // When not acting, fetch current user from API directly
        // NEVER use getCurrentUser() here as it returns CurrentUser with badges (but no methods now)
        const apiResponse = await this.client.get<ApiEnvelope<UserProfile>>("/v1/users/me");
        const unwrapped = this.unwrap<UserProfile>(apiResponse);
        if (unwrapped) {
          // Use JSON serialization to ensure plain object without any attached methods
          updatedProfile = JSON.parse(JSON.stringify(unwrapped)) as UserProfile;
        }
      }

      if (!updatedProfile) {
        throw new Error("Failed to fetch updated profile");
      }

      // Normalize and cache the profile
      const normalized = this.normalizeUserProfile(updatedProfile as unknown as Record<string, unknown>);
      await cache.setUser(normalized.ulid, normalized);

      return normalized;
    };

    // If callback provided, use non-blocking callback pattern
    if (callback) {
      // Use queueMicrotask to defer to the next microtask queue, ensuring truly non-blocking execution
      // This ensures the function returns immediately before any network I/O begins
      queueMicrotask(() => {
        this.client.patch<ApiEnvelope<UserProfile>>("/v1/users/me", {
          body: payload,
        })
          .then((response) => {
            // Read-after-write hook called when response arrives
            return readAfterWrite(response);
          })
          .then((profile) => {
            callback(null, profile);
          })
          .catch((error) => {
            console.error("SDK: Error in updateCurrentUser:", error);
            callback(error instanceof Error ? error : new Error(String(error)), null);
          });
      });
      
      // Return immediately without waiting for the request
      // The callback will be invoked when the response arrives
      return Promise.resolve({} as UserProfile);
    }

    // Otherwise, use blocking Promise pattern (for backwards compatibility)
    try {
      const response = await this.client.patch<ApiEnvelope<UserProfile>>("/v1/users/me", {
        body: payload,
      });
      return await readAfterWrite(response);
    } catch (error) {
      throw error;
    }
  }

  /**
   * Request an email change. A 6-digit verification code will be sent to the new email.
   *
   * @category User Profile
   */
  async requestEmailChange(newEmail: string): Promise<void> {
    await this.client.post<ApiEnvelope<unknown>>("/v1/users/me/email/request-change", {
      body: { email: newEmail },
    });
  }

  /**
   * Confirm an email change with the 6-digit verification code sent to the new email.
   * Returns the updated user profile.
   *
   * @category User Profile
   */
  async confirmEmailChange(code: string): Promise<UserProfile> {
    const response = await this.client.post<ApiEnvelope<UserProfile>>("/v1/users/me/email/confirm-change", {
      body: { code },
    });
    const profile = this.unwrap<UserProfile>(response);
    if (!profile) {
      throw new Error("Failed to confirm email change");
    }
    return profile;
  }

  /**
   * Check if a username is available
   * Returns true if available, false if taken
   */
  async checkUsernameAvailability(username: string): Promise<boolean> {
    try {
      await this.client.post<{ message: string }>("/v1/users/me/checkUsername", {
        body: { username },
      });
      return true; // 200 = available
    } catch (err: unknown) {
      const error = err as { status?: number };
      if (error.status === 403) {
        return false; // 403 = unavailable
      }
      throw err; // Other errors should propagate
    }
  }

  /**
   * Login with email and password.
   *
   * @param email - User's email address
   * @param password - User's password
   * @returns Authentication tokens (access and refresh)
   *
   * @example
   * ```typescript
   * const tokens = await sdk.login('user@example.com', 'password123');
   * console.log('Logged in, access token:', tokens.accessToken);
   * ```
   *
   * @category Authentication
   */
  async login(email: string, password: string): Promise<AuthTokens> {
    const response = await this.client.post<ApiEnvelope<AuthTokens>>("/v1/auth/login", {
      body: { email, password },
      credentials: this.useRefreshCookie ? "include" : undefined,
    });
    const tokens = this.extractAuthTokens(response, "/v1/auth/login");
    await this.updateSession(tokens);
    return tokens;
  }

  /**
   * Login with OAuth authorization code (social login callback).
   *
   * @param provider - OAuth provider name (e.g., 'google', 'apple')
   * @param code - Authorization code from OAuth callback
   * @param redirectUri - The redirect URI used in the OAuth flow
   * @param extraData - Additional data for specific providers (e.g., Apple id_token)
   * @returns Authentication tokens
   *
   * @example
   * ```typescript
   * // Google OAuth callback
   * const tokens = await sdk.loginWithOAuth('google', authCode, redirectUri);
   *
   * // Apple OAuth with id_token
   * const tokens = await sdk.loginWithOAuth('apple', authCode, redirectUri, {
   *   id_token: appleIdToken,
   *   user: userInfo
   * });
   * ```
   *
   * @category Authentication
   */
  async loginWithOAuth(
    provider: string,
    code: string,
    redirectUri?: string,
    extraData?: { id_token?: string | null; user?: string | null },
  ): Promise<AuthTokens> {
    const body: Record<string, string | undefined> = { code };
    if (redirectUri) {
      body.redirect_uri = redirectUri;
    }
    // Add extra data for Apple OAuth (id_token and user info)
    if (extraData?.id_token) {
      body.id_token = extraData.id_token;
    }
    if (extraData?.user) {
      body.user = extraData.user;
    }
    const response = await this.client.post<Record<string, unknown>>(`/v1/auth/${provider}/callback`, {
      body,
      credentials: this.useRefreshCookie ? "include" : undefined,
    });
    const tokens = this.extractAuthTokens(response, `/v1/auth/${provider}/callback`);
    await this.updateSession(tokens);
    return tokens;
  }

  /**
   * Login with a magic link code (6-digit auth code).
   *
   * @param identifier - Email or phone number
   * @param authCode - 6-digit code (string or number, will be converted to integer)
   * @returns Authentication tokens
   *
   * @example
   * ```typescript
   * // Request magic link first
   * await sdk.requestMagicLink('user@example.com');
   *
   * // Then login with the code from email
   * const tokens = await sdk.loginWithMagicLink('user@example.com', '123456');
   * ```
   *
   * @category Authentication
   */
  async loginWithMagicLink(identifier: string, authCode: string | number): Promise<AuthTokens> {
    // API expects authCode as integer
    const response = await this.client.post<Record<string, unknown>>("/authCodeLogin", {
      body: { identifier, authCode: parseInt(String(authCode), 10) },
      credentials: this.useRefreshCookie ? "include" : undefined,
    });
    const tokens = this.extractAuthTokens(response, "/authCodeLogin");
    await this.updateSession(tokens);
    return tokens;
  }

  /**
   * Request a magic link (auth code) to be sent to an email address.
   *
   * @param email - Email address to send the auth code to
   * @param options - Optional referral and routing data
   *
   * @example
   * ```typescript
   * await sdk.requestMagicLink('user@example.com', { referralCode: 'REF123' });
   * // User receives email with 6-digit code
   * ```
   *
   * @category Authentication
   */
  async requestMagicLink(
    email: string,
    options?: {
      referralCode?: string;
      redirect?: string;
      platform?: string;
    },
  ): Promise<void> {
    const body: Record<string, unknown> = { email };

    if (options?.referralCode) {
      body.ref = options.referralCode;
    }
    if (options?.redirect) {
      body.redirect = options.redirect;
    }
    if (options?.platform) {
      body.platform = options.platform;
    }

    await this.client.post("/sendMagicLink", {
      body,
      skipAuth: true,
    });
  }

  /**
   * Request an auth code to be sent to an email address.
   * This is a simpler alternative to magic links that sends a 6-digit code.
   *
   * @param email - Email address to send the auth code to
   * @param options - Optional referral and routing data
   *
   * @example
   * ```typescript
   * await sdk.requestAuthCode('user@example.com');
   * // User receives email with 6-digit code
   * // Then call loginWithMagicLink() with the code
   * const tokens = await sdk.loginWithMagicLink('user@example.com', '123456');
   * ```
   *
   * @category Authentication
   */
  async requestAuthCode(
    email: string,
    options?: {
      referralCode?: string;
      redirect?: string;
      platform?: string;
    },
  ): Promise<void> {
    const body: Record<string, unknown> = { email };

    if (options?.referralCode) {
      body.ref = options.referralCode;
    }
    if (options?.redirect) {
      body.redirect = options.redirect;
    }
    if (options?.platform) {
      body.platform = options.platform;
    }

    await this.client.post("/sendAuthCode", {
      body,
      skipAuth: true,
    });
  }

  /**
   * Register a new user account.
   *
   * @param payload - Registration details
   * @param payload.email - User's email address
   * @param payload.password - User's password
   * @param payload.username - Unique username (handle)
   * @param payload.displayName - Optional display name
   * @returns Authentication tokens for the new account
   *
   * @example
   * ```typescript
   * const tokens = await sdk.register({
   *   email: 'user@example.com',
   *   password: 'securePassword123',
   *   username: 'newuser',
   *   displayName: 'New User'
   * });
   * ```
   *
   * @category Authentication
   */
  async register(payload: {
    email: string;
    password: string;
    username: string;
    displayName?: string;
  }): Promise<AuthTokens> {
    const response = await this.client.post<ApiEnvelope<AuthTokens>>("/v1/auth/register", {
      body: payload,
      credentials: this.useRefreshCookie ? "include" : undefined,
    });
    const tokens = this.extractAuthTokens(response, "/v1/auth/register");
    await this.updateSession(tokens);
    return tokens;
  }

  /**
   * Logout the current user and clear all tokens.
   *
   * Also clears the local cache to remove any cached user data.
   *
   * @example
   * ```typescript
   * await sdk.logout();
   * // User is now logged out, redirect to login page
   * ```
   *
   * @category Authentication
   */
  async logout(): Promise<void> {
    await this.beginSignOut();
    try {
      await this.client.post("/v1/auth/logout", {
        credentials: this.useRefreshCookie ? "include" : undefined,
      });
    } finally {
      await this.finishSignOut();
    }
  }

  /**
   * Shared sign-out wipe: clear the session, then ALWAYS attempt the cache
   * wipe (a rejecting session store must not leave the previous user's rows
   * readable), then ALWAYS release `signOutInProgress`. Each step is
   * time-capped so a wedged store/IndexedDB cannot latch the flag forever.
   * The first failure still propagates after all steps ran.
   */
  private async finishSignOut(): Promise<void> {
    try {
      await this.awaitCapped(this.clearSession(), "clearSession", 5000);
    } finally {
      try {
        await this.awaitCapped(this.clearCache(), "clearCache", 5000);
      } finally {
        this.signOutInProgress = false;
      }
    }
  }

  /**
   * Alias for logout() that emphasizes session ownership in the SDK.
   */
  async signOut(): Promise<void> {
    await this.logout();
  }

  /**
   * Delete the current user's account (soft delete).
   *
   * This permanently marks the account as deleted. The user will be logged out
   * and all tokens will be invalidated. This action cannot be undone by the user.
   *
   * @example
   * ```typescript
   * // Show confirmation dialog first
   * if (confirm('Are you sure you want to delete your account?')) {
   *   await sdk.deleteAccount();
   *   // Redirect to home page
   *   router.push('/');
   * }
   * ```
   *
   * @category Authentication
   */
  async deleteAccount(): Promise<void> {
    await this.client.delete("/v1/users/me", {
      credentials: this.useRefreshCookie ? "include" : undefined,
    });
    // beginSignOut deliberately runs only AFTER the DELETE succeeds (unlike
    // logout, which begins first): a failed deletion must leave this session
    // and every other tab untouched.
    await this.beginSignOut();
    await this.finishSignOut();
  }

  /**
   * Refresh the access token using the stored refresh token.
   *
   * @returns New authentication tokens, or null if refresh failed
   *
   * @example
   * ```typescript
   * const tokens = await sdk.refreshToken();
   * if (!tokens) {
   *   // Refresh failed, redirect to login
   *   router.push('/login');
   * }
   * ```
   *
   * @category Authentication
   */
  async refreshToken(): Promise<AuthTokens | null> {
    try {
      return await this.refreshTokenOrThrow();
    } catch (error) {
      // Preserve the historical contract: null on failure, definitive or not.
      // Callers that need the distinction use refreshTokenOrThrow(), which
      // carries the verdict on the error instead of in racy instance state.
      if (error instanceof AuthSessionExpiredError) return null;
      throw error;
    }
  }

  /**
   * Like {@link refreshToken}, but rejects with {@link AuthSessionExpiredError}
   * when the server definitively rejected the refresh token, and resolves to
   * `null` when the failure was transient (offline, 5xx, rate limited).
   *
   * Prefer this in refresh handlers: the verdict arrives *with* the result, so
   * there is no window in which a concurrent refresh can overwrite it.
   *
   * @category Authentication
   */
  async refreshTokenOrThrow(): Promise<AuthTokens | null> {
    if (this.refreshSessionInFlight) {
      return this.refreshSessionInFlight;
    }

    const inFlight = this.performRefreshToken();
    this.refreshSessionInFlight = inFlight;
    // A definitive rejection rejects this promise. Anything awaiting the
    // shared in-flight slot sees the same verdict; without this guard an
    // unhandled rejection surfaces if the slot outlives its only awaiter.
    inFlight.catch(() => {});

    try {
      return await inFlight;
    } finally {
      // Only clear our own slot — beginSignOut() may have already dropped it
      // and a newer post-sign-in refresh may own the slot by now.
      if (this.refreshSessionInFlight === inFlight) {
        this.refreshSessionInFlight = null;
      }
    }
  }

  private async performRefreshToken(): Promise<AuthTokens | null> {
    // Refuse to start during a sign-out wipe. Without this, a 401 on the
    // logout request itself spawns a refresh that captures the post-bump
    // epoch (passing the guard below), re-persists tokens, and unfences the
    // cache mid-wipe. Also keeps restoreSession() from re-installing
    // about-to-be-cleared tokens.
    // remoteSignedOut additionally blocks refreshes that START after another
    // tab's sign-out broadcast — those also capture the post-bump epoch and
    // (in cookie-refresh mode) could mint fresh tokens before the server-side
    // revocation lands. Lifted only by a new session via updateSession().
    if (this.signOutInProgress || this.remoteSignedOut) return null;

    // If a sign-out begins while this refresh is in flight, the epoch
    // advances and the refreshed tokens must be discarded, not persisted.
    const epochAtStart = this.signOutEpoch;
    const before = await this.restoreStoredSession();
    if (!before?.refreshToken && !this.useRefreshCookie) return null;

    return this.withRefreshLock(() => this.refreshUnderLock(before, epochAtStart));
  }

  /**
   * Run `fn` holding the cross-tab refresh lock (Web Locks API) when the
   * platform has one. Passport rotates refresh tokens, so two tabs refreshing
   * with the same token/cookie at once means one gets `invalid_grant`.
   * Serialising them makes the second tab send the already-rotated token.
   * Outside a browser-like environment (see `crossTabRefreshLock`), without
   * `navigator.locks`, or when the lock isn't granted within
   * `refreshTimings.lockWaitMs` (never less than one holder's worst-case
   * hold), `fn` runs unlocked (the pre-lock behaviour).
   */
  private async withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
    const mode = this.options.crossTabRefreshLock ?? "auto";
    const browserLike = typeof window !== "undefined" && typeof document !== "undefined";
    const locks = mode === true || (mode === "auto" && browserLike) ? globalThis.navigator?.locks : undefined;
    if (typeof locks?.request !== "function") return fn();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.refreshTimings.lockWaitMs);
    let acquired = false;
    try {
      return await locks.request(this.refreshLockName, { mode: "exclusive", signal: controller.signal }, () => {
        acquired = true;
        clearTimeout(timer);
        return fn();
      });
    } catch (error) {
      if (acquired) throw error;
      // Timed out waiting, or the lock manager refused (sandboxed iframe etc.).
      this.log("[refresh] cross-tab lock not acquired, refreshing without it", error);
      return fn();
    } finally {
      clearTimeout(timer);
    }
  }

  /** Key in `storage` (shared across tabs) for the non-secret "last successful refresh at" epoch ms. */
  private get lastRefreshAtKey(): string {
    return `${this.refreshLockName}:last-refresh-at`;
  }

  private lastRefreshAt(): number {
    try {
      return Number(this.storage.getItem(this.lastRefreshAtKey)) || 0;
    } catch {
      return 0;
    }
  }

  /** Key in `storage` for the non-secret "a refresh POST timed out at" epoch ms. */
  private get refreshTimeoutAtKey(): string {
    return `${this.refreshLockName}:refresh-timeout-at`;
  }

  private setRefreshTimeoutMarker(on: boolean): void {
    this.refreshTimedOutAt = on ? Date.now() : 0;
    try {
      if (on) this.storage.setItem(this.refreshTimeoutAtKey, String(this.refreshTimedOutAt));
      else this.storage.removeItem(this.refreshTimeoutAtKey);
    } catch {
      /* storage unavailable: the in-memory flag still covers this instance */
    }
  }

  private hasRefreshTimeoutMarker(): boolean {
    let at = this.refreshTimedOutAt;
    try {
      at = Math.max(at, Number(this.storage.getItem(this.refreshTimeoutAtKey)) || 0);
    } catch {
      /* storage unavailable: the in-memory timestamp still covers this instance */
    }
    return at > 0 && Date.now() - at <= this.refreshTimings.timeoutGraceMs;
  }

  private async refreshUnderLock(before: AuthTokens | null, epochAtStart: number): Promise<AuthTokens | null> {
    // Waiting on the lock can take up to the lock wait. A sign-out (and
    // maybe a new sign-in) in that window must not get a refresh POSTed with
    // the old cookie or the new session's refresh token, which would rotate it.
    const signedOut = () => this.signOutInProgress || this.remoteSignedOut || this.signOutEpoch !== epochAtStart;
    if (signedOut()) return null;

    // Re-read shared storage now that we hold the lock: another tab may have
    // rotated the refresh token while we waited. Its new refresh token is what
    // we send; and if it also left a live access token this tab can see
    // (storage providers / a sessionStore that persists bearers) whose JWT
    // `sub` matches ours, we're done. Without a decodable access token we
    // can't tell whose tokens they are, so we refresh over the network instead.
    // The re-read doesn't use `before` directly, but restoreStoredSession()
    // itself falls back to the in-memory tokens when a sessionStore comes back
    // empty. If another tab cleared the session that costs one POST with the
    // old refresh token, which the server rejects; it doesn't resurrect it.
    // A throwing store read is transient: null, never a sign-out.
    let currentTokens: AuthTokens | null;
    try {
      currentTokens = await this.restoreStoredSession();
    } catch (error) {
      this.log("[refresh] token store read failed", error);
      return null;
    }
    if (signedOut()) return null;
    if (!currentTokens?.refreshToken && !this.useRefreshCookie) return null;
    // Another tab signed in as someone else (without a sign-out) while we
    // waited. Their refresh token isn't ours to rotate, nor their pair to adopt.
    const startSub = tokenSubject(before?.accessToken);
    const storedSub = tokenSubject(currentTokens?.accessToken);
    if (startSub && storedSub && startSub !== storedSub) return null;
    // The user this refresh started for; responses are checked against it,
    // not against whatever the re-read returned.
    const expectedBearer = startSub ? before?.accessToken : currentTokens?.accessToken;
    const expectedSub = startSub ?? storedSub;
    if (
      before?.accessToken &&
      currentTokens?.refreshToken &&
      currentTokens.refreshToken !== before.refreshToken &&
      currentTokens.accessToken !== before.accessToken &&
      verifiedSameSubject(before.accessToken, currentTokens.accessToken) &&
      this.isTokenValid(currentTokens)
    ) {
      this.setRefreshTimeoutMarker(false);
      return currentTokens;
    }
    // Captured before any POST: a timeout during this refresh only buys the
    // *next* refresh a pass, never this one.
    const mayHaveRotated = this.hasRefreshTimeoutMarker();

    // POST /auth/refresh and install the result. Throws the request error;
    // returns null when a sign-out began meanwhile or the server answered
    // for another user.
    // The request is aborted after refreshRequestTimeoutMs, or sooner when the
    // hold budget runs out; the TimeoutError has no status, so it lands in the
    // transient (return null) path. The budget bounds how long this tab holds
    // the lock, which is what the lock wait is sized against.
    // ponytail: no runtime POST counter. The paths below send at most
    // MAX_REFRESH_POSTS (first try, one 5xx/ambiguous-401 retry, one
    // adopt-or-cookie retry); the budget is the backstop if that changes.
    const { requestTimeoutMs, retryDelayMs, holdBudgetMs } = this.refreshTimings;
    const deadline = Date.now() + holdBudgetMs;
    const timeoutError = (message: string) => {
      const err = new Error(message);
      err.name = "TimeoutError";
      return err;
    };
    // Body refresh tokens the server rejected as rotated/invalid. cc-api reads
    // the refresh cookie only when the body has no refresh_token, so resending
    // a rejected token would never reach a cookie another tab rotated.
    const rejectedRefreshTokens = new Set<string>();
    const isRotationRejection = (error: unknown): boolean => {
      const status = (error as { status?: unknown })?.status;
      const payload = (error as { payload?: unknown })?.payload as
        | { error?: unknown; reason?: unknown; retryable?: unknown }
        | undefined;
      return (
        (status === 400 || status === 401) &&
        (payload?.error === OAUTH_INVALID_GRANT ||
          payload?.reason === REFRESH_TOKEN_ROTATED ||
          payload?.retryable === true)
      );
    };
    const postRefresh = async (refreshBody: { refresh_token: string } | undefined): Promise<AuthTokens | null> => {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw timeoutError("/auth/refresh hold budget exhausted");
      }
      const timeoutMs = Math.min(requestTimeoutMs, remainingMs);
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Race as well as abort: a custom fetchImpl may ignore the signal.
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const err = timeoutError(`/auth/refresh timed out after ${timeoutMs} ms`);
          // A sign-out (or new session) since the start owns the state now.
          if (!signedOut()) this.setRefreshTimeoutMarker(true);
          controller.abort(err);
          reject(err);
        }, timeoutMs);
      });
      let response: Record<string, unknown>;
      try {
        // Note: /auth/refresh endpoint doesn't have /v1 prefix in the API
        response = await Promise.race([
          this.client.post<Record<string, unknown>>("/auth/refresh", {
            body: refreshBody,
            skipAuth: true,
            credentials: this.useRefreshCookie ? "include" : undefined,
            signal: controller.signal,
          }),
          timedOut,
        ]);
      } catch (error) {
        if (refreshBody && isRotationRejection(error)) rejectedRefreshTokens.add(refreshBody.refresh_token);
        throw error;
      } finally {
        clearTimeout(timer);
      }
      const tokens = this.extractAuthTokens(response, "/auth/refresh");
      if (this.signOutEpoch !== epochAtStart) return null;
      // A cookie-first host answers with whoever the browser's one refresh
      // cookie names, which is the account that signed in last, not
      // necessarily this one. Installing that would turn this session into
      // the other user. Treat it as transient, not a rejection: a rejection
      // fires onUnauthorized, and the app's logout would revoke the other
      // account's cookie.
      // ponytail: the session stays on its expired bearer and 401s until the
      // app re-authenticates it; mark the profile expired if that bites.
      // A cookie-only request while we hold a decodable bearer must come back
      // provably ours (an opaque bearer fails). The cookie-only retry only runs
      // with one. A cookie-only first POST without a decodable bearer (cookie
      // boot, nothing stored) can't be verified and keeps the lenient check.
      const verified =
        !refreshBody && expectedSub
          ? verifiedSameSubject(expectedBearer, tokens.accessToken)
          : sameSubject(expectedBearer, tokens.accessToken);
      if (!verified) return null;
      await this.installRefreshedSession(tokens);
      return tokens;
    };

    // Always send the refresh token in the body when we have one, even with
    // useRefreshCookie. Server-side multi-tenant guards on customer-owned
    // parent domains refuse the cookie-only path (cross-tenant cookie safety),
    // so the body is the reliable carrier. The httpOnly cookie still rides
    // along via credentials: 'include' for back-compat with cookie-only hosts.
    const body = currentTokens?.refreshToken
      ? { refresh_token: currentTokens.refreshToken }
      : undefined;

    // What other tabs/instances may have written: the sessionStore when there
    // is one, else the token provider (which reads shared storage live).
    // A read that throws returns READ_FAILED; callers treat it as transient
    // (return null) rather than letting a status-less error reach httpClient,
    // which would count it as a definitive rejection.
    const READ_FAILED = "read-failed" as const;
    const readSharedTokens = async (): Promise<AuthTokens | null | typeof READ_FAILED> => {
      try {
        return await (this.sessionStore ? this.sessionStore.loadTokens() : this.getTokens());
      } catch (error) {
        this.log("[refresh] token store read failed", error);
        return READ_FAILED;
      }
    };
    // Without a sessionStore the provider may hand back this tab's own
    // in-memory bearer next to a shared refresh token (HybridTokenProvider
    // shares only the refresh token). A bearer equal to ours then says nothing
    // about whose refresh token that is: another user may have signed in.
    const unverifiableOwner = (stored: AuthTokens | null) =>
      !this.sessionStore && Boolean(stored?.accessToken) && stored?.accessToken === currentTokens?.accessToken;
    // A retry that fails transiently (timeout, network, 5xx, unshaped 4xx)
    // must not mask a definitive rejection already in hand.
    const isDefinitive = (e: unknown) =>
      isDefinitiveAuthRejection((e as { status?: unknown })?.status, (e as { payload?: unknown })?.payload);
    let adoptRetried = false;

    const attemptStartedAt = Date.now();
    try {
      return await postRefresh(body);
    } catch (error) {
      if (error instanceof InvalidAuthResponseError) {
        return null;
      }

      // The verdict for the branches below is taken from `lastError` — the
      // original rejection, unless a retry below replaced it: the ambiguous-401
      // retry, or (only with another definitive rejection) the stored-token
      // adopt retry and the cookie-mode retry.
      let lastError: unknown = error;

      // Retry once on server errors (5xx) — transient failures shouldn't kill sessions
      const status = (error as any)?.status;
      if (status >= 500) {
        try {
          await new Promise((r) => setTimeout(r, SERVER_ERROR_RETRY_MS));
          if (signedOut()) return null;
          return await postRefresh(body);
        } catch {
          // Retry also failed — fall through to return null
        }
      }

      // A bare/empty/HTML 401 is how middleboxes (proxies, WAFs, captive
      // portals) answer anything while a machine is re-authenticating after
      // sleep or a network change. Retry once: a real revocation keeps
      // answering with a shaped body and lands in the definitive branch
      // below; a single-shot blip succeeds here and the session survives.
      if (isAmbiguousAuthRejection(status, (error as { payload?: unknown })?.payload)) {
        if (signedOut()) return null;
        try {
          return await postRefresh(body);
        } catch (retryError) {
          // The retry's error is the freshest evidence — a shaped rejection
          // here is authoritative even when the first attempt was ambiguous.
          lastError = retryError;
        }
      }

      // Passport rotates refresh tokens and revokes the old one, so a
      // concurrent refresh (another tab, or another SessionManager instance for
      // the same user) can win the race and leave this call holding a revoked
      // token. That answers `invalid_grant` — but the session is alive, it just
      // moved. If the shared store now holds a different refresh token, adopt
      // it instead of logging the user out.
      //
      // Gated on `invalid_grant` specifically: only an OAuth grant rejection
      // indicates a rotation race. Generic 401/400 rejections have no rotated
      // token to adopt and must fall through to the clear below. Must stay
      // ahead of that clear — this is the branch that pre-empts it.
      const lastStatus = (lastError as any)?.status;
      if (lastStatus === 400 || lastStatus === 401) {
        const payload = (lastError as any)?.payload;
        const isInvalidGrant = payload && typeof payload === "object" && payload.error === OAUTH_INVALID_GRANT;
        // A rotation can only have been lost if we actually sent a refresh
        // token. In `useRefreshCookie` mode `currentTokens.refreshToken` is
        // routinely undefined, and without this guard every stored token reads
        // as "different" and gets adopted unconditionally.
        const sentRefreshToken = currentTokens?.refreshToken;
        if (isInvalidGrant && sentRefreshToken && !signedOut()) {
          // The rotation revoked the whole grant family, so the access token
          // we hold in memory is dead too — a stored snapshot without its own
          // bearer buys nothing and would leave `isAuthenticated()` true over
          // a revoked token. Adopt a stored pair only with both halves;
          // otherwise retry once with the stored (rotated) refresh token.
          //
          // The winner (another tab/instance) may persist the rotated pair a
          // beat after our rejection arrives, so poll the shared store briefly
          // before treating the lost race as a dead session. Without a
          // sessionStore the shared store is the token provider itself
          // (StorageTokenProvider / HybridTokenProvider read storage live).
          for (let attempt = 0; attempt < 3; attempt++) {
            const stored = await readSharedTokens();
            if (stored === READ_FAILED || signedOut()) return null;
            if (stored?.refreshToken && !rejectedRefreshTokens.has(stored.refreshToken)) {
              // A sessionStore is per account (SessionManager keys it by
              // profile), so any stored bearer is adoptable. Adoption sends
              // nothing to the server. Without one, the shared storage may hold
              // another user's pair, so the bearer must be new, live, and
              // decode to our JWT `sub`.
              const adoptPair = this.sessionStore
                ? Boolean(stored.accessToken)
                : Boolean(
                  stored.accessToken &&
                  stored.accessToken !== currentTokens?.accessToken &&
                  verifiedSameSubject(currentTokens?.accessToken, stored.accessToken) &&
                  this.isTokenValid(stored),
                );
              if (adoptPair) {
                // ponytail: last-writer-wins adoption. If two instances both lose
                // to a third rotation a clear is still possible — rare, and strictly
                // better than today. Cross-instance mutex if that ever bites.
                try {
                  await this.updateSession(stored);
                } catch {
                  // updateSession throws when a sign-out landed mid-persist; that
                  // sign-out owns the final state. Fall through to return null
                  // rather than rejecting — every other path here returns null, and
                  // a throw would reach httpClient.refreshTokens() as the logout
                  // cascade this whole branch exists to prevent.
                  return null;
                }
                this.setRefreshTimeoutMarker(false);
                return stored;
              }
              // Only rotate a stored token we can show is this user's: POSTing
              // another account's refresh token would revoke it, and the
              // response would be discarded anyway. An unverifiable owner is
              // transient: the next refresh sends the stored token normally.
              if (
                !verifiedSameSubject(currentTokens?.accessToken, stored.accessToken) ||
                unverifiableOwner(stored)
              ) {
                return null;
              }
              adoptRetried = true;
              try {
                return await postRefresh({ refresh_token: stored.refreshToken });
              } catch (retryError) {
                if (retryError instanceof InvalidAuthResponseError) return null;
                if (isDefinitive(retryError)) lastError = retryError;
              }
              break;
            }
            if (attempt < 2) {
              await new Promise((resolve) => setTimeout(resolve, ADOPT_POLL_MS / 2));
            }
          }
        }
      }

      // Cookie mode: the access token is per-tab memory and the refresh token
      // lives in an httpOnly cookie, so there is no stored pair to adopt. An
      // `invalid_grant` here usually means another tab (or one that skipped the
      // lock) rotated the cookie under us. Retry exactly once: the browser now
      // holds the rotated cookie. The server only reads the cookie when the
      // body has no refresh_token, so a rejected body token is never resent:
      // send a stored token only if it's a new one and its stored access token
      // decodes to our JWT `sub` (never rotate another account's token), else
      // no body. A cookie-only retry needs a decodable bearer to check the
      // answer against: the shared cookie names whoever signed in last, which
      // under SessionManager may be another profile. Without one, skip the
      // retry. Skip the wait when a successful refresh has already been
      // recorded since this attempt started. Only a 400/401: a 5xx with
      // `retryable: true` already had its own retry above.
      const lastPayload = (lastError as { payload?: unknown })?.payload as
        | { error?: unknown; reason?: unknown; retryable?: unknown }
        | undefined;
      if (
        this.useRefreshCookie &&
        expectedSub !== null &&
        !adoptRetried &&
        !signedOut() &&
        (lastStatus === 400 || lastStatus === 401) &&
        (lastPayload?.error === OAUTH_INVALID_GRANT ||
          lastPayload?.reason === REFRESH_TOKEN_ROTATED ||
          lastPayload?.retryable === true)
      ) {
        if (this.lastRefreshAt() < attemptStartedAt) {
          await new Promise((r) => setTimeout(r, retryDelayMs));
        }
        if (signedOut()) return null;
        const shared = await readSharedTokens();
        if (shared === READ_FAILED || signedOut()) return null;
        const freshRefresh =
          shared?.refreshToken && !rejectedRefreshTokens.has(shared.refreshToken) ? shared.refreshToken : undefined;
        if (freshRefresh && unverifiableOwner(shared)) return null;
        const retryRefresh =
          freshRefresh && verifiedSameSubject(expectedBearer, shared?.accessToken) ? freshRefresh : undefined;
        // SessionManager turns the no-body retry off: its profiles share one
        // cookie, so it could rotate another profile's session.
        if (retryRefresh || this.options.cookieOnlyRefreshRetry !== false) {
          try {
            return await postRefresh(retryRefresh ? { refresh_token: retryRefresh } : undefined);
          } catch (retryError) {
            if (retryError instanceof InvalidAuthResponseError) return null;
            if (isDefinitive(retryError)) lastError = retryError;
          }
        }
      }

      // A sign-out that landed during a retry owns the final state and its
      // logout handling; throwing here would run that handling again.
      if (signedOut()) return null;

      // Clear the session only when the server rejected *this grant* — the
      // refresh token is invalid/expired/revoked and recovery is impossible.
      //
      // The test is a *shaped* rejection: an `invalid_grant` body (any status)
      // or a 401 carrying a JSON `message` (Laravel's auth-middleware shape).
      // An ambiguous 401 — empty or HTML body, the answer of proxies, WAFs,
      // and captive portals — was retried above and, if it still failed
      // ambiguously, must fall through as transient: it destroys nothing.
      // 429 and 408 are 4xx but transient backpressure signals, and a captive
      // portal answering 400 to everything does the same. Treating any of
      // those as definitive latches the logout cascade *and* destroys the
      // stored refresh token, turning a moment of bad network into a forced
      // re-login plus a server-side revocation of a live session.
      // Re-read: the retries above may have replaced lastError (only ever
      // with another definitive rejection).
      const finalStatus = (lastError as any)?.status;
      if (isDefinitiveAuthRejection(finalStatus, (lastError as { payload?: unknown })?.payload)) {
        // A 400/401 invalid_grant can mean another tab rotated the token after
        // our last read. Then clear only when the store still holds a token
        // the server rejected (or nothing); otherwise the session moved on and
        // isn't ours to wipe. Other definitive rejections (deliberate remote
        // sign-out) always clear.
        const finalPayload = (lastError as { payload?: { error?: unknown } })?.payload;
        if ((finalStatus === 400 || finalStatus === 401) && finalPayload?.error === OAUTH_INVALID_GRANT) {
          const shared = await readSharedTokens();
          if (shared === READ_FAILED) return null;
          if (shared?.refreshToken && !rejectedRefreshTokens.has(shared.refreshToken)) return null;
          // A POST that timed out before this refresh may have rotated the
          // token server-side. Give that one transient pass, then drop the
          // marker so a dead token signs out on the next attempt.
          if (mayHaveRotated) {
            this.setRefreshTimeoutMarker(false);
            return null;
          }
        }
        this.setRefreshTimeoutMarker(false);
        if (this.signOutEpoch === epochAtStart) {
          await this.clearSession();
        }
        // Throw rather than return null: the verdict travels *with* the
        // result instead of in instance state a later reader might race.
        throw new AuthSessionExpiredError("Refresh token rejected", finalStatus);
      }
      return null;
    }
  }

  /**
   * Install tokens from a successful `/auth/refresh` and record a non-secret
   * "last successful refresh at" timestamp (epoch ms, never a token value) that
   * other tabs read for the cookie-mode retry decision.
   */
  private async installRefreshedSession(tokens: AuthTokens): Promise<void> {
    await this.updateSession(tokens);
    this.setRefreshTimeoutMarker(false);
    try {
      this.storage.setItem(this.lastRefreshAtKey, String(Date.now()));
    } catch {
      /* storage full/unavailable - only skips the cookie-retry delay shortcut */
    }
  }

  /**
   * @deprecated Always returns `false`. The definitive-vs-transient verdict is
   * no longer stored on the instance — reading it after an `await` raced with
   * concurrent refreshes and could report another call's outcome. Use
   * {@link refreshTokenOrThrow}, which rejects with {@link AuthSessionExpiredError}
   * on a definitive rejection, so the verdict cannot be misattributed.
   *
   * Kept as a no-op for source compatibility; it fails open (never definitive),
   * so a stale caller can no longer trigger a spurious logout.
   */
  lastRefreshWasDefinitive(): boolean {
    return false;
  }

  /**
   * Alias for refreshToken() that matches the broader session API surface.
   */
  async refreshSession(): Promise<AuthTokens | null> {
    return this.refreshToken();
  }

  /**
   * Request password reset email
   */
  async requestPasswordReset(email: string): Promise<void> {
    await this.client.post("/v1/auth/password/forgot", {
      body: { email },
    });
  }

  /**
   * Reset password with token
   */
  async resetPassword(token: string, password: string, passwordConfirmation: string): Promise<void> {
    await this.client.post("/v1/auth/password/reset", {
      body: { token, password, password_confirmation: passwordConfirmation },
    });
  }

  /**
   * Change password for authenticated user
   */
  async changePassword(currentPassword: string, newPassword: string, newPasswordConfirmation: string): Promise<void> {
    await this.client.post("/v1/auth/password/change", {
      body: {
        current_password: currentPassword,
        password: newPassword,
        password_confirmation: newPasswordConfirmation,
      },
    });
  }

  /**
   * Fetch a single post by ULID using cache → API resolution.
   */
  async getPostByUlid(postUlid: Ulid, forceRefresh = false): Promise<Post | null> {
    const cache = await this.cachePromise;
    if (!forceRefresh) {
      const cached = await cache.getPost(postUlid);
      if (cached) return cached;
    }

    // When forceRefresh is true, bypass the batch cache and fetch directly from API
    if (forceRefresh) {
      try {
        const payload = await this.client.post<ApiEnvelope<Post[]>>("/v1/posts", {
          body: { ulids: [postUlid] },
        });
        const posts = this.unwrap<Post[]>(payload);
        if (Array.isArray(posts) && posts.length > 0) {
          const post = this.normalizePost(posts[0]);
          const id = this.getPostIdentifier(post);
          if (id) {
            await cache.setPost(id, post);
          }
          return post;
        }
        return null;
      } catch (err) {
        console.error(`[SDK] Failed to force-refresh post ${postUlid}:`, err);
        return null;
      }
    }

    const results = await this.fetchPostsBatch([postUlid]);
    return results[postUlid] ?? null;
  }

  /**
   * Batch fetch posts with three-tier resolution: cache → API.
   */
  async fetchPostsBatch(postUlids: Ulid[]): Promise<Record<Ulid, Post>> {
    const cache = await this.cachePromise;
    const uniqueIds = Array.from(new Set(postUlids));
    const results: Record<Ulid, Post> = {};

    this.log(`[SDK] 📥 fetchPostsBatch called with ${uniqueIds.length} IDs`, uniqueIds.slice(0, 5));

    // 1) Cache hits
    const cached = await cache.getPosts(uniqueIds);
    Object.assign(results, cached);
    this.log(`[SDK] 💾 Cache hits: ${Object.keys(cached).length}/${uniqueIds.length}`);
    if (Object.keys(cached).length > 0) {
      const firstCached = Object.values(cached)[0] as any;
      this.log(`[SDK] 💾 First cached post:`, {
        ulid: firstCached?.ulid,
        hasTitle: !!firstCached?.title,
        hasAudio: !!firstCached?.audio,
        audioLength: firstCached?.audio?.length,
        hasStreamUrl: !!firstCached?.streamUrl,
        keys: firstCached ? Object.keys(firstCached).slice(0, 15) : [],
      });
    }

    // 2) Fetch remaining via API
    const missing = uniqueIds.filter((id) => !results[id]);
    this.log(`[SDK] 🔍 Missing from cache: ${missing.length}`, missing.slice(0, 5));
    if (missing.length === 0) {
      this.log(`[SDK] ⏩ All posts found in cache, skipping API call`);
      return results;
    }

    if (missing.length === 0) {
      return results;
    }

    // Debounce batch POST /v1/posts
    this.log(`[SDK] ⏱️  Setting up batch timeout (delay: ${this.postBatchDelay}ms)`);
    const promises = missing.map(
      (id) =>
        new Promise<Post>((resolve, reject) => {
          this.postBatchQueue.add(id);
          if (!this.postPendingResolvers.has(id)) {
            this.postPendingResolvers.set(id, []);
          }
          this.postPendingResolvers.get(id)!.push({ resolve, reject });
        }),
    );

    if (this.postBatchTimer !== null) {
      clearTimeout(this.postBatchTimer);
    }

    this.postBatchTimer = setTimeout(() => {
      this.flushPostBatch(cache).catch((err) => {
        this.log("[SDK] flushPostBatch (debounce) unexpected error:", err);
      });
    }, this.postBatchDelay);

    const settled = await Promise.allSettled(promises);
    const fulfilled = settled.filter((result): result is PromiseFulfilledResult<Post> => result.status === 'fulfilled');
    const rejected = settled.filter((result): result is PromiseRejectedResult => result.status === 'rejected');

    if (rejected.length > 0) {
      console.warn(`[SDK] ⚠️  ${rejected.length}/${settled.length} posts failed to fetch:`, rejected.map(r => r.reason.message));
    }

    this.log(`[SDK] ✅ Successfully fetched ${fulfilled.length}/${settled.length} posts`);
    fulfilled.forEach((result) => {
      const post = result.value;
      const id = this.getPostIdentifier(post);
      if (id) {
        results[id] = post;
      }
    });

    return results;
  }

  private async flushPostBatch(cache: CacheAdapter): Promise<void> {
    const idsToFetch = Array.from(this.postBatchQueue);
    this.postBatchQueue.clear();
    this.postBatchTimer = null;

    if (idsToFetch.length === 0) return;

    this.log(`[SDK] 🔄 Flushing post batch: ${idsToFetch.length} posts`, idsToFetch.slice(0, 3));

    try {
      const payload = await this.client.post<ApiEnvelope<Post[]>>("/v1/posts", {
        body: { ulids: idsToFetch },
      });
      this.log(`[SDK] ✅ POST /v1/posts response received`, { payload: typeof payload });
      const posts = this.unwrap<Post[]>(payload);
      this.log(`[SDK] 📦 Unwrapped posts:`, { isArray: Array.isArray(posts), length: Array.isArray(posts) ? posts.length : 0 });
      if (!Array.isArray(posts)) {
        console.warn(`[SDK] ⚠️  Posts is not an array!`, { posts });
        return;
      }
      const mapped = posts.reduce<Record<Ulid, Post>>((acc, post, index) => {
        const id = (post.ulid || post.id) as Ulid;
        if (index < 2) {
          this.log(`[SDK] 🔑 Post ${index}:`, { ulid: post.ulid, id: post.id, hasUlid: !!post.ulid, hasId: !!post.id, keys: Object.keys(post).slice(0, 10) });
        }
        if (!id) {
          console.warn(`[SDK] ⚠️  Post ${index} has no ulid or id!`, { keys: Object.keys(post) });
          return acc;
        }
        // Normalize postType -> type (API returns postType, SDK uses type)
        const normalized = this.normalizePost(post);
        if (index < 2) {
          this.log(`[SDK] ✨ Normalized post ${index}:`, { 
            ulid: normalized.ulid, 
            type: normalized.type,
            hasTitle: !!normalized.title,
            title: normalized.title,
            hasImages: !!normalized.images,
            imagesLength: Array.isArray(normalized.images) ? normalized.images.length : 0,
          });
        }
        acc[id] = normalized;
        return acc;
      }, {});
      this.log(`[SDK] 🗺️  Mapped ${Object.keys(mapped).length} posts from ${posts.length} raw posts`);

      await cache.setPosts(mapped);
      this.log(`[SDK] 🎯 Resolving promises for ${idsToFetch.length} IDs with ${Object.keys(mapped).length} posts`);
      idsToFetch.forEach((id) => {
        const resolvers = this.postPendingResolvers.get(id) || [];
        const post = mapped[id];
        resolvers.forEach(({ resolve, reject }) => {
          if (post) {
            resolve(post);
          } else {
            console.warn(`[SDK] ❌ Post ${id} not returned from API`);
            reject(new Error(`Post ${id} not returned`));
          }
        });
        this.postPendingResolvers.delete(id);
      });
    } catch (err) {
      idsToFetch.forEach((id) => {
        const resolvers = this.postPendingResolvers.get(id) || [];
        resolvers.forEach(({ reject }) => reject(err));
        this.postPendingResolvers.delete(id);
      });
    }
  }

  /**
   * Default limit for feed pages - max supported by API is 100.
   */
  static readonly DEFAULT_FEED_LIMIT = 50;

   /**
   * Fetch a feed page from /v1/songs/feed/all (configurable), hydrate posts via batch fetch,
   * and cache ULID ordering for offline/instant reload.
   * @param endpoint - API endpoint path
   */
  async fetchFeedCount(endpoint: string): Promise<number> {
    // Append /count to the endpoint if not already present
    const countEndpoint = endpoint.endsWith('/count') 
      ? endpoint 
      : `${endpoint}/count`;

    const response = await this.client.get<{ count: number }>(countEndpoint);
    return response.count ?? 0;
  }

  /**
   * Fetch a feed page from /v1/songs/feed/all (configurable), hydrate posts via batch fetch,
   * and cache ULID ordering for offline/instant reload.
   * @param cursor - Pagination cursor for next page
   * @param endpoint - API endpoint path
   * @param cacheKey - Cache key for storing results
   * @param limit - Number of items per page (default: 100, max: 100)
   */
  async fetchFeedPage(
    cursor?: string | null,
    endpoint = "/v1/songs/feed/all",
    cacheKey: string = endpoint,
    limit: number = CcPlatformSdk.DEFAULT_FEED_LIMIT,
  ): Promise<FeedPage> {
    // Handle endpoints that already have query params (e.g., /v1/feeds/timeline?types=post&my_stuff=true)
    let baseEndpoint = endpoint;
    let queryParams: Record<string, string> = {};

    const queryIndex = endpoint.indexOf("?");
    if (queryIndex !== -1) {
      baseEndpoint = endpoint.substring(0, queryIndex);
      const searchParams = new URLSearchParams(endpoint.substring(queryIndex + 1));
      searchParams.forEach((value, key) => {
        queryParams[key] = value;
      });
    }

    // Add cursor if provided
    if (cursor) {
      queryParams.cursor = cursor;
    }

    // Add limit parameter (capped at 100 by API)
    queryParams.limit = String(Math.min(limit, 100));

    // A cursor-less fetch is page 1 — a fresh view of the head of the feed. Its
    // ULIDs REPLACE the cached list rather than union into it, so that a post the
    // server has stopped returning (deleted, hidden, moderated) actually leaves
    // the cache. Unioning kept such ULIDs forever, and the next hydration would
    // resurrect the post from cache. Cursor pages still append.
    const isFirstPage = !cursor;

    const response = await this.client.get<ApiEnvelope<{ ulid: Ulid }[]>>(baseEndpoint, {
      query: Object.keys(queryParams).length > 0 ? queryParams : undefined,
    });

    // Hydrate the featured post alongside the organic page instead of after it.
    const featured = this.resolveFeatured(response);

    const envelope = response as ApiEnvelope<any[]>;
    const collection = this.unwrap<any[]>(envelope);

    // Handle case where collection is not an array (e.g., empty response or different format)
    if (!Array.isArray(collection)) {
      console.warn(`fetchFeedPage: Expected array from ${endpoint}, got:`, typeof collection);
      return { ulids: [], posts: [], nextCursor: null, ...(await featured) };
    }

    // Handle empty collection
    // (the featured placement can still be live when the organic page is empty)
    if (collection.length === 0) {
      return { ulids: [], posts: [], nextCursor: null, ...(await featured) };
    }

    const nextCursor = this.extractNextCursor(envelope);

    // Check if collection contains full post objects (with actual content) or just feed items
    // Feed items have ulid + metadata but lack content fields like body, title, content
    const firstItem = collection[0];
    const hasContentFields = firstItem && (
      firstItem.body !== undefined ||
      firstItem.title !== undefined ||
      firstItem.content !== undefined ||
      firstItem.song_title !== undefined ||
      firstItem.songTitle !== undefined
    );

    if (hasContentFields) {
      // Collection contains full post objects - use them directly
      const posts = collection.map((item) => this.normalizePost(item)).filter(Boolean) as Post[];
      const ulids = posts
        .map((post) => this.getPostIdentifier(post))
        .filter((id): id is Ulid => Boolean(id));
      if (ulids.length > 0) {
        const cache = await this.cachePromise;
        const mapped = posts.reduce<Record<Ulid, Post>>((acc, post) => {
          const id = this.getPostIdentifier(post);
          if (id) {
            acc[id] = post;
          }
          return acc;
        }, {});
        await cache.setPosts(mapped);
        if (isFirstPage) {
          await cache.setFeedResource(cacheKey, ulids, nextCursor ?? null, true);
        } else {
          await cache.appendToFeedResource(cacheKey, ulids, nextCursor ?? null);
        }
      }
      return { ulids, posts, nextCursor: nextCursor ?? null, ...(await featured) };
    }

    const ulids = collection.map((item) => item.ulid).filter(Boolean);
    this.log(`[SDK] 📋 Extracted ${ulids.length} ULIDs from collection`, ulids.slice(0, 3));

    // Build a map of ulid -> feed item metadata for enrichment
    const feedItemMap = collection.reduce<Record<Ulid, Record<string, unknown>>>((acc, item) => {
      const ulid = item.ulid;
      if (ulid) {
        acc[ulid] = {
          userId: item.userId || item.user_ulid || item.userULID,
          groupUlid: item.groupUlid,
          groupName: item.groupName,
          commentCount: item.commentCount,
          isLikedByProfileUser: item.isLikedByProfileUser,
          updatedAt: item.updatedAt,
          updatedAtEpoch: item.updatedAtEpoch,
        };
      }
      return acc;
    }, {});
    this.log(`[SDK] 👤 Built feedItemMap with ${Object.keys(feedItemMap).length} entries`);

    let posts: Post[] = [];
    if (ulids.length > 0) {
      this.log(`[SDK] 🔄 Calling fetchPostsBatch with ${ulids.length} ULIDs...`);
      const hydrated = await this.fetchPostsBatch(ulids);
      this.log(`[SDK] ✅ fetchPostsBatch returned ${Object.keys(hydrated).length} posts`);

      // Check for stale cached posts by comparing updatedAt from feed vs cache
      const staleUlids: Ulid[] = [];
      for (const id of ulids) {
        const post = hydrated[id];
        const feedMeta = feedItemMap[id];
        if (!post || !feedMeta) continue;

        const feedUpdatedAt = feedMeta.updatedAt as string | undefined;
        const feedUpdatedAtEpoch = feedMeta.updatedAtEpoch as number | undefined;
        const cachedUpdatedAt = post.updatedAt as string | undefined;
        const cachedUpdatedAtEpoch = post.updatedAtEpoch as number | undefined;

        // Compare using epoch timestamps first (most reliable), fall back to string comparison
        if (feedUpdatedAtEpoch && cachedUpdatedAtEpoch) {
          if (feedUpdatedAtEpoch !== cachedUpdatedAtEpoch) {
            staleUlids.push(id);
          }
        } else if (feedUpdatedAt && cachedUpdatedAt && feedUpdatedAt !== cachedUpdatedAt) {
          staleUlids.push(id);
        }
      }

      // Re-fetch stale posts from API (bypasses cache)
      if (staleUlids.length > 0) {
        this.log(`[SDK] 🔄 Re-fetching ${staleUlids.length} stale posts (updatedAt mismatch)`);
        // Evict stale post bodies so fetchPostsBatch hits the API without
        // dropping the post from every cached feed that references it.
        const cache = await this.cachePromise;
        for (const id of staleUlids) {
          await cache.invalidatePost(id);
        }
        const refreshed = await this.fetchPostsBatch(staleUlids);
        Object.assign(hydrated, refreshed);
      }

      // Enrich posts with metadata from feed items
      posts = ulids
        .map((id) => {
          const post = hydrated[id];
          if (!post) return null;
          const feedMeta = feedItemMap[id] || {};
          // Merge feed item metadata into post (feed item values override if post doesn't have them)
          return {
            ...post,
            userId: post.userId || feedMeta.userId,
            groupUlid: post.groupUlid || feedMeta.groupUlid,
            groupName: post.groupName || feedMeta.groupName,
            commentCount: feedMeta.commentCount ?? post.commentCount,
            isLikedByProfileUser: feedMeta.isLikedByProfileUser,
          } as Post;
        })
        .filter((post): post is Post => Boolean(post));

      const cache = await this.cachePromise;
      if (isFirstPage) {
        await cache.setFeedResource(cacheKey, ulids, nextCursor ?? null, true);
      } else {
        await cache.appendToFeedResource(cacheKey, ulids, nextCursor ?? null);
      }

      // Hydrate users based on hints from feed items
      const hints = collection
        .map((item) => ({
          userId: item.userId || item.user_ulid || item.userULID,
          userUpdatedAt: item.userUpdatedAtEpoch || item.userUpdatedAt,
        }))
        .filter((h) => h.userId);
      await this.hydrateUsersFromHints(hints as any[]);
    }

    // Extract affiliate products from envelope (sibling to 'data')
    const rawEnvelope = response as unknown as Record<string, unknown>;
    const envelopeData = rawEnvelope.data as Record<string, unknown> | undefined;
    const affiliateProducts = (rawEnvelope.affiliateProducts ?? envelopeData?.affiliateProducts) as AffiliateProduct[] | undefined;
    const affiliateFrequency = (rawEnvelope.affiliateFrequency ?? envelopeData?.affiliateFrequency) as number | undefined;

    // Extract boosted ads from envelope (sibling to 'data', same shape as
    // affiliate products). Without this the API emits boostedAds/adFrequency/
    // adFirstSlot but they never reach the FeedPage, so consumers can't splice
    // ads into the feed even though the server recorded the impression.
    const boostedAds = (rawEnvelope.boostedAds ?? envelopeData?.boostedAds) as BoostedAd[] | undefined;
    const adFrequency = (rawEnvelope.adFrequency ?? envelopeData?.adFrequency) as number | undefined;
    const adFirstSlot = (rawEnvelope.adFirstSlot ?? envelopeData?.adFirstSlot) as number | undefined;

    return {
      ulids,
      posts,
      nextCursor,
      ...(affiliateProducts?.length ? { affiliateProducts, affiliateFrequency } : {}),
      ...(boostedAds?.length ? { boostedAds, adFrequency, adFirstSlot } : {}),
      ...(await featured),
    };
  }

  /**
   * Record that the signed-in member saw (`view`) or opened (`open`) a featured
   * placement. Use `FeedPage.featured.ulid`. A `first_view` placement keeps
   * coming back on page 1 until a `view` is recorded; `open` also counts as a
   * view. Repeats are idempotent: the server keeps the first time of each.
   *
   * `recorded` is `false` when the server ignored the event: an admin preview
   * (`preview: true`), a window that is not live, or a post the member cannot
   * see. Requires a signed-in member (401 otherwise).
   *
   * POST /v1/featured-placements/{ulid}/events
   *
   * @category Feeds
   */
  async recordFeaturedPlacementEvent(
    placementUlid: string,
    type: FeaturedPlacementEventType,
    options?: { preview?: boolean },
  ): Promise<FeaturedPlacementEventResponse> {
    return this.client.post<FeaturedPlacementEventResponse>(
      `/v1/featured-placements/${placementUlid}/events`,
      { body: options?.preview ? { type, preview: true } : { type } },
    );
  }

  /**
   * Read the featured home placement from a feed envelope (sibling to 'data',
   * like boostedAds; a data object carrying the key is tolerated too) and
   * hydrate its post. The API sends `post` as a skinny feed row (ulid, userId,
   * commentCount... no body or media), so it goes through fetchPostsBatch like
   * an organic feed item. An absent key, a malformed value, or a post that
   * cannot be hydrated leaves `featured` undefined; an explicit `null` stays
   * `null`. Never throws: a broken placement must not break the feed page.
   */
  private async resolveFeatured(response: unknown): Promise<{ featured?: FeaturedPlacement | null }> {
    if (!response || typeof response !== "object" || Array.isArray(response)) return {};
    const env = response as Record<string, any>;
    const data = env.data;
    const src = "featured" in env
      ? env
      : data && typeof data === "object" && !Array.isArray(data) && "featured" in data ? data : null;
    if (!src) return {};
    const raw = src.featured;
    if (raw === null) return { featured: null };
    if (!raw || typeof raw !== "object" || typeof raw.ulid !== "string" || typeof raw.post?.ulid !== "string") {
      return {};
    }

    const card = raw.post as Record<string, any>;
    const id = card.ulid as Ulid;
    const userId = card.userId || card.user_ulid || card.userULID;
    try {
      let post = (await this.fetchPostsBatch([id]))[id];
      // Same staleness rule as organic items: the feed row's updatedAtEpoch wins over the cache.
      if (post && card.updatedAtEpoch && post.updatedAtEpoch && card.updatedAtEpoch !== post.updatedAtEpoch) {
        await (await this.cachePromise).invalidatePost(id);
        post = (await this.fetchPostsBatch([id]))[id];
      }
      if (!post) return {};
      if (userId) {
        await this.hydrateUsersFromHints([{ userId, userUpdatedAt: card.userUpdatedAtEpoch || card.userUpdatedAt }]);
      }
      return {
        featured: {
          ...(raw as FeaturedPlacement),
          post: {
            ...post,
            userId: post.userId || userId,
            groupUlid: post.groupUlid || card.groupUlid,
            groupName: post.groupName || card.groupName,
            commentCount: card.commentCount ?? post.commentCount,
            isLikedByProfileUser: card.isLikedByProfileUser,
          } as Post,
        },
      };
    } catch (err) {
      this.log("[SDK] featured placement hydration failed", err);
      return {};
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Feed Methods
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Fetch the trending songs feed.
   *
   * @param cursor - Pagination cursor for fetching next page
   * @param cacheKey - Cache key override (default: endpoint path)
   * @returns A page of trending posts/songs
   *
   * @example
   * ```typescript
   * const page = await sdk.fetchTrendingFeed();
   * for (const post of page.posts) {
   *   console.log(post.title, post.artist);
   * }
   * ```
   *
   * @category Feeds
   */
  async fetchTrendingFeed(
    cursor?: string | null,
    cacheKey: string = "/v1/songs/feed/trending",
  ): Promise<FeedPage> {
    return this.fetchFeedPage(cursor, "/v1/songs/feed/trending", cacheKey);
  }

  /**
   * Fetch the following feed (posts from users you follow).
   *
   * @param cursor - Pagination cursor for fetching next page
   * @param cacheKey - Cache key override
   * @returns A page of posts from followed users
   *
   * @category Feeds
   */
  async fetchFollowingFeed(
    cursor?: string | null,
    cacheKey: string = "/v1/songs/feed/following",
  ): Promise<FeedPage> {
    return this.fetchFeedPage(cursor, "/v1/songs/feed/following", cacheKey);
  }

  /**
   * Fetch the discover feed (recommended content).
   *
   * @param cursor - Pagination cursor for fetching next page
   * @param cacheKey - Cache key override
   * @returns A page of recommended posts
   *
   * @category Feeds
   */
  async fetchDiscoverFeed(
    cursor?: string | null,
    cacheKey: string = "/v1/songs/feed/discover",
  ): Promise<FeedPage> {
    return this.fetchFeedPage(cursor, "/v1/songs/feed/discover", cacheKey);
  }

  /**
   * Fetch the latest feed (most recent posts).
   *
   * @param cursor - Pagination cursor for fetching next page
   * @param cacheKey - Cache key override
   * @returns A page of the most recent posts
   *
   * @category Feeds
   */
  async fetchLatestFeed(
    cursor?: string | null,
    cacheKey: string = "/v1/songs/feed/latest",
  ): Promise<FeedPage> {
    return this.fetchFeedPage(cursor, "/v1/songs/feed/latest", cacheKey);
  }

  /**
   * Fetch a genre-specific feed.
   *
   * @param genrePath - Genre path (e.g., 'hip-hop', 'electronic/house')
   * @param cursor - Pagination cursor for fetching next page
   * @param cacheKey - Cache key override
   * @returns A page of posts in the specified genre
   *
   * @example
   * ```typescript
   * const page = await sdk.fetchGenreFeed('hip-hop');
   * ```
   *
   * @category Feeds
   */
  async fetchGenreFeed(
    genrePath: string,
    cursor?: string | null,
    cacheKey?: string,
  ): Promise<FeedPage> {
    const encoded = encodeURIComponent(genrePath);
    const endpoint = `/v1/songs/feed/genre/${encoded}`;
    return this.fetchFeedPage(cursor, endpoint, cacheKey ?? endpoint);
  }

  /**
   * Fetch the popular genres feed.
   *
   * @param cursor - Pagination cursor
   * @param cacheKey - Cache key override
   * @returns A page of posts from popular genres
   *
   * @category Feeds
   */
  async fetchPopularGenresFeed(
    cursor?: string | null,
    cacheKey: string = "/v1/songs/feed/genres/popular",
  ): Promise<FeedPage> {
    return this.fetchFeedPage(cursor, "/v1/songs/feed/genres/popular", cacheKey);
  }

  /**
   * Fetch the trending genres feed.
   *
   * @param cursor - Pagination cursor
   * @param cacheKey - Cache key override
   * @returns A page of posts from trending genres
   *
   * @category Feeds
   */
  async fetchTrendingGenresFeed(
    cursor?: string | null,
    cacheKey: string = "/v1/songs/feed/trending/genres",
  ): Promise<FeedPage> {
    return this.fetchFeedPage(cursor, "/v1/songs/feed/trending/genres", cacheKey);
  }

  /**
   * Fetch the trending users feed.
   *
   * @param cursor - Pagination cursor
   * @param cacheKey - Cache key override
   * @returns A page of posts from trending users
   *
   * @category Feeds
   */
  async fetchTrendingUsersFeed(
    cursor?: string | null,
    cacheKey: string = "/v1/posts/feed/trending/users",
  ): Promise<FeedPage> {
    return this.fetchFeedPage(cursor, "/v1/posts/feed/trending/users", cacheKey);
  }

  /**
   * Fetch unrated songs feed for the rating feature.
   * Returns songs the user hasn't rated yet, optionally filtered by genre.
   *
   * @param options - Optional filters (genreIds, limit)
   * @returns Promise resolving to a FeedPage with unrated songs
   *
   * @example
   * ```typescript
   * // Get unrated songs across all genres
   * const feed = await sdk.getUnratedSongsFeed();
   *
   * // Get unrated songs for specific genres
   * const feed = await sdk.getUnratedSongsFeed({ genreIds: [1, 2, 3] });
   * ```
   *
   * @category Feeds
   */
  async getUnratedSongsFeed(options?: {
    genreIds?: number[];
    limit?: number;
    cursor?: string | null;
  }): Promise<FeedPage> {
    const response = await this.client.post<
      ApiEnvelope<Array<{ ulid: string }>> & { nextCursor?: string | null; meta?: { nextCursor?: string | null } }
    >("/v1/songs/feed/unrated", {
      body: {
        genre_ids: options?.genreIds?.length ? options.genreIds : undefined,
        limit: options?.limit ?? 20,
        cursor: options?.cursor ?? undefined,
      },
    });

    // Get ULIDs from feed response
    const feedItems = response.data || [];
    const ulids = feedItems.map((item) => item.ulid).filter(Boolean);

    // Extract nextCursor from either top-level or meta object
    const nextCursor = response.nextCursor || response.meta?.nextCursor || null;

    if (ulids.length === 0) {
      return { ulids: [], posts: [], nextCursor };
    }

    // Hydrate posts using batch fetch
    const posts = await this.fetchPostsBatch(ulids);
    const orderedPosts = ulids
      .map((id: string) => posts[id])
      .filter((p): p is Post => Boolean(p));

    return {
      ulids,
      posts: orderedPosts,
      nextCursor,
    };
  }

  /**
   * Hydrate an existing feed route from cache (if present).
   */
  async readCachedFeed(cacheKey: string): Promise<FeedPage | null> {
    const cache = await this.cachePromise;
    const resource = await cache.getFeedResource(cacheKey);
    if (!resource) return null;

    const posts = await cache.getPosts(resource.ulids);
    const orderedPosts = resource.ulids
      .map((id) => posts[id])
      .filter(Boolean) as Post[];

    return {
      ulids: resource.ulids,
      posts: orderedPosts,
      nextCursor: resource.cursor,
    };
  }

  /**
   * Clear all cached data (posts + feed ULIDs).
   */
  async clearCache(): Promise<void> {
    const cache = await this.cachePromise;
    await cache.clearAll();
    this.userNotFound.clear();
    this.groupNotFound.clear();
  }

  /**
   * Invalidate a user's profile cache.
   * Call this after operations that change user profile data (e.g., pin/unpin).
   * @param ulid - The user ULID to invalidate
   */
  async invalidateUserCache(ulid: Ulid): Promise<void> {
    const cache = await this.cachePromise;
    await cache.deleteUser(ulid);
  }

  // ---------------------------------------------------------------------------
  // File uploads (S3 multipart)
  // ---------------------------------------------------------------------------

  /**
   * Get a presigned URL for direct file upload.
   * Use this for small files (< 10MB) to avoid multipart overhead.
   */
  async getPresignedUploadUrl(
    contentType: string,
    options?: {
      key?: string;
    }
  ): Promise<{ url: string; key: string; publicUrl: string; headers: Record<string, string> }> {
    const response = await this.client.post<{
      data: {
        url: string;
        key: string;
        publicUrl?: string;
        headers: Record<string, string>;
      };
    }>("/v1/media/signed-storage-url", {
      body: {
        content_type: contentType,
        key: options?.key,
      },
    });

    const data = (response as any).data || response;
    return {
      url: data.url,
      key: data.key,
      publicUrl: data.publicUrl || data.url, // Fallback to presigned URL if publicUrl not provided
      headers: data.headers || {},
    };
  }

  /**
   * Upload a file directly using a presigned URL (for small files).
   * Uses XMLHttpRequest for better iOS Safari compatibility.
   */
  private async uploadDirect(
    file: File,
    presignedUrl: string,
    contentType: string,
    onProgress?: (percentage: number) => void
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();

      xhr.open("PUT", presignedUrl, true);

      // Set Content-Type header - must match what was used when generating presigned URL
      xhr.setRequestHeader("Content-Type", contentType);

      // Track upload progress
      if (onProgress) {
        xhr.upload.addEventListener("progress", (e) => {
          if (e.lengthComputable) {
            const percentage = (e.loaded / e.total) * 100;
            onProgress(percentage);
          }
        });
      }

      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          // Extract the final URL from the presigned URL (remove query params)
          const url = new URL(presignedUrl);
          url.search = ""; // Remove query parameters
          resolve(url.toString());
        } else {
          reject(new Error(`Upload failed with status ${xhr.status}: ${xhr.responseText}`));
        }
      };

      xhr.onerror = () => {
        reject(new Error("Network error during upload"));
      };

      xhr.onabort = () => {
        reject(new Error("Upload aborted"));
      };

      xhr.send(file);
    });
  }

  /**
   * Upload a media file using direct presigned URL (small files) or multipart upload (large files).
   * Files are uploaded to a tmp/ location in S3 for processing.
   * Returns the final S3 URL after upload completes.
   * 
   * For files < 10MB: Uses direct presigned URL upload (faster, simpler)
   * For files >= 10MB: Uses multipart upload (required for large files)
   */
  async uploadMediaFile(
    file: File,
    options: {
      userUlid: string;
      onProgress?: (percentage: number) => void;
      mediaType?: "audio" | "image" | "video" | "file";
      /**
       * Per-call override for max upload size in bytes for the given mediaType.
       * Use this to honor server-driven limits (e.g. /v1/settings.maxVideoSize)
       * instead of the SDK's hardcoded defaults.
       */
      maxBytes?: number;
    }
  ): Promise<UploadResult> {
    const validationError = this.validateMediaFile(file, options.mediaType, options.maxBytes);
    if (validationError) {
      throw new Error(validationError);
    }

    const timestamp = Date.now();
    const sanitizedFilename = sanitizeFileName(file.name);
    const key = `tmp/${options.userUlid}/${timestamp}-${sanitizedFilename}`;

    // Use direct upload for files < 10MB (faster and simpler)
    // Use multipart upload for larger files (required for large files)
    const DIRECT_UPLOAD_THRESHOLD = 10 * 1024 * 1024; // 10MB

    if (file.size < DIRECT_UPLOAD_THRESHOLD) {
      // Direct upload using presigned URL
      // Falls back to the extension when the browser reports no type (iOS
      // camera roll / share sheet), so R2 stores a usable Content-Type.
      const contentType = resolveMimeType(file) || "application/octet-stream";
      const { url: presignedUrl, key: finalKey, publicUrl } = await this.getPresignedUploadUrl(contentType, {
        key,
      });

      await this.uploadDirect(file, presignedUrl, contentType, options.onProgress);

      // Return the public URL (not the presigned URL)
      return { url: publicUrl, key: finalKey };
    } else {
      // Multipart upload for large files
      return new Promise((resolve, reject) => {
        const upload = new MultipartUpload(this.client, {
          file,
          key,
          onProgress: (percentage) => {
            if (options.onProgress) {
              options.onProgress(percentage);
            }
          },
          onComplete: (location) => {
            resolve({ url: location, key });
          },
          onError: (error) => {
            reject(error);
          },
        });

        upload.start().catch(reject);
      });
    }
  }

  /**
   * Create a multipart upload instance for more control over the upload process.
   */
  createMultipartUpload(options: Omit<MultipartUploadOptions, "client">): MultipartUpload {
    return new MultipartUpload(this.client, options);
  }

  /**
   * Watch a post until backend processing finishes (isProcessing flips
   * false). Races backoff polling against an external completion signal —
   * call `markComplete()` on the returned handle from your realtime layer
   * to fast-clear before the next poll tick.
   *
   * @see {@link watchPostProcessing}
   */
  watchPostProcessing(
    ulid: string,
    options: WatchPostProcessingOptions = {}
  ): PostProcessingWatcher {
    return watchPostProcessing(this, ulid, options);
  }

  /**
   * @deprecated Use the exported {@link validateMediaFile} instead — it is the
   * shared source of truth and handles files whose `File.type` is empty.
   */
  private validateMediaFile(
    file: File,
    mediaType?: MediaType,
    maxBytesOverride?: number
  ): string | null {
    return validateMediaFile(file, mediaType, maxBytesOverride);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Post Methods
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Create a new post.
   *
   * @param payload - Post data (content, type, media, etc.). For a text or poll post you may
   *   pass `backgroundColor1` and `backgroundColor2` (hex `#RGB`/`#RRGGBB`) to set a 135°
   *   background gradient. The server ignores them on posts with images, video, openGraph, or
   *   an embed, and requires both colors together.
   * @returns The created post with full data
   *
   * @example
   * ```typescript
   * const post = await sdk.createPost({
   *   content: 'Hello world!',
   *   type: 'POST',
   *   backgroundColor1: '#1a1815',
   *   backgroundColor2: '#44403C',
   * });
   * ```
   *
   * @category Posts
   */
  async createPost(payload: Record<string, unknown>): Promise<Post> {
    const response = await this.client.post<ApiEnvelope<Post>>("/v1/posts/create", {
      body: payload,
    });
    const post = this.unwrap<Post>(response);

    // Read-after-write: fetch full post data to ensure we have complete data with all relationships
    // The create endpoint may return minimal data, so we fetch the full post
    const postId = this.getPostIdentifier(post);
    if (postId) {
      const fullPost = await this.getPostByUlid(postId, true);
      if (fullPost) {
        return fullPost;
      }
    }

    // Fallback to caching the create response if read-after-write fails
    await this.cachePost(post);
    return post;
  }

  /**
   * Create a video post.
   * Pass videoUrl directly — the API handles video processing in one call.
   *
   * @param payload - Video post data with videoUrl for the uploaded video
   * @returns The created video post
   *
   * @example
   * ```typescript
   * const post = await sdk.createVideoPost({
   *   videoUrl: 'https://s3.../video.mp4',
   *   title: 'My Video',
   *   body: 'Description',
   *   groupName: 'default',
   *   type: 'VIDEO',
   * });
   * ```
   *
   * @category Videos
   */
  async createVideoPost(payload: {
    videoId?: string;
    videoUrl?: string;
    title?: string;
    body?: string;
    groupName?: string;
    groupId?: string;
    type?: "VIDEO" | "SHORT";
    sensitive?: boolean;
    commentsEnabled?: boolean;
    downloadEnabled?: boolean;
  }): Promise<Post> {
    const response = await this.client.post<ApiEnvelope<Post>>("/v1/video/add", {
      body: {
        ...payload,
        type: payload.type || "VIDEO",
        groupName: payload.groupName || "default",
      },
    });
    const post = this.unwrap<Post>(response);

    // Read-after-write to get complete post data
    const postId = this.getPostIdentifier(post);
    if (postId) {
      const fullPost = await this.getPostByUlid(postId, true);
      if (fullPost) {
        return fullPost;
      }
    }

    await this.cachePost(post);
    return post;
  }

  /**
   * Update an existing post.
   *
   * @param postUlid - ULID of the post to update
   * @param payload - Updated post data. Pass `backgroundColor1`/`backgroundColor2` (hex) to set
   *   or change a text-post background gradient, or both `null` to clear it. Ignored on posts
   *   with images, openGraph, or an embed.
   * @returns The updated post
   *
   * @example
   * ```typescript
   * const updated = await sdk.updatePost('01HX...', {
   *   content: 'Updated content',
   *   backgroundColor1: '#1a1815',
   *   backgroundColor2: '#44403C',
   * });
   * ```
   *
   * @category Posts
   */
  async updatePost(
    postUlid: Ulid,
    payload: Record<string, unknown>,
  ): Promise<Post> {
    const response = await this.client.patch<ApiEnvelope<Post>>(
      `/v1/posts/${encodeURIComponent(postUlid)}`,
      { body: payload },
    );
    const post = this.unwrap<Post>(response);

    // Read-after-write: fetch full post data to ensure we have complete data with all relationships
    // The update endpoint may return minimal data, so we fetch the full post
    const readAfterWriteId = this.getPostIdentifier(post) ?? postUlid;
    if (readAfterWriteId) {
      const fullPost = await this.getPostByUlid(readAfterWriteId, true);
      if (fullPost) {
        return fullPost;
      }
    }

    // Fallback to caching the update response if read-after-write fails
    await this.cachePost(post);
    return post;
  }

  /**
   * Delete a post.
   *
   * @param postUlid - ULID of the post to delete
   *
   * @example
   * ```typescript
   * await sdk.deletePost('01HX...');
   * ```
   *
   * @category Posts
   */
  async deletePost(postUlid: Ulid): Promise<void> {
    await this.client.delete(`/v1/posts/${encodeURIComponent(postUlid)}`);

    const cache = await this.cachePromise;
    await cache.deletePost(postUlid);
  }

  /**
   * Add a reaction to a post.
   *
   * @param postUlid - ULID of the post
   * @param reaction - Reaction emoji (e.g., '❤️', '🔥')
   *
   * @example
   * ```typescript
   * await sdk.addReaction('01HX...', '❤️');
   * ```
   *
   * @category Posts
   */
  async addReaction(postUlid: Ulid, reaction: string): Promise<void> {
    await this.client.post(`/v1/posts/${encodeURIComponent(postUlid)}/reactions`, {
      body: { reaction },
    });
    // Refresh engagement in IndexedDB cache
    await this.refreshPostEngagement(postUlid);
  }

  /**
   * Remove a reaction from a post.
   *
   * @param postUlid - ULID of the post
   * @param reaction - Reaction emoji to remove
   *
   * @category Posts
   */
  async removeReaction(postUlid: Ulid, reaction: string): Promise<void> {
    await this.client.delete(`/v1/posts/${encodeURIComponent(postUlid)}/reactions`, {
      body: { reaction },
    });
    // Refresh engagement in IndexedDB cache
    await this.refreshPostEngagement(postUlid);
  }

  /**
   * Refresh a single post's engagement data in the cache.
   *
   * @param postUlid - ULID of the post to refresh
   *
   * @category Posts
   */
  async refreshPostEngagement(postUlid: Ulid): Promise<void> {
    try {
      const engagement = await this.fetchEngagement([postUlid]);
      const postEngagement = engagement[postUlid];
      if (postEngagement) {
        await this.updateCachedEngagement(postUlid, postEngagement as Record<string, unknown>);
      }
    } catch {
      // Silently fail - cache update is not critical
    }
  }

  /**
   * Bookmark a post.
   *
   * @param postUlid - ULID of the post to bookmark
   *
   * @category Posts
   */
  async bookmarkPost(postUlid: Ulid): Promise<void> {
    await this.client.post(`/v1/posts/${encodeURIComponent(postUlid)}/bookmarks`);
    // Refresh engagement in IndexedDB cache
    await this.refreshPostEngagement(postUlid);
  }

  /**
   * Remove a bookmark from a post.
   *
   * @param postUlid - ULID of the post to unbookmark
   *
   * @category Posts
   */
  async unbookmarkPost(postUlid: Ulid): Promise<void> {
    await this.client.delete(`/v1/posts/${encodeURIComponent(postUlid)}/bookmarks`);
    // Refresh engagement in IndexedDB cache
    await this.refreshPostEngagement(postUlid);
  }

  /**
   * Share a post (increment share count).
   *
   * @param postUlid - ULID of the post to share
   *
   * @category Posts
   */
  async sharePost(postUlid: Ulid): Promise<void> {
    await this.client.post(`/v1/posts/${encodeURIComponent(postUlid)}/share`);
    // Refresh engagement in IndexedDB cache
    await this.refreshPostEngagement(postUlid);
  }

  /**
   * Upvote a post.
   *
   * @param postUlid - ULID of the post to upvote
   *
   * @category Posts
   */
  async upvotePost(postUlid: Ulid): Promise<void> {
    await this.client.post(`/v1/posts/${encodeURIComponent(postUlid)}/upvote`);
    // Refresh engagement in IndexedDB cache
    await this.refreshPostEngagement(postUlid);
  }

  /**
   * Vote on a poll attached to a post.
   * Updates the post's poll data in the Dexie cache after voting.
   * @param postUlid - The ULID of the post containing the poll
   * @param optionId - The ID of the poll option to vote for. Must be a
   *                   string because option IDs are 64-bit snowflakes
   *                   that exceed `Number.MAX_SAFE_INTEGER`.
   * @returns The updated poll data
   */
  async votePoll(postUlid: Ulid, optionId: string): Promise<Poll> {
    const response = await this.client.post<ApiEnvelope<Record<string, unknown>>>(
      `/v1/posts/${encodeURIComponent(postUlid)}/polls/vote`,
      { body: { optionId } },
    );
    const rawPoll = this.unwrap<Record<string, unknown>>(response);
    const poll = normalizePoll(rawPoll);

    // Update the post's poll in the cache
    await this.updateCachedPostPoll(postUlid, poll);

    return poll;
  }

  /**
   * Update the poll data for a cached post
   */
  private async updateCachedPostPoll(postUlid: Ulid, poll: Poll): Promise<void> {
    try {
      const cache = await this.cachePromise;
      const cachedPost = await cache.getPost(postUlid);
      if (cachedPost) {
        cachedPost.poll = poll;
        await cache.setPost(postUlid, cachedPost);
      }
    } catch {
      // Silently fail - cache update is not critical
    }
  }

  /**
   * Repost a post (simple repost without additional content)
   */
  async repost(postUlid: Ulid): Promise<Post> {
    const response = await this.client.post<ApiEnvelope<Post>>(
      `/v1/posts/${encodeURIComponent(postUlid)}/reposts`,
    );
    const post = this.unwrap<Post>(response);

    // Optimistically update cache: increment repostCount and set hasReposted
    const cache = await this.cachePromise;
    const cached = await cache.getPost(postUlid);
    if (cached) {
      const currentCount = cached.postEngagement?.repostCount ?? 0;
      const updated: Post = {
        ...cached,
        postEngagement: {
          ...cached.postEngagement,
          repostCount: currentCount + 1,
        },
        userEngagement: {
          ...(cached.userEngagement as Record<string, unknown> | undefined),
          hasReposted: true,
        },
      };
      updated._engagementHash = hashObject(extractEngagementData(updated as Record<string, unknown>));
      await cache.setPost(postUlid, updated);
    }

    // Read-after-write: fetch full repost data to ensure we have complete data with all relationships
    let fullPost: Post | null = null;
    const repostId = this.getPostIdentifier(post);
    if (repostId) {
      fullPost = await this.getPostByUlid(repostId, true);
    }

    await this.refreshPostEngagement(postUlid);

    if (fullPost) {
      return fullPost;
    }

    // Fallback to caching the response if read-after-write fails
    await this.cachePost(post);
    return post;
  }

  /**
   * Remove a repost
   */
  async unrepost(postUlid: Ulid): Promise<void> {
    await this.client.delete(`/v1/posts/${encodeURIComponent(postUlid)}/reposts`);

    // Optimistically update cache: decrement repostCount and clear hasReposted
    const cache = await this.cachePromise;
    const cached = await cache.getPost(postUlid);
    if (cached) {
      const currentCount = cached.postEngagement?.repostCount ?? 0;
      const updated: Post = {
        ...cached,
        postEngagement: {
          ...cached.postEngagement,
          repostCount: Math.max(0, currentCount - 1),
        },
        userEngagement: {
          ...(cached.userEngagement as Record<string, unknown> | undefined),
          hasReposted: false,
          hasRepostedWithComment: false,
        },
      };
      updated._engagementHash = hashObject(extractEngagementData(updated as Record<string, unknown>));
      await cache.setPost(postUlid, updated);
    }

    // Also refresh from server to reconcile
    await this.refreshPostEngagement(postUlid);
  }

  /**
   * Quote a post (repost with additional content)
   */
  async quotePost(postUlid: Ulid, content: string): Promise<Post> {
    const response = await this.client.post<ApiEnvelope<Post>>(
      `/v1/posts/${encodeURIComponent(postUlid)}/quote`,
      { body: { content } },
    );
    const post = this.unwrap<Post>(response);

    // Read-after-write: fetch full quote post data to ensure we have complete data with all relationships
    let fullPost: Post | null = null;
    const quoteId = this.getPostIdentifier(post);
    if (quoteId) {
      fullPost = await this.getPostByUlid(quoteId, true);
    }

    await this.refreshPostEngagement(postUlid);

    if (fullPost) {
      return fullPost;
    }

    // Fallback to caching the response if read-after-write fails
    await this.cachePost(post);
    return post;
  }

  /**
   * Get reposts of a post
   */
  async getReposts(postUlid: Ulid, cursor?: string | null): Promise<FeedPage> {
    const endpoint = `/v1/posts/${encodeURIComponent(postUlid)}/reposts`;
    return this.fetchFeedPage(cursor, endpoint, `reposts-${postUlid}`);
  }

  /**
   * Get quotes of a post
   */
  async getQuotes(postUlid: Ulid, cursor?: string | null): Promise<FeedPage> {
    const endpoint = `/v1/posts/${encodeURIComponent(postUlid)}/quotes`;
    return this.fetchFeedPage(cursor, endpoint, `quotes-${postUlid}`);
  }

  /**
   * Pin a post to profile
   */
  async pinPost(postUlid: Ulid): Promise<void> {
    await this.client.post(`/v1/posts/${encodeURIComponent(postUlid)}/pin`);
  }

  /**
   * Unpin a post from profile
   */
  async unpinPost(postUlid: Ulid): Promise<void> {
    await this.client.delete(`/v1/posts/${encodeURIComponent(postUlid)}/pin`);
  }

  // ---------------------------------------------------------------------------
  // Admin/Moderation actions
  // ---------------------------------------------------------------------------

  /**
   * Mark a post as sensitive (NSFW) or remove the sensitive flag.
   * Requires admin/moderator permissions.
   */
  async markPostSensitive(postUlid: Ulid, isSensitive: boolean): Promise<void> {
    const action = isSensitive ? "applyNSFW" : "removeNSFW";
    await this.client.post(`/moderation/post/action/${action}`, {
      body: {
        postULID: postUlid,
        action,
      },
    });
  }

  /**
   * Mark a post as trolling (web-only) or remove the trolling flag.
   * Requires admin/moderator permissions.
   */
  async markPostTrolling(postUlid: Ulid, isTrolling: boolean): Promise<void> {
    const action = isTrolling ? "applyTroll" : "removeTroll";
    await this.client.post(`/moderation/post/action/${action}`, {
      body: {
        postULID: postUlid,
        action,
      },
    });
  }

  /**
   * Delete a post using admin privileges.
   * Requires admin/moderator permissions.
   */
  async adminDeletePost(postUlid: Ulid): Promise<void> {
    await this.client.delete("/v1/moderation/post", {
      body: { ulid: postUlid },
    });

    // Remove from cache
    const cache = await this.cachePromise;
    await cache.deletePost(postUlid);
  }

  /**
   * Get users who liked a post
   */
  async getPostLikers(postUlid: Ulid, cursor?: string | null): Promise<ApiEnvelope<UserProfile[]>> {
    return this.client.get<ApiEnvelope<UserProfile[]>>(
      `/v1/posts/${encodeURIComponent(postUlid)}/likers`,
      { query: cursor ? { cursor } : undefined },
    );
  }

  /**
   * Get bookmarked posts for current user
   */
  async getBookmarks(cursor?: string | null): Promise<FeedPage> {
    return this.fetchFeedPage(cursor, "/v1/posts/bookmarks", "bookmarks");
  }

  /**
   * Get liked posts for current user
   */
  async getLikedPosts(cursor?: string | null): Promise<FeedPage> {
    return this.fetchFeedPage(cursor, "/v1/posts/liked", "liked-posts");
  }

  /**
   * Like a post (adds a 'like' reaction)
   */
  async likePost(postUlid: Ulid): Promise<void> {
    await this.addReaction(postUlid, "like");
  }

  /**
   * Unlike a post (removes the 'like' reaction)
   */
  async unlikePost(postUlid: Ulid): Promise<void> {
    await this.removeReaction(postUlid, "like");
  }

  async ratePost(postUlid: Ulid, rating: number): Promise<void> {
    await this.client.post(`/v1/posts/${encodeURIComponent(postUlid)}/ratings`, {
      body: { rating },
    });
    // Refresh engagement in IndexedDB cache (rating stats changed)
    await this.refreshPostEngagement(postUlid);
  }

  async removeRating(postUlid: Ulid): Promise<void> {
    await this.client.delete(`/v1/posts/${encodeURIComponent(postUlid)}/ratings`);
    // Refresh engagement in IndexedDB cache (rating stats changed)
    await this.refreshPostEngagement(postUlid);
  }

  /**
   * @deprecated Rating stats are now included in the SongResource/PostResource.
   * No need to call this endpoint separately - use the post data directly.
   */
  async getRatings(postUlid: Ulid): Promise<unknown> {
    return this.client.get(`/v1/posts/${encodeURIComponent(postUlid)}/ratings`);
  }

  /**
   * @deprecated User's rating is now included in the SongResource/PostResource as `userRating`.
   * No need to call this endpoint separately - use the post data directly.
   */
  async getMyRating(postUlid: Ulid): Promise<unknown> {
    return this.client.get(`/v1/posts/${encodeURIComponent(postUlid)}/ratings/me`);
  }

  async getRatingsBatch(postUlids: Ulid[]): Promise<unknown> {
    return this.client.post("/v1/posts/ratings/batch", { body: { ulids: postUlids } });
  }

  /**
   * Fetch the full engagement payload for specific posts.
   * Unlike `fetchEngagement()`, this bypasses the changed-only batching logic and
   * always returns the current `/v1/posts/engagement` response for the requested ULIDs.
   * Use this after explicit mutations when the caller needs authoritative counts immediately.
   *
   * @param postUlids - Array of post ULIDs to fetch engagement for
   * @returns Full engagement data keyed by ULID
   */
  async fetchEngagementSnapshot(postUlids: Ulid[]): Promise<Record<string, unknown>> {
    const uniqueUlids = [...new Set(postUlids.filter(Boolean))];
    if (uniqueUlids.length === 0) {
      return {};
    }

    const BATCH_SIZE = 40;
    const data: Record<string, unknown> = {};

    for (let i = 0; i < uniqueUlids.length; i += BATCH_SIZE) {
      const chunk = uniqueUlids.slice(i, i + BATCH_SIZE);
      const response = await this.client.post<ApiEnvelope<Record<string, unknown>>>(
        "/v1/posts/engagement",
        { body: { ulids: chunk } },
      );
      Object.assign(data, this.unwrap<Record<string, unknown>>(response));
    }

    await Promise.all(
      Object.entries(data).map(([ulid, engagement]) =>
        this.updateCachedEngagement(ulid as Ulid, engagement as Record<string, unknown>),
      ),
    );

    return data;
  }

  /**
   * Fetch engagement data for posts and update cache.
   * Debounced and single-flight - only one API call at a time.
   * Uses hash-based comparison to only update and return changed data.
   *
   * @param postUlids - Array of post ULIDs to fetch engagement for
   * @returns Only the engagement data that has changed (empty object if no changes)
   */
  async fetchEngagement(postUlids: Ulid[]): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      // Add ULIDs to the batch queue
      for (const ulid of postUlids) {
        this.engagementBatchQueue.add(ulid);
      }

      // Store the resolver with requested ULIDs
      this.engagementPendingResolvers.push({ ulids: postUlids, resolve, reject });

      // Clear existing timer
      if (this.engagementBatchTimer !== null) {
        clearTimeout(this.engagementBatchTimer);
      }

      // Debounce the actual API call
      this.engagementBatchTimer = setTimeout(() => {
        this.flushEngagementBatch();
      }, this.engagementBatchDelay);
    });
  }

  /**
   * Execute the batched engagement fetch.
   * Single-flight: if a request is already in progress, wait for it.
   */
  private async flushEngagementBatch(): Promise<void> {
    // If already in flight, the current resolvers will be handled when it completes
    if (this.engagementInFlight) {
      return;
    }

    // Capture current batch
    const ulidsToFetch = Array.from(this.engagementBatchQueue);
    const resolvers = [...this.engagementPendingResolvers];

    // Clear the queue
    this.engagementBatchQueue.clear();
    this.engagementPendingResolvers = [];
    this.engagementBatchTimer = null;

    if (ulidsToFetch.length === 0) {
      resolvers.forEach(({ resolve }) => resolve({}));
      return;
    }

    // Make the API call (single-flight)
    this.engagementInFlight = this.executeEngagementFetch(ulidsToFetch);

    try {
      const allChangedData = await this.engagementInFlight;

      // Resolve each caller with their relevant subset of changed data
      for (const { ulids, resolve } of resolvers) {
        const relevantData: Record<string, unknown> = {};
        for (const ulid of ulids) {
          if (allChangedData[ulid]) {
            relevantData[ulid] = allChangedData[ulid];
          }
        }
        resolve(relevantData);
      }
    } catch (err) {
      resolvers.forEach(({ reject }) => reject(err));
    } finally {
      this.engagementInFlight = null;

      // If more requests queued while we were fetching, flush again
      if (this.engagementBatchQueue.size > 0) {
        this.flushEngagementBatch();
      }
    }
  }

  /**
   * Execute the actual engagement API call and update cache.
   * Chunks requests into batches of 40 ULIDs max per API call.
   */
  private async executeEngagementFetch(postUlids: Ulid[]): Promise<Record<string, unknown>> {
    // Chunk ULIDs into batches of 40 max
    const BATCH_SIZE = 40;
    const chunks: Ulid[][] = [];
    for (let i = 0; i < postUlids.length; i += BATCH_SIZE) {
      chunks.push(postUlids.slice(i, i + BATCH_SIZE));
    }

    // Fetch chunks sequentially to avoid overwhelming the API
    const data: Record<string, unknown> = {};
    for (const chunk of chunks) {
      const response = await this.client.post<ApiEnvelope<Record<string, unknown>>>(
        "/v1/posts/engagement",
        { body: { ulids: chunk } },
      );
      const chunkData = this.unwrap<Record<string, unknown>>(response);
      Object.assign(data, chunkData);
    }

    // Track which posts actually changed
    const changedData: Record<string, unknown> = {};

    // Track posts that need full reload due to updatedAt change
    const postsToReload: Ulid[] = [];

    // Update cache with engagement data for each post
    const cache = await this.cachePromise;
    for (const [ulid, engagementData] of Object.entries(data)) {
      if (!engagementData || typeof engagementData !== 'object') continue;

      const engagement = engagementData as Record<string, unknown>;

      // Get existing post from cache
      const existingPost = await cache.getPost(ulid);

      // Check if post's updatedAt has changed - if so, reload the full post
      const incomingUpdatedAt = engagement.updatedAt as string | undefined;
      const cachedUpdatedAt = existingPost?.updatedAt;
      if (existingPost && incomingUpdatedAt && cachedUpdatedAt && incomingUpdatedAt !== cachedUpdatedAt) {
        // Post content has changed, mark for full reload
        postsToReload.push(ulid);
        changedData[ulid] = engagementData;
        continue;
      }

      // Generate hash of the new engagement data using the same extraction as normalizePost
      const newHash = hashObject(extractEngagementData(engagement));

      // Check if engagement data has changed by comparing hashes
      if (existingPost?._engagementHash === newHash) {
        // Data hasn't changed, skip update
        continue;
      }

      // Data has changed - mark as changed for return value
      changedData[ulid] = engagementData;

      if (existingPost) {
        // Merge engagement data into post
        const updatedPost: Post = {
          ...existingPost,
          postEngagement: {
            ...existingPost.postEngagement,
            ...(engagement.postEngagement as Record<string, unknown> || {}),
          },
        };

        // Merge userReaction
        if (engagement.userReaction !== undefined) {
          (updatedPost as Record<string, unknown>).userReaction = engagement.userReaction;
        }

        // Normalize and merge rating stats
        const ratingStats = engagement.ratingStats as Record<string, unknown> | undefined;
        if (ratingStats) {
          (updatedPost as Record<string, unknown>).ratingStats = {
            average: ratingStats.average_rating ?? ratingStats.average,
            total: ratingStats.total_ratings ?? ratingStats.total,
            distribution: ratingStats.rating_distribution ?? ratingStats.distribution,
          };
          (updatedPost as Record<string, unknown>).averageRating = ratingStats.average_rating ?? ratingStats.average;
          (updatedPost as Record<string, unknown>).ratingCount = ratingStats.total_ratings ?? ratingStats.total;
        }

        // Merge userRating
        if (engagement.userRating !== undefined) {
          (updatedPost as Record<string, unknown>).userRating = engagement.userRating;
        }

        // Merge other engagement fields
        if (engagement.isDeleted !== undefined) {
          (updatedPost as Record<string, unknown>).isDeleted = engagement.isDeleted;
        }
        if (engagement.isHidden !== undefined) {
          (updatedPost as Record<string, unknown>).isHidden = engagement.isHidden;
        }
        if (engagement.isSensitive !== undefined) {
          (updatedPost as Record<string, unknown>).isSensitive = engagement.isSensitive;
        }
        if (engagement.otherRepostUsers !== undefined) {
          (updatedPost as Record<string, unknown>).otherRepostUsers = engagement.otherRepostUsers;
        }

        // Recalculate hash after merging
        updatedPost._engagementHash = hashObject(extractEngagementData(updatedPost as Record<string, unknown>));

        // Update cache
        await cache.setPost(ulid, updatedPost);
      }
    }

    // Reload posts that have different updatedAt (post content changed)
    if (postsToReload.length > 0) {
      // Fetch full post data for posts with changed updatedAt
      await this.fetchPostsBatch(postsToReload);
    }

    return changedData;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Notifications
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Fetch notifications for the current user.
   *
   * Supports cursor-based pagination and filtering by type.
   *
   * @param params - Optional query parameters
   * @param params.cursor - Cursor for pagination (ULID of last notification)
   * @param params.limit - Maximum notifications to return
   * @param params.type - Filter by notification type
   * @param params.unreadOnly - Only return unread notifications
   * @returns Promise resolving to paginated notifications
   *
   * @example
   * ```typescript
   * const response = await sdk.getNotifications({ limit: 20, unreadOnly: true });
   * const notifications = sdk.unwrap(response);
   * ```
   *
   * @category Notifications
   */
  async getNotifications(params?: {
    cursor?: string;
    limit?: number;
    type?: string;
    unreadOnly?: boolean;
  }): Promise<ApiEnvelope<unknown>> {
    const query: Record<string, unknown> = {};
    if (params?.cursor) query.cursor = params.cursor;
    if (params?.limit) query.limit = params.limit;
    if (params?.type) query.type = params.type;
    if (params?.unreadOnly) query.unread_only = params.unreadOnly;

    return this.client.get<ApiEnvelope<unknown>>("/v1/users/me/notifications", { query });
  }

  /**
   * Get notification counts (total, read, unread, seen, unseen).
   *
   * Uses request deduplication to prevent multiple simultaneous API calls.
   *
   * @returns Promise resolving to notification count breakdown
   *
   * @example
   * ```typescript
   * const counts = await sdk.getNotificationCounts();
   * console.log(`${counts.read_count_false} unread notifications`);
   * ```
   *
   * @category Notifications
   */
  async getNotificationCounts(): Promise<{
    total_count: number;
    read_count: number;
    read_count_false: number;
    seen_count: number;
    seen_count_false: number;
  }> {
    // If a request is already in flight, return the same promise
    if (this.notificationCountsInFlight) {
      this.log('🔔 SDK: Reusing in-flight notification counts request');
      return this.notificationCountsInFlight;
    }

    this.log('🔔 SDK: Starting new notification counts request');

    // Create new request and track it
    this.notificationCountsInFlight = (async () => {
      try {
        const response = await this.client.get<ApiEnvelope<{
          total_count: number;
          read_count: number;
          read_count_false: number;
          seen_count: number;
          seen_count_false: number;
        }>>("/v1/users/me/notifications/count");
        return this.unwrap(response);
      } finally {
        // Clear in-flight tracker when request completes (success or error)
        this.notificationCountsInFlight = null;
      }
    })();

    return this.notificationCountsInFlight;
  }

  /**
   * Get unread notification count (convenience method).
   *
   * @returns Promise resolving to the number of unread notifications
   *
   * @category Notifications
   */
  async getUnreadNotificationCount(): Promise<number> {
    const counts = await this.getNotificationCounts();
    return counts.read_count_false;
  }

  /**
   * Mark specific notifications as read.
   *
   * @param notificationIds - Array of notification IDs to mark as read
   *
   * @category Notifications
   */
  async markNotificationsRead(notificationIds: string[]): Promise<void> {
    await this.client.post("/v1/users/me/notifications/markRead", {
      body: { notificationIds },
    });
  }

  /**
   * Mark a single notification as read.
   *
   * @param notificationId - The notification ID to mark as read
   *
   * @category Notifications
   */
  async markNotificationRead(notificationId: string): Promise<void> {
    await this.markNotificationsRead([notificationId]);
  }

  /**
   * Mark all notifications as read.
   *
   * @param lastNotificationId - Optional: only mark notifications up to this ID
   *
   * @category Notifications
   */
  async markAllNotificationsRead(lastNotificationId?: string): Promise<void> {
    await this.client.post("/v1/users/me/notifications/markAllRead", {
      body: lastNotificationId ? { lastNotificationId } : {},
    });
  }

  /**
   * Delete notifications by their IDs.
   *
   * @param notificationIds - Array of notification ULIDs to delete
   *
   * @category Notifications
   */
  async deleteNotifications(notificationIds: string[]): Promise<void> {
    await this.client.delete("/v1/users/me/notifications/delete", {
      body: { notificationIds },
    });
  }

  /**
   * Delete a single notification by ID.
   *
   * @param notificationId - The notification ULID to delete
   *
   * @category Notifications
   */
  async deleteNotification(notificationId: string): Promise<void> {
    await this.deleteNotifications([notificationId]);
  }

  // ---------------------------------------------------------------------------
  // Comments
  // ---------------------------------------------------------------------------

  async fetchComments(params: {
    ulid: Ulid;
    perPage?: number;
    sortBy?: string;
    cursor?: string | null;
  }): Promise<{
    comments: Post[];
    nextCursor?: string | null;
    hasMore: boolean;
  }> {
    const { ulid, perPage = 20, sortBy = "newest", cursor } = params;

    const payload: Record<string, unknown> = {
      ulid,
      perPage,
      sortBy,
    };
    if (cursor) {
      payload.cursor = cursor;
    }

    const response = await this.client.post<ApiEnvelope<any>>("/v1/comments", {
      body: payload,
    });

    const data = (response as any).data ?? response;
    const commentData = Array.isArray(data) ? data : data?.data || [];

    if (!Array.isArray(commentData) || commentData.length === 0) {
      const cursor = (response as any).nextCursor ?? (response as any).next_cursor ?? data?.nextCursor ?? data?.next_cursor;
      return {
        comments: [],
        nextCursor: cursor,
        hasMore: Boolean(cursor),
      };
    }

  // Use comment data directly from /v1/comments response
  // This avoids cache issues with reaction counts and visibility problems
  const comments: Post[] = commentData
    .filter((comment: any) => comment?.ulid)
    .map((comment: any) => this.normalizePost(comment as Post));


    // Hydrate user profiles into cache (UI will look them up reactively)
    // Extract userId from the hydrated comments (Post objects), not the raw commentData
    const hints = comments
      .map((comment) => ({
        userId: comment.userId,
        userUpdatedAt: comment.userUpdatedAt,
      }))
      .filter((h) => h.userId);

    await this.hydrateUsersFromHints(hints as any[]);

    // Return comments with userId - UI components will reactively look up user data

    const nextCursor = (response as any).nextCursor ?? (response as any).next_cursor ?? data?.nextCursor ?? data?.next_cursor;
    return {
      comments,
      nextCursor,
      hasMore: Boolean(nextCursor),
    };
  }

  /**
   * Create a comment on a post.
   *
   * @param payload - Fields accepted by {@code PUT /v1/comments} (for example {@code parentId}, {@code body},
   *   {@code images}, {@code openGraph}, {@code embedUrl}, {@code title}). The body is forwarded as-is, like
   *   {@link createPost}.
   *
   * @category Comments
   */
  async createComment(payload: Record<string, unknown>): Promise<Post> {
    const response = await this.client.put<ApiEnvelope<Post>>("/v1/comments", {
      body: payload,
    });

    const comment = this.unwrap<Post>(response);

    // Read-after-write: fetch full comment data to ensure we have complete data with all relationships
    let fullComment: Post | null = null;
    const commentId = this.getPostIdentifier(comment);
    if (commentId) {
      fullComment = await this.getPostByUlid(commentId, true);
    }

    const parentId = payload.parentId;
    if (typeof parentId === "string" && parentId.length > 0) {
      await this.refreshPostEngagement(parentId);
    }

    if (fullComment) {
      return fullComment;
    }

    // Fallback to caching the create response if read-after-write fails
    await this.cachePost(comment);
    return comment;
  }

  async deleteComment(commentUlid: Ulid, parentId?: Ulid): Promise<void> {
    // If parentId not provided, try to get it from cache before deleting
    let parentUlid = parentId;
    if (!parentUlid) {
      const cache = await this.cachePromise;
      const cachedComment = await cache.getPost(commentUlid);
      if (cachedComment?.parentId && typeof cachedComment.parentId === "string") {
        parentUlid = cachedComment.parentId;
      }
    }

    await this.client.delete(`/v1/posts/${encodeURIComponent(commentUlid)}`);
    const cache = await this.cachePromise;
    await cache.deletePost(commentUlid);

    // Refresh parent post engagement (comment count changed)
    if (parentUlid) {
      await this.refreshPostEngagement(parentUlid);
    }
  }

  /**
   * Get comments for a post (convenience wrapper)
   */
  async getPostComments(
    postUlid: Ulid,
    cursor?: string | null
  ): Promise<{ posts: Post[]; nextCursor?: string | null }> {
    const result = await this.fetchComments({
      ulid: postUlid,
      cursor: cursor ?? undefined,
    });
    return {
      posts: result.comments,
      nextCursor: result.nextCursor,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Playlists
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Get playlists for a specific user by their username.
   *
   * @param username - The username of the user whose playlists to fetch
   * @param params - Optional query parameters for filtering/pagination
   * @returns Promise resolving to an array of playlists
   *
   * @example
   * ```typescript
   * const response = await sdk.getPlaylists('johndoe');
   * const playlists = sdk.unwrap(response);
   * playlists.forEach(playlist => console.log(playlist.name));
   * ```
   *
   * @category Playlists
   */
  async getPlaylists(username: string, params?: Record<string, unknown>): Promise<ApiEnvelope<Playlist[]>> {
    return this.client.get<ApiEnvelope<Playlist[]>>(
      `/v1/playlist/${encodeURIComponent(username)}/feed`,
      { query: params },
    );
  }

  /**
   * Get public/promoted playlists for the Explore section.
   *
   * Returns playlists that have been promoted by users with Administrator/Creator badges.
   * These are curated playlists shown in the Explore area of the application.
   *
   * @returns Promise resolving to an array of promoted playlists
   *
   * @example
   * ```typescript
   * const response = await sdk.getPublicPlaylists();
   * const playlists = sdk.unwrap(response);
   * ```
   *
   * @category Playlists
   */
  async getPublicPlaylists(): Promise<ApiEnvelope<Playlist[]>> {
    return this.client.get<ApiEnvelope<Playlist[]>>("/v1/explore/playlists");
  }

  /**
   * Get playlists for the timeline feed.
   *
   * When myStuff is true, returns playlists from followed users.
   * Otherwise returns recent public playlists.
   *
   * @param myStuff - If true, returns playlists only from followed users
   * @returns Promise resolving to an array of playlists
   *
   * @example
   * ```typescript
   * // Get public playlists for timeline
   * const publicPlaylists = await sdk.getTimelinePlaylists();
   *
   * // Get playlists from followed users only
   * const myPlaylists = await sdk.getTimelinePlaylists(true);
   * ```
   *
   * @category Playlists
   */
  async getTimelinePlaylists(myStuff = false): Promise<ApiEnvelope<Playlist[]>> {
    const params = new URLSearchParams();
    if (myStuff) {
      params.set("my_stuff", "true");
    }
    const queryString = params.toString();
    const url = queryString ? `/v1/playlists/timeline?${queryString}` : "/v1/playlists/timeline";
    return this.client.get<ApiEnvelope<Playlist[]>>(url);
  }

  /**
   * Get featured artists for the Explore section.
   *
   * Returns artists ordered by sort_order (ascending).
   * Backend returns ULIDs, SDK hydrates full user profiles from IndexedDB cache or API.
   *
   * @returns Promise resolving to an array of featured artist profiles
   *
   * @example
   * ```typescript
   * const artists = await sdk.getFeaturedArtists();
   * artists.forEach(artist => console.log(artist.username));
   * ```
   *
   * @category Playlists
   */
  async getFeaturedArtists(): Promise<UserProfile[]> {
    // Get ULIDs from backend
    const response = await this.client.get<ApiEnvelope<Ulid[]>>("/v1/explore/featured-artists");
    const userUlids = this.unwrap<Ulid[]>(response);

    if (!userUlids || userUlids.length === 0) {
      return [];
    }

    // Hydrate profiles from cache/API
    await Promise.all(
      userUlids.map(ulid => this.fetchUserProfileById(ulid))
    );

    // Retrieve hydrated profiles from cache in original order
    const cache = await this.cachePromise;
    const profiles: UserProfile[] = [];
    for (const ulid of userUlids) {
      const profile = await cache.getUser(ulid);
      if (profile) {
        profiles.push(profile);
      }
    }

    return profiles;
  }

  /**
   * Check if a user is featured.
   *
   * Used to determine menu option visibility for admin actions.
   *
   * @param userUlid - The user ULID to check
   * @returns Promise resolving to is_featured status and ends_at date if applicable
   *
   * @example
   * ```typescript
   * const status = await sdk.checkFeaturedArtist('01HQ...');
   * if (status.is_featured) {
   *   console.log('Featured until:', status.ends_at);
   * }
   * ```
   *
   * @category Playlists
   */
  async checkFeaturedArtist(userUlid: string): Promise<{ is_featured: boolean; ends_at?: string | null }> {
    return this.client.get<{ is_featured: boolean; ends_at?: string | null }>(`/v1/featured-artists/${userUlid}/check`);
  }

  /**
   * Add a user to featured artists (admin only).
   *
   * Requires admin privileges. Featured artists appear in the Explore section.
   *
   * @param userUlid - The user ULID to add
   * @param endsAt - Optional end date for the featured status (ISO 8601 format)
   * @returns Promise resolving to the updated user profile
   *
   * @example
   * ```typescript
   * // Feature indefinitely
   * await sdk.addFeaturedArtist('01HQ...');
   *
   * // Feature until specific date
   * await sdk.addFeaturedArtist('01HQ...', '2025-12-31T23:59:59Z');
   * ```
   *
   * @category Playlists
   */
  async addFeaturedArtist(userUlid: string, endsAt?: string): Promise<ApiEnvelope<UserProfile>> {
    return this.client.post<ApiEnvelope<UserProfile>>("/v1/featured-artists", {
      body: { user_ulid: userUlid, ends_at: endsAt },
    });
  }

  /**
   * Remove a user from featured artists (admin only).
   *
   * Requires admin privileges.
   *
   * @param userUlid - The user ULID to remove from featured
   * @returns Promise resolving to confirmation message
   *
   * @example
   * ```typescript
   * await sdk.removeFeaturedArtist('01HQ...');
   * ```
   *
   * @category Playlists
   */
  async removeFeaturedArtist(userUlid: string): Promise<{ message: string }> {
    return this.client.delete<{ message: string }>(`/v1/featured-artists/${userUlid}`);
  }

  /**
   * Get a single playlist by its ULID.
   *
   * @param playlistId - The playlist ULID
   * @param shuffle - If true, returns songs in shuffled order (promoted playlists auto-shuffle daily)
   * @returns Promise resolving to the playlist with its songs
   *
   * @example
   * ```typescript
   * // Get playlist in original order
   * const response = await sdk.getPlaylist('01HQ...');
   * const playlist = sdk.unwrap(response);
   *
   * // Get playlist with shuffled songs
   * const shuffled = await sdk.getPlaylist('01HQ...', true);
   * ```
   *
   * @category Playlists
   */
  async getPlaylist(playlistId: string, shuffle?: boolean): Promise<ApiEnvelope<Playlist>> {
    const query = shuffle !== undefined ? { shuffle: shuffle ? 'true' : 'false' } : {};
    return this.client.get<ApiEnvelope<Playlist>>(
      `/v1/playlist/${encodeURIComponent(playlistId)}`,
      { query },
    );
  }

  /**
   * Read-after-write helper for playlist creation. Extracts the new
   * playlist's id from the create response and refetches via getPlaylist
   * to populate computed/relational fields. Falls back to the create
   * response if the id is missing or refetch fails — best-effort.
   * @internal
   */
  private async refetchPlaylistOrFallback(
    created: ApiEnvelope<Playlist>,
  ): Promise<ApiEnvelope<Playlist>> {
    const playlist = this.unwrap<Playlist>(created);
    const id = (playlist as { ulid?: string; id?: string })?.ulid
      || (playlist as { ulid?: string; id?: string })?.id;
    if (!id) return created;
    try {
      return await this.getPlaylist(id);
    } catch (err) {
      this.log("[SDK] createPlaylist read-after-write failed, returning create response:", err);
      return created;
    }
  }

  /**
   * Create a new playlist.
   *
   * Performs read-after-write: after the POST succeeds, refetches the
   * playlist via getPlaylist so the returned envelope contains the fully
   * hydrated record (server-computed fields, normalized URLs, etc.).
   *
   * @param payload - Playlist creation data including name, description, isPublic
   * @returns Promise resolving to the hydrated created playlist
   *
   * @example
   * ```typescript
   * const response = await sdk.createPlaylist({
   *   name: 'My Favorites',
   *   description: 'Collection of my favorite songs',
   *   isPublic: true
   * });
   * const playlist = sdk.unwrap(response);
   * ```
   *
   * @category Playlists
   */
  async createPlaylist(payload: Record<string, unknown>): Promise<ApiEnvelope<Playlist>> {
    const created = await this.client.post<ApiEnvelope<Playlist>>("/v1/playlist/add", { body: payload });
    return this.refetchPlaylistOrFallback(created);
  }

  /**
   * Create a new song playlist (audio-only). Automatically sets type to 'SONG'.
   * Use this for sites that have both songs and videos to ensure correct playlist type.
   *
   * @param payload - Playlist configuration (name, description, isPublic)
   * @returns Promise resolving to the created playlist
   *
   * @example
   * ```typescript
   * const response = await sdk.createSongPlaylist({
   *   name: 'My Favorites',
   *   description: 'Collection of my favorite songs',
   *   isPublic: true
   * });
   * const playlist = sdk.unwrap(response);
   * ```
   *
   * @category Playlists
   */
  async createSongPlaylist(payload: {
    name: string;
    description?: string;
    isPublic?: boolean;
    isPrivate?: boolean;
  }): Promise<ApiEnvelope<Playlist>> {
    const created = await this.client.post<ApiEnvelope<Playlist>>("/v1/playlist/add", {
      body: { ...payload, type: "SONG" },
    });
    return this.refetchPlaylistOrFallback(created);
  }

  /**
   * Update an existing playlist (name, description, isPublic, etc).
   *
   * @param playlistId - The playlist ULID to update
   * @param payload - Fields to update (name, description, isPublic, coverUrl)
   * @returns Promise resolving to the updated playlist
   *
   * @example
   * ```typescript
   * await sdk.updatePlaylist('01HQ...', {
   *   name: 'Updated Name',
   *   description: 'New description'
   * });
   * ```
   *
   * @category Playlists
   */
  async updatePlaylist(
    playlistId: string,
    payload: Record<string, unknown>,
  ): Promise<ApiEnvelope<Playlist>> {
    await this.client.patch<ApiEnvelope<Playlist>>(
      `/v1/playlist/${encodeURIComponent(playlistId)}`,
      { body: payload },
    );
    // Read-after-write: caller wants the canonical post-update playlist
    // (server may compute fields, normalize fields, recalc counts).
    try {
      return await this.getPlaylist(playlistId);
    } catch (err) {
      this.log("[SDK] updatePlaylist read-after-write failed:", err);
      throw err;
    }
  }

  /**
   * Delete a playlist.
   *
   * @param playlistId - The playlist ULID to delete
   * @returns Promise that resolves when the playlist is deleted
   *
   * @example
   * ```typescript
   * await sdk.deletePlaylist('01HQ...');
   * ```
   *
   * @category Playlists
   */
  async deletePlaylist(playlistId: string): Promise<void> {
    await this.client.delete(`/v1/playlist/${encodeURIComponent(playlistId)}`);
  }

  /**
   * Upload a cover image for a playlist.
   *
   * Uses S3 multipart upload to tmp/ location, returns URL for use with updatePlaylist.
   *
   * @param playlistId - The playlist ID (used for S3 path organization)
   * @param file - The image file to upload (File or Blob)
   * @param userUlid - The user's ULID (required for S3 tmp path)
   * @returns Promise resolving to the S3 URL of the uploaded image
   *
   * @example
   * ```typescript
   * const coverUrl = await sdk.uploadPlaylistCoverImage(
   *   '01HQ...',
   *   imageFile,
   *   user.ulid
   * );
   * await sdk.updatePlaylist('01HQ...', { coverUrl });
   * ```
   *
   * @category Playlists
   */
  async uploadPlaylistCoverImage(
    playlistId: string,
    file: File | Blob,
    userUlid: string,
  ): Promise<string> {
    // Convert Blob to File if needed (for uploadMediaFile compatibility)
    const fileToUpload = file instanceof File
      ? file
      : new File([file], `playlist-cover-${playlistId}.jpg`, { type: file.type || 'image/jpeg' });

    const result = await this.uploadMediaFile(fileToUpload, {
      userUlid,
      mediaType: 'image',
    });

    return result.url;
  }

  /**
   * Add songs to a playlist.
   *
   * The media array should contain objects with id (song ULID) and order (position).
   *
   * @param playlistId - The playlist ULID to add songs to
   * @param songs - Array of song objects with id (ULID) and optional order (position)
   * @returns Promise resolving to the updated playlist
   *
   * @example
   * ```typescript
   * await sdk.addPlaylistSongs('01HQ...', [
   *   { id: 'song1ulid', order: 0 },
   *   { id: 'song2ulid', order: 1 }
   * ]);
   * ```
   *
   * @category Playlists
   */
  async addPlaylistSongs(
    playlistId: string,
    songs: Array<{ id: Ulid; order?: number }>,
  ): Promise<ApiEnvelope<Playlist>> {
    return this.client.patch<ApiEnvelope<Playlist>>(
      `/v1/playlist/${encodeURIComponent(playlistId)}/media`,
      { body: { media: songs } },
    );
  }

  /**
   * Remove a song from a playlist.
   *
   * @param playlistId - The playlist ULID to remove from
   * @param songUlid - The song ULID to remove
   * @returns Promise resolving to the updated playlist
   *
   * @example
   * ```typescript
   * await sdk.removePlaylistSong('01HQ...', 'songUlid123');
   * ```
   *
   * @category Playlists
   */
  async removePlaylistSong(
    playlistId: string,
    songUlid: Ulid,
  ): Promise<ApiEnvelope<Playlist>> {
    return this.client.delete<ApiEnvelope<Playlist>>(
      `/v1/playlist/${encodeURIComponent(playlistId)}/media`,
      { body: { ulids: [songUlid] } },
    );
  }

  /**
   * Reorder songs in a playlist by providing an ordered array of song ULIDs.
   * Each item contains the song ID and its new order position.
   */
  async reorderPlaylistSongs(
    playlistId: string,
    songs: Array<{ id: Ulid; order: number }>,
  ): Promise<ApiEnvelope<Playlist>> {
    return this.client.patch<ApiEnvelope<Playlist>>(
      `/v1/playlist/${encodeURIComponent(playlistId)}/media`,
      { body: { media: songs, is_reorder: true } },
    );
  }

  /**
   * Promote a playlist to Explore (make it public/featured).
   * Requires user to have appropriate permissions (Administrator/Creator badges).
   */
  async promotePlaylist(playlistId: string): Promise<ApiEnvelope<{ message: string }>> {
    return this.client.post<ApiEnvelope<{ message: string }>>(
      `/v1/playlists/${encodeURIComponent(playlistId)}/promote`,
    );
  }

  /**
   * Remove a playlist from Explore (unpromote/unfeature it).
   */
  async unpromotePlaylist(playlistId: string): Promise<ApiEnvelope<{ message: string }>> {
    return this.client.post<ApiEnvelope<{ message: string }>>(
      `/v1/playlists/${encodeURIComponent(playlistId)}/unpromote`,
    );
  }

  /**
   * Check if the current user can promote playlists to Explore.
   * Returns whether the user has Administrator or Creator badges.
   */
  async canPromotePlaylist(): Promise<ApiEnvelope<{ can_promote: boolean; promotion_badges: string[] }>> {
    return this.client.get<ApiEnvelope<{ can_promote: boolean; promotion_badges: string[] }>>(
      '/v1/playlists/can-promote',
    );
  }

  /**
   * Check if the current user can manage (edit) public playlists in Explore.
   * Returns true if user has Administrator badge.
   */
  async canManagePublicPlaylists(): Promise<ApiEnvelope<{ can_manage: boolean }>> {
    return this.client.get<ApiEnvelope<{ can_manage: boolean }>>(
      '/v1/playlists/can-manage',
    );
  }

  // ---------------------------------------------------------------------------
  // Radio Stations
  // ---------------------------------------------------------------------------

  /**
   * Get all radio stations (active for listeners, all for admins).
   *
   * @param options - Optional filters
   * @param options.state - Filter by state ('draft', 'active', 'inactive')
   * @param options.featured - Filter by featured status
   * @returns Promise resolving to array of radio stations
   *
   * @category Radio Stations
   */
  async getRadioStations(options?: { state?: string; featured?: boolean }): Promise<ApiEnvelope<Playlist[]>> {
    const queryParams: Record<string, string> = {};
    if (options?.state) {
      queryParams.state = options.state;
    }
    if (options?.featured !== undefined) {
      queryParams.featured = options.featured ? '1' : '0';
    }
    const query = Object.keys(queryParams).length > 0 ? { query: queryParams } : undefined;
    return this.client.get<ApiEnvelope<Playlist[]>>('/v1/radio-stations', query);
  }

  /**
   * Get a single radio station by ULID.
   *
   * @param ulid - Radio station ULID
   * @param includeTracks - Whether to include track list (admin only, or for active stations)
   * @returns Promise resolving to radio station data
   *
   * @category Radio Stations
   */
  async getRadioStation(ulid: string, includeTracks = false): Promise<ApiEnvelope<Playlist> & { start_position?: number; total_tracks?: number }> {
    const query = includeTracks ? { query: { include_tracks: true } } : undefined;
    // The response includes start_position and total_tracks at the top level (from ->additional())
    const response = await this.client.get<ApiEnvelope<Playlist> & { start_position?: number; total_tracks?: number }>(`/v1/radio-stations/${encodeURIComponent(ulid)}`, query);
    
    // If tracks are included, process them like feed routes (handle FeedResourceCollection format)
    if (includeTracks && response.data) {
      const station = response.data as any;
      
      // Handle FeedResourceCollection format: tracks may be { data: [...] } or just [...]
      let tracksData = station.tracks || station.songs || [];
      
      // Extract data array if wrapped in FeedResourceCollection format
      if (tracksData && typeof tracksData === 'object' && 'data' in tracksData && Array.isArray(tracksData.data)) {
        tracksData = tracksData.data;
      }
      
      // Process tracks similar to fetchFeedPage - check if they're full posts or feed items
      if (Array.isArray(tracksData) && tracksData.length > 0) {
        const firstItem = tracksData[0];
        // Check if this is a FeedResource (metadata only) vs full PostResource
        // FeedResource has: ulid, type, updatedAt, userId, commentCount, etc. but NO content fields
        // PostResource has: title, body, streamUrl, audio, images, etc.
        // If it only has FeedResource fields (ulid, type, updatedAt, userId, etc.) and NO content fields, it needs hydration
        const feedResourceFields = ['ulid', 'type', 'updatedAt', 'updatedAtEpoch', 'userId', 'userUpdatedAt', 'userUpdatedAtEpoch', 'lastActiveAt', 'groupUlid', 'groupName', 'commentCount', 'parentUlid'];
        const contentFields = ['title', 'body', 'content', 'song_title', 'songTitle', 'streamUrl', 'audio', 'images', 'attachments', 'audios'];
        
        const hasOnlyFeedFields = firstItem && feedResourceFields.some(field => field in firstItem);
        const hasContentFields = firstItem && contentFields.some(field => 
          field in firstItem && firstItem[field] !== null && firstItem[field] !== undefined
        );
        
        // If it has feed fields but NO content fields, it's a FeedResource and needs hydration
        const needsHydration = hasOnlyFeedFields && !hasContentFields;
        
        this.log(`[SDK] getRadioStation: tracksData.length=${tracksData.length}, needsHydration=${needsHydration}, hasOnlyFeedFields=${hasOnlyFeedFields}, hasContentFields=${hasContentFields}, firstItem keys=${firstItem ? Object.keys(firstItem).join(',') : 'null'}`);
        this.log(`[SDK] getRadioStation: First item analysis:`, {
          ulid: firstItem?.ulid,
          hasOnlyFeedFields,
          hasContentFields,
          needsHydration,
          keys: firstItem ? Object.keys(firstItem) : [],
        });
        
        if (needsHydration) {
          // Tracks are feed items (just ULIDs + metadata) - need to hydrate
          this.log(`[SDK] getRadioStation: 🔥 HYDRATION NEEDED - calling fetchPostsBatch...`);
          const ulids = tracksData.map((item: any) => item.ulid).filter(Boolean);
          this.log(`[SDK] getRadioStation: Detected feed items, extracting ${ulids.length} ULIDs for hydration`);
          
          if (ulids.length > 0) {
            try {
              this.log(`[SDK] getRadioStation: Calling fetchPostsBatch with ${ulids.length} ULIDs...`);
              const hydrated = await this.fetchPostsBatch(ulids);
              this.log(`[SDK] getRadioStation: fetchPostsBatch returned ${Object.keys(hydrated).length} posts`);

              const hydratedTracks = ulids
                .map((id: string) => hydrated[id])
                .filter(Boolean) as Post[];

              this.log(`[SDK] getRadioStation: Mapped ${hydratedTracks.length} hydrated tracks from ${ulids.length} ULIDs`);
              this.log(`[SDK] getRadioStation: Mapped ${hydratedTracks.length} hydrated tracks`, {
                firstTrack: hydratedTracks[0] ? {
                  ulid: hydratedTracks[0].ulid,
                  title: hydratedTracks[0].title,
                  hasAudio: !!(hydratedTracks[0] as any).audio,
                  audioLength: (hydratedTracks[0] as any).audio?.length,
                  hasStreamUrl: !!(hydratedTracks[0] as any).streamUrl,
                  keys: Object.keys(hydratedTracks[0]).slice(0, 15),
                } : null,
              });

              // Replace tracks with hydrated posts
              station.tracks = hydratedTracks;
              station.songs = hydratedTracks; // Also update songs for compatibility
            } catch (error) {
              this.log(`[SDK] getRadioStation: Error hydrating tracks: ${error}`);
              console.error('[SDK] getRadioStation: Error hydrating tracks:', error);
              // Fallback: set empty tracks
              station.tracks = [];
              station.songs = [];
            }
          } else {
            this.log(`[SDK] getRadioStation: No ULIDs found in tracksData`);
            station.tracks = [];
            station.songs = [];
          }
        } else {
          // Tracks are full post objects - normalize them
          this.log(`[SDK] getRadioStation: Tracks are full posts, normalizing ${tracksData.length} items`);
          const normalizedTracks = tracksData.map((item: any) => this.normalizePost(item)).filter(Boolean) as Post[];
          this.log(`[SDK] getRadioStation: Normalized ${normalizedTracks.length} tracks`);
          station.tracks = normalizedTracks;
          station.songs = normalizedTracks; // Also update songs for compatibility
        }
      } else {
        // No tracks or invalid format
        this.log(`[SDK] getRadioStation: No tracks or invalid format, tracksData=${tracksData}`);
        station.tracks = [];
        station.songs = [];
      }
    }
    
    return response;
  }

  /**
   * Create a new radio station (Admin only).
   *
   * @param payload - Radio station creation data
   * @returns Promise resolving to the created radio station
   *
   * @category Radio Stations
   */
  async createRadioStation(payload: {
    name: string;
    description?: string;
    cover_image?: string;
  }): Promise<ApiEnvelope<Playlist>> {
    const created = await this.client.post<ApiEnvelope<Playlist>>('/v1/radio-stations', { body: payload });
    // Read-after-write: refetch via getRadioStation so the envelope contains
    // the canonical record (computed fields, normalized cover URL, etc.).
    const station = this.unwrap<Playlist>(created);
    const ulid = (station as { ulid?: string; id?: string })?.ulid
      || (station as { ulid?: string; id?: string })?.id;
    if (!ulid) return created;
    try {
      // getRadioStation returns ApiEnvelope<Playlist> & { start_position?, total_tracks? }
      // — return as the narrower envelope shape callers expect from createRadioStation.
      const refetched = await this.getRadioStation(ulid);
      return refetched as ApiEnvelope<Playlist>;
    } catch (err) {
      this.log("[SDK] createRadioStation read-after-write failed:", err);
      return created;
    }
  }

  /**
   * Update a radio station (Admin only).
   *
   * @param ulid - Radio station ULID
   * @param payload - Fields to update
   * @returns Promise resolving to the updated radio station
   *
   * @category Radio Stations
   */
  async updateRadioStation(
    ulid: string,
    payload: {
      name?: string;
      description?: string;
      cover_image?: string;
    },
  ): Promise<ApiEnvelope<Playlist>> {
    return this.client.patch<ApiEnvelope<Playlist>>(`/v1/radio-stations/${encodeURIComponent(ulid)}`, {
      body: payload,
    });
  }

  /**
   * Delete a radio station (Admin only).
   *
   * @param ulid - Radio station ULID
   *
   * @category Radio Stations
   */
  async deleteRadioStation(ulid: string): Promise<void> {
    await this.client.delete(`/v1/radio-stations/${encodeURIComponent(ulid)}`);
  }

  /**
   * Activate a radio station (Admin only).
   *
   * @param ulid - Radio station ULID
   * @returns Promise resolving to the activated radio station
   *
   * @category Radio Stations
   */
  async activateRadioStation(ulid: string): Promise<ApiEnvelope<Playlist>> {
    return this.client.post<ApiEnvelope<Playlist>>(`/v1/radio-stations/${encodeURIComponent(ulid)}/activate`);
  }

  /**
   * Deactivate a radio station (Admin only).
   *
   * @param ulid - Radio station ULID
   * @returns Promise resolving to the deactivated radio station
   *
   * @category Radio Stations
   */
  async deactivateRadioStation(ulid: string): Promise<ApiEnvelope<Playlist>> {
    return this.client.post<ApiEnvelope<Playlist>>(`/v1/radio-stations/${encodeURIComponent(ulid)}/deactivate`);
  }

  /**
   * Toggle featured status of a radio station (Admin only).
   *
   * @param ulid - Radio station ULID
   * @returns Promise resolving to the updated radio station
   *
   * @category Radio Stations
   */
  async toggleFeaturedRadioStation(ulid: string): Promise<ApiEnvelope<Playlist>> {
    return this.client.post<ApiEnvelope<Playlist>>(`/v1/radio-stations/${encodeURIComponent(ulid)}/toggle-featured`);
  }

  /**
   * Search songs using music_analyses filters (Admin only).
   *
   * @param filters - Search filters (BPM, genres, moods, etc.)
   * @returns Promise resolving to search results
   *
   * @category Radio Stations
   */
  async searchRadioStationSongs(filters: {
    query?: string;
    bpm_min?: number;
    bpm_max?: number;
    key?: string;
    genres?: string[];
    moods?: string[];
    instruments?: string[];
    arousal_min?: number;
    arousal_max?: number;
    valence_min?: number;
    valence_max?: number;
    limit?: number;
    offset?: number;
  }): Promise<ApiEnvelope<Array<{
    ulid: string;
    title: string;
    artist: string;
    album?: string;
    duration: number;
  }>>> {
    return this.client.post<ApiEnvelope<Array<{
      ulid: string;
      title: string;
      artist: string;
      album?: string;
      duration: number;
    }>>>('/v1/radio-stations/search/songs', { body: filters });
  }

  /**
   * Get tracks for a radio station (Admin only).
   *
   * @param ulid - Radio station ULID
   * @returns Promise resolving to array of track ULIDs with order
   *
   * @category Radio Stations
   */
  async getRadioStationTracks(ulid: string): Promise<ApiEnvelope<Array<{ ulid: string; order: number }>>> {
    return this.client.get<ApiEnvelope<Array<{ ulid: string; order: number }>>>(
      `/v1/radio-stations/${encodeURIComponent(ulid)}/tracks`,
    );
  }

  /**
   * Add tracks to a radio station (Admin only).
   *
   * @param ulid - Radio station ULID
   * @param trackUlids - Array of track ULIDs to add
   *
   * @category Radio Stations
   */
  async addRadioStationTracks(ulid: string, trackUlids: string[]): Promise<void> {
    await this.client.post(`/v1/radio-stations/${encodeURIComponent(ulid)}/tracks`, {
      body: { tracks: trackUlids },
    });
  }

  /**
   * Remove a track from a radio station (Admin only).
   *
   * @param ulid - Radio station ULID
   * @param trackUlid - Track ULID to remove
   *
   * @category Radio Stations
   */
  async removeRadioStationTrack(ulid: string, trackUlid: string): Promise<void> {
    await this.client.delete(`/v1/radio-stations/${encodeURIComponent(ulid)}/tracks/${encodeURIComponent(trackUlid)}`);
  }

  /**
   * Reorder tracks in a radio station (Admin only).
   *
   * @param ulid - Radio station ULID
   * @param tracks - Array of track ULIDs with new order positions
   *
   * @category Radio Stations
   */
  async reorderRadioStationTracks(
    ulid: string,
    tracks: Array<{ ulid: string; order: number }>,
  ): Promise<void> {
    await this.client.patch(`/v1/radio-stations/${encodeURIComponent(ulid)}/tracks`, {
      body: { tracks },
    });
  }

  /**
   * Convert an existing playlist to a radio station (Admin only).
   *
   * @param playlistUlid - The ULID of the playlist to convert
   * @param options - Optional conversion options (state, config, name, description, cover_image)
   * @returns Promise resolving to the converted radio station
   *
   * @category Radio Stations
   */
  async convertPlaylistToRadioStation(
    playlistUlid: string,
    options?: {
      radio_station_state?: 'draft' | 'active' | 'inactive';
      radio_station_config?: Record<string, unknown>;
      name?: string;
      description?: string;
      cover_image?: string;
    },
  ): Promise<ApiEnvelope<Playlist>> {
    return this.client.post<ApiEnvelope<Playlist>>(
      `/v1/radio-stations/convert/${encodeURIComponent(playlistUlid)}`,
      { body: options || {} },
    );
  }

  // ---------------------------------------------------------------------------
  // Users/Profile
  // ---------------------------------------------------------------------------

  /**
   * Normalize user profile data from API to SDK interface
   * Maps various API field names to standardized SDK field names
   */
  private normalizeUserProfile(data: Record<string, unknown>): UserProfile {
    // Normalize displayName - API may return 'name' instead of 'displayName'
    const displayName = (data.displayName || data.name) as string | undefined;

    // Normalize avatarVariants and backgroundVariants (convert snake_case to camelCase)
    const avatarVariantsRaw = data.avatarVariants || data.avatar_variants;
    const backgroundVariantsRaw = data.backgroundVariants || data.background_variants;
    
    // Safely normalize variants - only convert if it's a plain object
    let avatarVariants: ImageVariants | undefined = undefined;
    let backgroundVariants: ImageVariants | undefined = undefined;
    
    if (avatarVariantsRaw && typeof avatarVariantsRaw === 'object' && !Array.isArray(avatarVariantsRaw) && avatarVariantsRaw.constructor === Object) {
      try {
        avatarVariants = snakeToCamelObject(avatarVariantsRaw) as ImageVariants;
      } catch (err) {
        console.warn('[SDK] Failed to normalize avatarVariants:', err);
        // Fallback: use raw data if normalization fails
        avatarVariants = avatarVariantsRaw as ImageVariants;
      }
    }
    
    if (backgroundVariantsRaw && typeof backgroundVariantsRaw === 'object' && !Array.isArray(backgroundVariantsRaw) && backgroundVariantsRaw.constructor === Object) {
      try {
        backgroundVariants = snakeToCamelObject(backgroundVariantsRaw) as ImageVariants;
      } catch (err) {
        console.warn('[SDK] Failed to normalize backgroundVariants:', err);
        // Fallback: use raw data if normalization fails
        backgroundVariants = backgroundVariantsRaw as ImageVariants;
      }
    }
    
    // Create normalized object, excluding snake_case variant keys and any functions to avoid conflicts
    // Also exclude methods that might have been added (like isAdmin, hasBadge from CurrentUser)
    const {
      avatar_variants: _avatarVariants,
      background_variants: _backgroundVariants,
      isAdmin: _isAdmin,
      hasBadge: _hasBadge,
      ...restData
    } = data;
    
    // Filter out any functions that might be in restData (defensive programming)
    const cleanRestData: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(restData)) {
      // Skip functions and symbols - they can't be stored in IndexedDB
      if (typeof value !== 'function' && typeof value !== 'symbol') {
        cleanRestData[key] = value;
      }
    }
    
    const normalized: UserProfile = {
      // Preserve all original data first (excluding snake_case variant keys and functions)
      ...cleanRestData,
      // Then override with normalized values
      ulid: data.ulid as string,
      username: data.username as string | undefined,
      displayName,
      name: data.name as string | undefined,
      avatarUrl: data.avatarUrl as string | undefined,
      avatar: data.avatar as string | undefined,
      bio: data.bio as string | undefined,
      // Normalize count fields - API may return followers/following/postCount
      // but SDK interface expects followersCount/followingCount/postsCount
      followersCount: (data.followersCount || data.followers || 0) as number,
      followingCount: (data.followingCount || data.following || 0) as number,
      postsCount: (data.postsCount || data.postCount || 0) as number,
    };
    
    // Only add variant fields if they exist (avoid storing undefined)
    if (avatarVariants !== undefined) {
      normalized.avatarVariants = avatarVariants;
    }
    if (backgroundVariants !== undefined) {
      normalized.backgroundVariants = backgroundVariants;
    }
    
    return normalized;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // User Methods
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Get a user profile by username.
   *
   * Checks IndexedDB cache first, then falls back to API.
   *
   * @param username - Username to lookup
   * @param skipCache - Skip cache and fetch directly from API
   * @returns User profile wrapped in API envelope
   *
   * @example
   * ```typescript
   * const { data: profile } = await sdk.getUserProfile('johndoe');
   * console.log(profile.displayName, profile.followersCount);
   * ```
   *
   * @category Users
   */
  async getUserProfile(username: string, skipCache = false): Promise<ApiEnvelope<UserProfile>> {
    this.log('🔍 SDK: getUserProfile called with username:', username, 'skipCache:', skipCache);
    const cache = await this.cachePromise;

    // Try IndexedDB cache first (unless skipCache is true)
    if (!skipCache) {
      const cached = await cache.getUserByUsername(username);
      if (cached) {
        this.log('✅ SDK: Found user in IndexedDB cache:', username);
        return { data: cached };
      }
      this.log('❌ SDK: User not in cache, fetching from API:', username);
    } else {
      this.log('⏭️ SDK: Skipping cache lookup, fetching directly from API:', username);
    }

    // Fetch from API
    this.log('📡 SDK: Making API request to /v1/profile/' + username);
    const response = await this.client.get<ApiEnvelope<Record<string, unknown>>>(
      `/v1/profile/${encodeURIComponent(username)}`,
    );

    // Normalize and cache the result
    if (response.data) {
      const normalized = this.normalizeUserProfile(response.data);
      await cache.setUser(normalized.ulid, normalized);
      this.log('💾 SDK: Cached fresh profile for:', username);
      return { data: normalized };
    }

    return response as ApiEnvelope<UserProfile>;
  }

  /**
   * Get a user profile by ULID.
   *
   * Preferred over username lookup when ULID is available.
   * Checks IndexedDB cache first, then falls back to API.
   *
   * @param ulid - User ULID to lookup
   * @returns User profile wrapped in API envelope
   *
   * @example
   * ```typescript
   * const { data: profile } = await sdk.getUserProfileById('01HX...');
   * ```
   *
   * @category Users
   */
  async getUserProfileById(ulid: Ulid): Promise<ApiEnvelope<UserProfile>> {
    const cache = await this.cachePromise;

    // Try IndexedDB cache first
    const cached = await cache.getUser(ulid);
    if (cached) {
      this.log('✅ SDK: Found user in IndexedDB cache by ID:', ulid);
      return { data: cached };
    }

    // Fallback to API - fetch by ULID using the profile endpoint
    this.log('📡 SDK: Fetching user from API by ID:', ulid);
    const response = await this.client.get<ApiEnvelope<Record<string, unknown>>>(
      `/v1/profile/ulid/${encodeURIComponent(ulid)}`,
    );

    // Normalize and cache the result
    if (response.data) {
      const normalized = this.normalizeUserProfile(response.data);
      await cache.setUser(ulid, normalized);
      return { data: normalized };
    }

    return response as ApiEnvelope<UserProfile>;
  }

  /**
   * Get multiple user profiles by ULIDs in a single batched request
   * Checks IndexedDB cache first, only fetches missing profiles from API
   * @param ulids - Array of user ULIDs to fetch
   * @returns Array of user profiles
   */
  async getBatchedUserProfiles(ulids: string[]): Promise<UserProfile[]> {
    if (ulids.length === 0) return [];

    const cache = await this.cachePromise;

    // Check cache for all ULIDs
    const cachedUsers = await cache.getUsers(ulids);
    const cached = Array.from(cachedUsers.values());

    // Determine which ULIDs are missing from cache
    const cachedUlids = new Set(cachedUsers.keys());
    const missingUlids = ulids.filter(ulid => !cachedUlids.has(ulid));

    this.log(`✅ SDK: Found ${cached.length}/${ulids.length} users in IndexedDB cache`);

    // If all are cached, return immediately
    if (missingUlids.length === 0) {
      return cached;
    }

    // Fetch missing profiles from API
    this.log(`📡 SDK: Fetching ${missingUlids.length} missing users from API`);
    const response = await this.client.post<UserProfile[]>("/v1/profile", {
      body: { ulids: missingUlids },
    });

    // Handle response format - the API wraps it in an array
    let fetchedUsers: UserProfile[] = [];
    if (Array.isArray(response)) {
      // If it's an array with one element that's also an array
      if (response.length === 1 && Array.isArray(response[0])) {
        fetchedUsers = response[0];
      } else {
        fetchedUsers = response;
      }
    }

    // Cache the newly fetched users
    if (fetchedUsers.length > 0) {
      this.log('📦 SDK: Attempting to cache fetched users:', fetchedUsers);
      try {
        await cache.setUsers(fetchedUsers);
        this.log('✅ SDK: Successfully cached fetched users');
      } catch (cacheError) {
        console.error('❌ SDK: Failed to cache users:', cacheError);
        console.error('Data that failed to cache:', JSON.stringify(fetchedUsers, null, 2));
        // Continue anyway - return the users even if caching fails
      }
    }

    // Combine cached and fetched users
    return [...cached, ...fetchedUsers];
  }

  /**
   * Get followers for a user's profile by username.
   * Uses /v1/profile/{username}/followers endpoint.
   */
  async getProfileFollowers(username: string): Promise<ApiEnvelope<unknown>> {
    return this.client.get<ApiEnvelope<unknown>>(
      `/v1/profile/${encodeURIComponent(username)}/followers`,
    );
  }

  /**
   * Get following for a user's profile by username.
   * Uses /v1/profile/{username}/following endpoint.
   */
  async getProfileFollowing(username: string): Promise<ApiEnvelope<unknown>> {
    return this.client.get<ApiEnvelope<unknown>>(
      `/v1/profile/${encodeURIComponent(username)}/following`,
    );
  }

  /**
   * Get posts for a user's profile by username.
   * Uses /v1/profile/{username}/feed endpoint.
   */
  async getProfileFeed(username: string, cursor?: string | null): Promise<FeedPage> {
    const endpoint = `/v1/profile/${encodeURIComponent(username)}/feed`;
    return this.fetchFeedPage(cursor, endpoint, `profile-feed-${username}`);
  }

  /**
   * Get songs for a user's profile by username.
   * Uses /v1/songs/user/{username} endpoint.
   */
  async getProfileSongs(username: string, cursor?: string | null): Promise<FeedPage> {
    const endpoint = `/v1/songs/user/${encodeURIComponent(username)}`;
    return this.fetchFeedPage(cursor, endpoint, `profile-songs-${username}`);
  }

  /**
   * Get posts only (no songs/media) for a user's profile by username.
   * Uses /v1/profile/{username}/feedPostsOnly endpoint.
   */
  async getProfilePostsOnly(username: string, cursor?: string | null): Promise<FeedPage> {
    const endpoint = `/v1/profile/${encodeURIComponent(username)}/feedPostsOnly`;
    return this.fetchFeedPage(cursor, endpoint, `profile-posts-${username}`);
  }

  /**
   * Get images/media for a user's profile by username.
   * Uses /v1/profile/{username}/feedImagesOnly endpoint.
   */
  async getProfileImages(username: string, cursor?: string | null): Promise<FeedPage> {
    const endpoint = `/v1/profile/${encodeURIComponent(username)}/feedImagesOnly`;
    return this.fetchFeedPage(cursor, endpoint, `profile-images-${username}`);
  }

  /**
   * @deprecated Use getProfileFollowers(username) instead.
   * This method calls a non-existent endpoint.
   */
  async getUserFollowers(userId: Ulid): Promise<ApiEnvelope<unknown>> {
    const profile = await this.fetchUserProfileById(userId);
    if (!profile?.username) {
      throw new Error(`Cannot fetch followers: username not found for ULID ${userId}`);
    }
    return this.getProfileFollowers(profile.username);
  }

  /**
   * @deprecated Use getProfileFollowing(username) instead.
   * This method calls a non-existent endpoint.
   */
  async getUserFollowing(userId: Ulid): Promise<ApiEnvelope<unknown>> {
    const profile = await this.fetchUserProfileById(userId);
    if (!profile?.username) {
      throw new Error(`Cannot fetch following: username not found for ULID ${userId}`);
    }
    return this.getProfileFollowing(profile.username);
  }

  /**
   * @deprecated Use getProfileFeed(username) instead. This method calls a non-existent endpoint.
   * Kept for backwards compatibility - fetches username from profile first.
   */
  async getUserPosts(userId: Ulid, cursor?: string | null): Promise<FeedPage> {
    const profile = await this.fetchUserProfileById(userId);
    if (!profile?.username) {
      throw new Error(`Cannot fetch posts: username not found for ULID ${userId}`);
    }
    return this.getProfileFeed(profile.username, cursor);
  }

  /**
   * @deprecated Use getProfileLikes(username) instead.
   */
  async getUserLikes(userId: Ulid, cursor?: string | null): Promise<FeedPage> {
    // Note: /v1/profile/{username}/likes endpoint needs to be verified
    const profile = await this.fetchUserProfileById(userId);
    if (!profile?.username) {
      throw new Error(`Cannot fetch likes: username not found for ULID ${userId}`);
    }
    const endpoint = `/v1/profile/${encodeURIComponent(profile.username)}/likes`;
    return this.fetchFeedPage(cursor, endpoint, `profile-likes-${profile.username}`);
  }

  /**
   * @deprecated Use getProfileImages(username) instead.
   */
  async getUserMedia(userId: Ulid, cursor?: string | null): Promise<FeedPage> {
    const profile = await this.fetchUserProfileById(userId);
    if (!profile?.username) {
      throw new Error(`Cannot fetch media: username not found for ULID ${userId}`);
    }
    return this.getProfileImages(profile.username, cursor);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Follow/Unfollow
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Follow a user by username.
   *
   * @param username - Username of the user to follow
   *
   * @example
   * ```typescript
   * await sdk.followUser('johndoe');
   * ```
   *
   * @category Users
   */
  async followUser(username: string): Promise<void> {
    await this.client.put(`/v1/profile/${encodeURIComponent(username)}/follow`);

    // Invalidate cached profile so next fetch gets updated ProfileEngagement
    await this.invalidateUserCacheByUsername(username);
    await this.refreshCurrentUserCache();
  }

  /**
   * Unfollow a user by username.
   *
   * @param username - Username of the user to unfollow
   *
   * @category Users
   */
  async unfollowUser(username: string): Promise<void> {
    await this.client.delete(`/v1/profile/${encodeURIComponent(username)}/follow`);

    // Invalidate cached profile so next fetch gets updated ProfileEngagement
    await this.invalidateUserCacheByUsername(username);
    await this.refreshCurrentUserCache();
  }

  /**
   * Invalidate a user's cache entry by username.
   * Used after follow/unfollow to ensure fresh ProfileEngagement data.
   *
   * @param username - Username of the user to invalidate
   * @internal
   */
  private async invalidateUserCacheByUsername(username: string): Promise<void> {
    const cache = await this.cachePromise;
    const cachedUser = await cache.getUserByUsername(username);
    if (cachedUser?.ulid) {
      await cache.deleteUser(cachedUser.ulid);
    }
  }

  /**
   * Follow a user by ULID.
   *
   * Convenience method that fetches the username first, then follows.
   *
   * @param userId - ULID of the user to follow
   *
   * @category Users
   */
  async followUserByUlid(userId: Ulid): Promise<void> {
    const profile = await this.fetchUserProfileById(userId);
    if (!profile?.username) {
      throw new Error(`Cannot follow user: username not found for ULID ${userId}`);
    }
    await this.followUser(profile.username);
  }

  /**
   * Unfollow a user by ULID.
   *
   * Convenience method that fetches the username first, then unfollows.
   *
   * @param userId - ULID of the user to unfollow
   *
   * @category Users
   */
  async unfollowUserByUlid(userId: Ulid): Promise<void> {
    const profile = await this.fetchUserProfileById(userId);
    if (!profile?.username) {
      throw new Error(`Cannot unfollow user: username not found for ULID ${userId}`);
    }
    await this.unfollowUser(profile.username);
  }

  // Note: Follow status is returned in the profile response as `isFollowing` and `isFollowingYou`
  // No separate endpoint needed - use getUserProfile() to get follow status

  // ─────────────────────────────────────────────────────────────────────────
  // Invite Friends
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Send an email invitation to a friend.
   *
   * @param email - Email address to invite
   * @returns Success status and message
   *
   * @category Users
   */
  async inviteByEmail(email: string): Promise<{ message: string; success: boolean }> {
    return this.client.post<{ message: string; success: boolean }>("/v1/users/me/inviteByEmail", {
      body: { email },
    });
  }

  /**
   * Send email invitations to multiple friends.
   *
   * @param emails - Array of email addresses to invite
   * @returns Success status and message
   *
   * @category Users
   */
  async inviteByEmailMultiple(emails: string[]): Promise<{ message: string; success: boolean }> {
    return this.client.post<{ message: string; success: boolean }>("/v1/users/me/inviteEmailMultiple", {
      body: { emails },
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Block/Mute
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Refresh current user profile from the API and cache it.
   * Used after profile-affecting mutations (follow, unfollow, block, unblock, mute, unmute)
   * to keep the cached `getCurrentUser` response up to date.
   *
   * @internal
   */
  private async refreshCurrentUserCache(): Promise<void> {
    const tokens = this.tokens.getTokens();
    if (!tokens?.accessToken) {
      return;
    }

    const cache = await this.cachePromise;

    try {
      const url = this.actingContext
        ? `/v1/profile/ulid/${encodeURIComponent(this.actingContext.managedUserUlid)}`
        : "/v1/users/me";
      const apiResponse = await this.client.get<ApiEnvelope<UserProfile>>(url);
      const unwrapped = this.unwrap<UserProfile>(apiResponse);

      if (unwrapped?.ulid) {
        const rawData = JSON.parse(JSON.stringify(unwrapped)) as Record<string, unknown>;
        const normalized = this.normalizeUserProfile(rawData);
        await cache.setUser(normalized.ulid, normalized);
      }
    } catch (error) {
      // Best-effort: don't throw if the API is temporarily unavailable
      this.log('⚠️ SDK: Failed to refresh current user cache:', error);
    }
  }

  /**
   * Block a user.
   *
   * Blocked users cannot see your content or interact with you.
   *
   * @param userId - ULID of the user to block
   *
   * @category Users
   */
  async blockUser(userId: Ulid): Promise<void> {
    await this.client.post(`/v1/users/${encodeURIComponent(userId)}/block`);
    await this.refreshCurrentUserCache();
  }

  /**
   * Unblock a user.
   *
   * @param userId - ULID of the user to unblock
   *
   * @category Users
   */
  async unblockUser(userId: Ulid): Promise<void> {
    await this.client.delete(`/v1/users/${encodeURIComponent(userId)}/block`);
    await this.refreshCurrentUserCache();
  }

  /**
   * Get a list of users you have blocked.
   *
   * @param cursor - Pagination cursor
   * @returns List of blocked user profiles
   *
   * @category Users
   */
  async getBlockedUsers(cursor?: string | null): Promise<ApiEnvelope<UserProfile[]>> {
    return this.client.get<ApiEnvelope<UserProfile[]>>("/v1/users/me/blockedUsers", {
      query: cursor ? { cursor } : undefined,
    });
  }

  /**
   * Mute a user.
   *
   * Muted users' content will not appear in your feeds.
   *
   * @param userId - ULID of the user to mute
   *
   * @category Users
   */
  async muteUser(userId: Ulid): Promise<void> {
    await this.client.post(`/v1/users/${encodeURIComponent(userId)}/mute`);
    await this.refreshCurrentUserCache();
  }

  /**
   * Unmute a user.
   *
   * @param userId - ULID of the user to unmute
   *
   * @category Users
   */
  async unmuteUser(userId: Ulid): Promise<void> {
    await this.client.delete(`/v1/users/${encodeURIComponent(userId)}/mute`);
    await this.refreshCurrentUserCache();
  }

  /**
   * Get a list of users you have muted.
   *
   * @param cursor - Pagination cursor
   * @returns List of muted user profiles
   *
   * @category Users
   */
  async getMutedUsers(cursor?: string | null): Promise<ApiEnvelope<UserProfile[]>> {
    return this.client.get<ApiEnvelope<UserProfile[]>>("/v1/users/me/mutedUsers", {
      query: cursor ? { cursor } : undefined,
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Admin Moderation
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Ban a user (admin/moderator only).
   *
   * Banned users cannot access the platform.
   *
   * @param userId - ULID of the user to ban
   *
   * @category Users
   */
  async banUser(userId: Ulid): Promise<void> {
    await this.client.post("/admin/profile/ban", {
      body: { ulid: userId },
    });
  }

  /**
   * Unban a user (admin/moderator only).
   *
   * @param userId - ULID of the user to unban
   *
   * @category Users
   */
  async unbanUser(userId: Ulid): Promise<void> {
    await this.client.delete("/admin/profile/ban", {
      body: { ulid: userId },
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Report Content
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Report a post for policy violation.
   *
   * @param postUlid - ULID of the post to report
   * @param reason - Reason category for the report
   * @param details - Additional details about the report
   *
   * @category Posts
   */
  async reportPost(postUlid: Ulid, reason: string, details?: string): Promise<void> {
    await this.client.post(`/v1/posts/${encodeURIComponent(postUlid)}/report`, {
      body: { reason, details },
    });
  }

  /**
   * Report a user for policy violation.
   *
   * @param userId - ULID of the user to report
   * @param reason - Reason category for the report
   * @param details - Additional details about the report
   *
   * @category Users
   */
  async reportUser(userId: Ulid, reason: string, details?: string): Promise<void> {
    await this.client.post(`/v1/users/${encodeURIComponent(userId)}/report`, {
      body: { reason, details },
    });
  }

  async reportComment(commentUlid: Ulid, reason: string, details?: string): Promise<void> {
    await this.client.post(`/v1/comments/${encodeURIComponent(commentUlid)}/report`, {
      body: { reason, details },
    });
  }

  /**
   * Whether `id` has a fresh 404 tombstone in `map`. Removes the entry
   * lazily once expired so the Map doesn't grow unbounded.
   * @internal
   */
  private hasFreshNegativeCache(map: Map<Ulid, number>, id: Ulid): boolean {
    const expiresAt = map.get(id);
    if (expiresAt === undefined) return false;
    if (Date.now() > expiresAt) {
      map.delete(id);
      return false;
    }
    return true;
  }

  async fetchUserProfileById(
    userId: Ulid,
    hintUpdatedAt?: string | number,
  ): Promise<UserProfile | null> {
    // Negative-cache short-circuit: skip network if API recently said 404.
    if (this.hasFreshNegativeCache(this.userNotFound, userId)) {
      return null;
    }

    const cache = await this.cachePromise;
    const entry = await cache.getUserEntry(userId);
    const cached = entry?.data ?? null;

    if (cached && !this.isUserStale(cached, hintUpdatedAt)) {
      // Handle cached data that may be wrapped in {data: [...]} (legacy cache entries)
      if (typeof cached === 'object' && 'data' in cached && Array.isArray((cached as any).data)) {
        const unwrappedCached = (cached as any).data[0] as UserProfile;
        if (unwrappedCached) {
          await cache.setUser(userId, unwrappedCached);
          return unwrappedCached;
        }
      }

      // Stale-while-revalidate: if the cached row is past the soft refresh
      // TTL (default 30 min), return it now AND fire a background refresh.
      // Per-id dedupe via userRefreshInFlight prevents duplicate fetches.
      if (cache.isPastRefreshTTL(entry) && !this.userRefreshInFlight.has(userId)) {
        this.userRefreshInFlight.add(userId);
        this.queueUserFetch(userId, hintUpdatedAt)
          .catch((err) => {
            this.log("[SDK] background user refresh failed for", userId, err);
          })
          .finally(() => {
            this.userRefreshInFlight.delete(userId);
          });
      }

      return cached;
    }

    // Cache miss or hint-stale: await a fresh fetch
    return this.queueUserFetch(userId, hintUpdatedAt);
  }

  /**
   * Create a reactive observable for a user profile by ID.
   * Uses Dexie's liveQuery to automatically update when the user data changes in IndexedDB.
   * This is useful for keeping UI components in sync with cached user data.
   *
   * @param userId - User ULID to observe
   * @returns Observable that emits UserProfile | null whenever the cache entry changes
   *
   * @example
   * ```typescript
   * const subscription = sdk.observeUserProfile(userId).subscribe({
   *   next: (profile) => console.log('Profile updated:', profile),
   *   error: (err) => console.error('Error:', err),
   * });
   * // Later: subscription.unsubscribe();
   * ```
   */
  async observeUserProfile(userId: Ulid): Promise<import("dexie").Observable<UserProfile | null>> {
    const cache = await this.cachePromise;
    return cache.observeUser(userId);
  }

  /**
   * Queue a user profile fetch for batching. Debounces requests and batches up to 20 ULIDs.
   */
  private queueUserFetch(userId: Ulid, hintUpdatedAt?: string | number): Promise<UserProfile | null> {
    return new Promise((resolve, reject) => {
      // Add to queue
      this.userBatchQueue.set(userId, hintUpdatedAt);

      // Add resolver
      const resolvers = this.userPendingResolvers.get(userId) || [];
      resolvers.push({ resolve, reject });
      this.userPendingResolvers.set(userId, resolvers);

      // Clear existing timer
      if (this.userBatchTimer !== null) {
        clearTimeout(this.userBatchTimer);
      }

      // If we hit max batch size, flush immediately
      if (this.userBatchQueue.size >= this.userBatchMaxSize) {
        this.flushUserBatch().catch((err) => {
          this.log("[SDK] flushUserBatch (max-size) unexpected error:", err);
        });
      } else {
        // Otherwise, debounce
        this.userBatchTimer = setTimeout(() => {
          this.flushUserBatch().catch((err) => {
            this.log("[SDK] flushUserBatch (debounce) unexpected error:", err);
          });
        }, this.userBatchDelay) as unknown as number;
      }
    });
  }

  /**
   * Flush the user batch queue and fetch all queued users in one request.
   */
  private async flushUserBatch(): Promise<void> {
    if (this.userBatchQueue.size === 0) return;

    // Capture current queue and clear
    const userIds = Array.from(this.userBatchQueue.keys());
    const resolversSnapshot = new Map(this.userPendingResolvers);
    this.userBatchQueue.clear();
    this.userPendingResolvers.clear();
    this.userBatchTimer = null;

    try {
      const response = await this.client.post<ApiEnvelope<UserProfile[]>>("/v1/profile", {
        body: { ulids: userIds },
      });

      let users = this.unwrap<UserProfile[]>(response);

      // Handle double-wrapped response: { data: [ { data: [...] } ] }
      if (Array.isArray(users) && users.length > 0 && users[0] && typeof users[0] === 'object' && 'data' in users[0]) {
        users = (users[0] as any).data as UserProfile[];
      }

      // Build map of userId -> user
      const userMap = new Map<Ulid, UserProfile>();
      if (Array.isArray(users)) {
        const cache = await this.cachePromise;
        for (const user of users) {
          const id = user.ulid || user.id;
          if (id) {
            userMap.set(id as Ulid, user);
            await cache.setUser(id as Ulid, user);
          }
        }
      }

      // Resolve all pending promises. Any id requested but not returned by
      // the batch endpoint is treated as a 404 — write a 60s tombstone so
      // we don't immediately re-request it on the next read. Also evict the
      // cached row so an SWR refresh that catches a server-side delete
      // doesn't keep serving the stale profile until the hard TTL expires.
      const ttl = Date.now() + this.negativeCacheTtlMs;
      const missingIds: Ulid[] = [];
      for (const userId of userIds) {
        const resolvers = resolversSnapshot.get(userId) || [];
        const user = userMap.get(userId) || null;
        if (user) {
          this.userNotFound.delete(userId);
        } else {
          this.userNotFound.set(userId, ttl);
          missingIds.push(userId);
        }
        for (const { resolve } of resolvers) {
          resolve(user);
        }
      }
      if (missingIds.length > 0) {
        try {
          const c = await this.cachePromise;
          for (const id of missingIds) {
            await c.deleteUser(id);
          }
        } catch (cacheErr) {
          this.log("[SDK] cache delete after batch 404 failed:", cacheErr);
        }
      }
    } catch (err) {
      console.error(`[SDK] ❌ Error fetching user batch:`, err);
      // Reject all pending promises
      for (const userId of userIds) {
        const resolvers = resolversSnapshot.get(userId) || [];
        for (const { reject } of resolvers) {
          reject(err);
        }
      }
    }
  }

  /**
   * Normalize a timestamp to epoch milliseconds.
   *
   * The API sends epoch fields as whole SECONDS (Carbon->timestamp), but both
   * `UserProfile.updatedAt` and the hint are typed `string | number`, and
   * `fetchUserProfileById` is public — so a caller can hand us milliseconds.
   * Scaling by magnitude instead of by position makes both units safe: anything
   * below 1e11 is seconds (that boundary is year 5138), anything above is
   * already milliseconds. Returns NaN for values that aren't usable timestamps.
   */
  private toEpochMs(value: string | number | undefined): number {
    if (value === undefined || value === null || value === "") return NaN;
    if (typeof value === "number") {
      if (!Number.isFinite(value) || value <= 0) return NaN;
      return value < 1e11 ? value * 1000 : value;
    }
    // A numeric string is an epoch the server JSON-stringified, not a date;
    // Date.parse would return NaN and silently drop the update.
    const asNumber = Number(value);
    if (Number.isFinite(asNumber) && value.trim() !== "") return this.toEpochMs(asNumber);
    return Date.parse(value);
  }

  private isUserStale(user: UserProfile, hintUpdatedAt?: string | number): boolean {
    if (!hintUpdatedAt) return false;
    const cachedAt = this.toEpochMs(user.updatedAt);
    const hintAt = this.toEpochMs(hintUpdatedAt);
    if (!Number.isFinite(cachedAt) || !Number.isFinite(hintAt)) return false;
    // An epoch hint carries only whole seconds, while a cached ISO string keeps
    // milliseconds, so comparing them raw makes a hint from the same second as the
    // cache write read as older and swallows the update. Drop to seconds on both
    // sides so the precisions line up. An ISO hint has full precision on both
    // sides already and must NOT be floored — that would discard a genuinely newer
    // sub-second update.
    //
    // ponytail: an epoch hint still loses a touch landing in the same second as the
    // cache write. Bounded by the 30-min soft TTL; fixing it properly means the API
    // sending millisecond precision, not worth a payload change for <1s of lag.
    const hintIsIso = typeof hintUpdatedAt === "string" && !Number.isFinite(Number(hintUpdatedAt));
    if (hintIsIso) return hintAt > cachedAt;
    return Math.floor(hintAt / 1000) > Math.floor(cachedAt / 1000);
  }

  private async hydrateUsersFromHints(
    hints: Array<{ userId: Ulid; userUpdatedAt?: string | number }>,
  ): Promise<void> {
    const cache = await this.cachePromise;
    const uniqueHints = Object.values(
      hints.reduce<Record<string, { userId: Ulid; userUpdatedAt?: string | number }>>(
        (acc, h) => {
          if (!h.userId) return acc;
          acc[h.userId] = h;
          return acc;
        },
        {},
      ),
    );

    const staleOrMissing = [];
    for (const hint of uniqueHints) {
      const entry = await cache.getUserEntry(hint.userId);
      if (
        !entry ||
        this.isUserStale(entry.data, hint.userUpdatedAt) ||
        cache.isPastRefreshTTL(entry)
      ) {
        staleOrMissing.push(hint);
      }
    }

    if (staleOrMissing.length === 0) return;

    // Queue all fetches in parallel - they will be batched automatically (up to 20 per request).
    // Profile hydration is a non-critical enrichment: feed items already render from their
    // cached/embedded user data. Swallow transient network failures here (e.g. iOS Safari
    // "TypeError: Load failed" when the tab is backgrounded or the cell signal drops) so they
    // don't surface as unhandled rejections to Sentry. Per-hint failures are logged but
    // intentionally not rethrown.
    await Promise.all(
      staleOrMissing.map(hint =>
        this.fetchUserProfileById(hint.userId, hint.userUpdatedAt).catch((err) => {
          this.log(
            "[SDK] hydrateUsersFromHints: profile fetch failed for",
            hint.userId,
            err,
          );
          return null;
        }),
      ),
    );
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Search
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Search users by query string (full search).
   *
   * Returns user profiles matching the search query with fields:
   * ulid, name, username, avatar, updatedAt, updatedAtEpoch.
   *
   * @param query - The search query string
   * @param limit - Maximum number of results to return (default: 30)
   * @returns Promise resolving to an array of matching user profiles
   *
   * @example
   * ```typescript
   * const response = await sdk.searchUsers('john');
   * const users = sdk.unwrap(response);
   * users.forEach(user => console.log(user.username));
   * ```
   *
   * @category Search
   */
  async searchUsers(query: string, limit = 30): Promise<ApiEnvelope<UserProfile[]>> {
    return this.client.post<ApiEnvelope<UserProfile[]>>("/v1/search/user", {
      body: { q: query, limit, pagination: false },
    });
  }

  /**
   * Autocomplete users by query string (for typeahead suggestions).
   *
   * Returns lightweight user profiles optimized for typeahead/autocomplete UIs.
   *
   * @param query - The search query string
   * @returns Promise resolving to an array of matching user profiles
   *
   * @example
   * ```typescript
   * const response = await sdk.searchUsersAutocomplete('jo');
   * const suggestions = sdk.unwrap(response);
   * ```
   *
   * @category Search
   */
  async searchUsersAutocomplete(query: string): Promise<ApiEnvelope<UserProfile[]>> {
    return this.client.post<ApiEnvelope<UserProfile[]>>("/v1/search/autocomplete/user", {
      body: { q: query },
    });
  }

  /**
   * Search groups by query string (full search).
   *
   * Returns public groups matching the query against name + description.
   * Excludes DM conversations and private groups.
   *
   * @param query - The search query string
   * @param limit - Maximum number of results to return (default: 30)
   * @returns Promise resolving to an array of matching groups
   *
   * @example
   * ```typescript
   * const response = await sdk.searchGroups('photography');
   * const groups = sdk.unwrap(response);
   * groups.forEach(g => console.log(g.name));
   * ```
   *
   * @category Search
   */
  async searchGroups(query: string, limit = 30): Promise<ApiEnvelope<Group[]>> {
    return this.client.post<ApiEnvelope<Group[]>>("/v1/search/group", {
      body: { q: query, limit, pagination: false },
    });
  }

  /**
   * Autocomplete groups by query string (for typeahead suggestions).
   *
   * Returns lightweight group records optimized for typeahead/autocomplete UIs.
   * Returns 204 No Content when no matches are found.
   *
   * @param query - The search query string (min 2 chars)
   * @returns Promise resolving to an array of matching groups
   *
   * @example
   * ```typescript
   * const response = await sdk.searchGroupsAutocomplete('pho');
   * const suggestions = sdk.unwrap(response);
   * ```
   *
   * @category Search
   */
  async searchGroupsAutocomplete(query: string): Promise<ApiEnvelope<Group[]>> {
    return this.client.post<ApiEnvelope<Group[]>>("/v1/search/autocomplete/group", {
      body: { q: query },
    });
  }

  /**
   * Get suggested users to follow.
   *
   * Returns personalized user suggestions based on:
   * - Users followed by people you follow (friends of friends)
   * - Popular users if you don't follow anyone yet
   * - Includes ProfileEngagement data for each user
   *
   * @param limit - Maximum number of suggestions (1-20, default: 5)
   * @returns Promise resolving to an array of suggested users with engagement data
   *
   * @example
   * ```typescript
   * const suggestions = await sdk.getUserSuggestions(10);
   * suggestions.forEach(user => console.log(user.username));
   * ```
   *
   * @category Search
   */
  async getUserSuggestions(limit: number = 5): Promise<SuggestedUser[]> {
    const response = await this.client.get<ApiEnvelope<SuggestedUser[]>>(`/v1/users/me/suggestions?limit=${limit}`);
    return this.unwrap<SuggestedUser[]>(response);
  }

  /**
   * Search audio/songs by query string.
   *
   * Returns audio results with fields:
   * ulid, title, username, userId, avatar, updatedAt, updatedAtEpoch.
   *
   * @param query - The search query string
   * @returns Promise resolving to an array of matching audio results
   *
   * @example
   * ```typescript
   * const response = await sdk.searchAudio('jazz');
   * const songs = sdk.unwrap(response);
   * songs.forEach(song => console.log(song.title));
   * ```
   *
   * @category Search
   */
  async searchAudio(query: string): Promise<ApiEnvelope<AudioSearchResult[]>> {
    return this.client.post<ApiEnvelope<AudioSearchResult[]>>("/v1/search/audio", {
      body: { q: query },
    });
  }

  /**
   * Search/autocomplete hashtags by query string.
   *
   * Sanitizes input to match API requirements (word characters only).
   *
   * @param query - The hashtag query (with or without leading #)
   * @returns Promise resolving to search results with matching hashtag names
   *
   * @example
   * ```typescript
   * const response = await sdk.searchHashtags('music');
   * const result = sdk.unwrap(response);
   * result.items.forEach(tag => console.log('#' + tag.name));
   * ```
   *
   * @category Search
   */
  async searchHashtags(query: string): Promise<ApiEnvelope<SearchResult<{ name: string; sensitive?: boolean }>>> {
    // Remove leading # if present and sanitize to only word characters
    // API validates with regex /^[\w]+$/ so we must sanitize before sending
    let hashtag = query.startsWith('#') ? query.slice(1) : query;
    hashtag = hashtag.replace(/[^\w]/g, ''); // Remove non-word characters

    type HashtagItem = { name: string; sensitive?: boolean };
    type RawHashtagResponse = {
      hashtags?: HashtagItem[];
      items?: HashtagItem[];
      data?: { hashtags?: HashtagItem[]; items?: HashtagItem[] };
    };

    // Return empty results if hashtag is empty or too short after sanitization
    if (!hashtag || hashtag.length < 1) {
      return { data: { items: [] } } as ApiEnvelope<SearchResult<HashtagItem>>;
    }

    // API returns flat shape `{ hashtags: [...] }` (no envelope) when records exist,
    // and HTTP 204 No Content (parsed as null) when empty. Normalize to ApiEnvelope<SearchResult>.
    const raw = (await this.client.post<RawHashtagResponse | null>(
      "/v1/search/autocomplete/hashtag",
      { body: { hashtag } },
    )) ?? {};

    const items: HashtagItem[] =
      raw.hashtags ??
      raw.items ??
      raw.data?.hashtags ??
      raw.data?.items ??
      [];

    return { data: { items } };
  }

  /**
   * Hydrate search results by fetching full post data for SONG/PODCAST posts.
   * Search API returns metadata only - this fetches audio URLs, cover images, etc.
   */
  private async hydrateSearchResults(posts: Post[]): Promise<Post[]> {
    const audioTypes = ["SONG", "PODCAST"];
    const postsToHydrate = posts.filter((p) => {
      const type = p.type || p.postType || "";
      // Return only audio posts missing audio data
      return audioTypes.includes(type) && 
        (!p.audio || (Array.isArray(p.audio) && p.audio.length === 0));
    });

    // If no posts need hydration, return early
    if (postsToHydrate.length === 0) {
      return posts.map((p) => this.normalizePost(p));
    }
    
    const ulids = postsToHydrate.map((p) => p.ulid || p.id).filter(Boolean) as string[];
    const hydrated = await this.fetchPostsBatch(ulids);

    return posts.map((post) => {
      const id = post.ulid || post.id;
      const fullPost = id ? hydrated[id] : null;
      // Use hydrated post if available, otherwise use original
      return this.normalizePost(fullPost || post);
    });
  }
  /**
   * Search posts by hashtag.
   *
   * Cursor-paginated, 20 posts per page, newest first. Pass the returned
   * `nextCursor` back as `cursor` to fetch the next page; it is null on the last page.
   *
   * @param hashtag - The hashtag to search for (with or without leading #)
   * @param cursor - The `nextCursor` from the previous page
   * @returns Promise resolving to search results containing matching posts
   *
   * @example
   * ```typescript
   * const response = await sdk.searchPostsByHashtag('#music');
   * const result = sdk.unwrap(response);
   * result.items.forEach(post => console.log(post.title));
   * if (result.nextCursor) {
   *   const next = await sdk.searchPostsByHashtag('#music', result.nextCursor);
   * }
   * ```
   *
   * @category Search
   */
  async searchPostsByHashtag(
    hashtag: string,
    cursor?: string | null,
  ): Promise<ApiEnvelope<SearchResult<Post>>> {
    // Remove leading # if present
    const tag = hashtag.startsWith("#") ? hashtag.slice(1) : hashtag;
    const response = await this.client.post<ApiEnvelope<SearchResult<Post>>>(
      "/v1/search/posts/hashtag",
      {
        body: cursor ? { hashtag: tag, cursor } : { hashtag: tag },
      },
    );
    if (response.data?.items) {
      response.data.items = await this.hydrateSearchResults(response.data.items);
    }
    return response;
  }

  /**
   * Search posts by text query (full-text search).
   *
   * @param query - The search query string
   * @returns Promise resolving to search results containing matching posts
   *
   * @example
   * ```typescript
   * const response = await sdk.searchPosts('music production tips');
   * const result = sdk.unwrap(response);
   * result.items.forEach(post => console.log(post.title));
   * ```
   *
   * @category Search
   */
  async searchPosts(query: string): Promise<ApiEnvelope<SearchResult<Post>>> {
    const rawResponse = await this.client.post<SearchResult<Post>>(
      "/v1/search/posts",
      {
        body: { q: query },
      },
    );
    // Wrap response to match ApiEnvelope<SearchResult<Post>> format
    const response: ApiEnvelope<SearchResult<Post>> = {
      data: rawResponse as SearchResult<Post>,
    };
    
    if (response.data?.items) {
      response.data.items = await this.hydrateSearchResults(response.data.items);
    }
    return response;
  }

  /**
   * Search posts by user ULID.
   *
   * @param userUlid - The user ULID whose posts to search
   * @returns Promise resolving to search results containing the user's posts
   *
   * @example
   * ```typescript
   * const response = await sdk.searchPostsByUser('01HQ...');
   * const result = sdk.unwrap(response);
   * ```
   *
   * @category Search
   */
  async searchPostsByUser(userUlid: Ulid): Promise<ApiEnvelope<SearchResult<Post>>> {
    const response = await this.client.post<ApiEnvelope<SearchResult<Post>>>("/v1/search/posts/username", {
      body: { ulid: userUlid },
    });
    if (response.data?.items) {
      response.data.items = await this.hydrateSearchResults(response.data.items);
    }
    return response;
  }

  /**
   * Search followers of current user.
   *
   * @param query - The search query string
   * @returns Promise resolving to search results containing matching followers
   *
   * @example
   * ```typescript
   * const response = await sdk.searchFollowers('john');
   * const result = sdk.unwrap(response);
   * ```
   *
   * @category Search
   */
  async searchFollowers(query: string): Promise<ApiEnvelope<SearchResult<UserProfile>>> {
    return this.client.post<ApiEnvelope<SearchResult<UserProfile>>>("/v1/search/followers", {
      body: { q: query },
    });
  }

  /**
   * Search users the current user is following.
   *
   * @param query - The search query string
   * @returns Promise resolving to search results containing matching followed users
   *
   * @example
   * ```typescript
   * const response = await sdk.searchFollowing('john');
   * const result = sdk.unwrap(response);
   * ```
   *
   * @category Search
   */
  async searchFollowing(query: string): Promise<ApiEnvelope<SearchResult<UserProfile>>> {
    return this.client.post<ApiEnvelope<SearchResult<UserProfile>>>("/v1/search/following", {
      body: { q: query },
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Badges
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Get all available badges from app settings (cached for 24 hours).
   *
   * @returns Promise resolving to array of available badges
   *
   * @category Badges
   */
  async getAvailableBadges(): Promise<ApiEnvelope<Badge[]>> {
    const cache = await this.cachePromise;
    const CACHE_KEY = "app_settings";
    const CACHE_TTL = 24 * 60 * 60 * 1000; // 24 hours

    // Check cache first
    const cachedEntry = await cache.getMetadata<{ data: AppSettings; cachedAt: number }>(CACHE_KEY);
    if (cachedEntry && Date.now() - cachedEntry.cachedAt < CACHE_TTL) {
      const appBadges = cachedEntry.data.badges || [];
      const badges = appBadges.map((b) => ({
        id: String(b.id || 0),
        name: b.name || "",
        description: b.description,
        iconUrl: b.iconUrl || undefined,
      }));
      return { data: badges };
    }

    // Cache miss or expired - fetch from API
    const response = await this.client.get<ApiEnvelope<AppSettings>>("/v1/settings");
    const settings = response.data;

    // Cache the settings
    await cache.setMetadata(CACHE_KEY, {
      data: settings,
      cachedAt: Date.now(),
    });

    // Extract and convert badges
    const appBadges = settings.badges || [];
    const badges = appBadges.map((b) => ({
      id: String(b.id || 0),
      name: b.name || "",
      description: b.description,
      iconUrl: b.iconUrl || undefined,
    }));
    return { data: badges };
  }

  /**
   * Get badges earned by a specific user.
   *
   * @param userId - The ULID of the user
   * @returns Promise resolving to array of earned badges
   *
   * @category Badges
   */
  async getUserBadges(userId: Ulid): Promise<ApiEnvelope<Badge[]>> {
    return this.client.get<ApiEnvelope<Badge[]>>(
      `/v1/users/${encodeURIComponent(userId)}/badges`,
    );
  }

  /**
   * Get the current user's earned badges.
   *
   * @returns Promise resolving to array of earned badges
   *
   * @category Badges
   */
  async getMyBadges(): Promise<ApiEnvelope<Badge[]>> {
    return this.client.get<ApiEnvelope<Badge[]>>('/v1/users/me/badges');
  }

  /**
   * Check if user has a specific badge from provided badges array.
   *
   * This is a synchronous helper that checks badges from an existing array.
   * Use this with badges already loaded from auth state (e.g., from login response).
   *
   * @param badges - Array of badges (strings or objects with 'name' property)
   * @param badgeName - The badge name to check for (case-insensitive)
   * @returns true if the badge is found
   *
   * @example
   * ```typescript
   * // In UI, use with auth store badges
   * const user = authStore.user;
   * const isAdmin = sdk.hasBadgeInList(user?.badges, 'administrator');
   * ```
   *
   * @category Badges
   */
  hasBadgeInList(badges: unknown, badgeName: string): boolean {
    if (!badges || !Array.isArray(badges)) return false;

    return (badges as Array<string | { name?: string }>).some((badge) => {
      const name = typeof badge === 'string' ? badge : badge?.name;
      return name?.toLowerCase() === badgeName.toLowerCase();
    });
  }

  /**
   * Check if user has a role or any role matching a prefix.
   * Use with roles from auth state (e.g., from /v1/users/me).
   *
   * @param roles - Array of role strings (from user.roles)
   * @param roleOrPrefix - Exact role (e.g., "crm_admin") or prefix (e.g., "crm" matches crm_user, crm_admin)
   * @returns true if a matching role is found
   *
   * @example
   * ```typescript
   * const hasCrm = sdk.hasRoleInList(user?.roles, 'crm');
   * ```
   *
   * @category Users
   */
  hasRoleInList(roles: unknown, roleOrPrefix: string): boolean {
    if (!roles || !Array.isArray(roles)) return false;
    return (roles as string[]).some(
      (r) => typeof r === 'string' && r.startsWith(roleOrPrefix)
    );
  }

  /**
   * @deprecated Use hasBadgeInList() with badges from auth state instead.
   * This method no longer makes API calls and always returns false.
   * Check badges synchronously from auth store user data.
   *
   * @category Badges
   */
  async hasBadge(_badgeName: string): Promise<boolean> {
    // Deprecated: Don't make API calls for badge checks
    // Use hasBadgeInList() with badges from auth state instead
    return false;
  }

  /**
   * @deprecated Use hasBadgeInList(badges, 'administrator') with badges from auth state instead.
   * This method no longer makes API calls and always returns false.
   *
   * @category Badges
   */
  async isAdmin(): Promise<boolean> {
    // Deprecated: Don't make API calls for admin checks
    // Use hasBadgeInList(user.badges, 'administrator') instead
    return false;
  }

  /**
   * Get all badges defined in the system.
   *
   * @returns Promise resolving to array of all badges
   *
   * @category Badges
   */
  async getAllBadges(): Promise<ApiEnvelope<Badge[]>> {
    return this.client.get<ApiEnvelope<Badge[]>>('/v1/badges');
  }

  /**
   * Award a badge to a user (admin operation).
   *
   * @param userId - The ULID of the user to award the badge to
   * @param badgeId - The ID of the badge to award
   * @returns Promise resolving to the awarded badge
   *
   * @category Badges
   */
  async awardBadge(userId: Ulid, badgeId: string): Promise<ApiEnvelope<Badge>> {
    return this.client.post<ApiEnvelope<Badge>>(
      `/v1/users/${encodeURIComponent(userId)}/badges`,
      { body: { badge_id: badgeId } },
    );
  }

  /**
   * Remove a badge from a user (admin operation).
   *
   * @param userId - The ULID of the user to remove the badge from
   * @param badgeId - The ID of the badge to remove
   *
   * @category Badges
   */
  async removeBadge(userId: Ulid, badgeId: string): Promise<void> {
    await this.client.delete(
      `/v1/users/${encodeURIComponent(userId)}/badges/${encodeURIComponent(badgeId)}`,
    );
  }

  /**
   * Set a badge as the current user's featured badge.
   *
   * The featured badge is displayed on posts and comments.
   *
   * @param badgeId - The ID of the badge to feature
   * @returns Promise resolving to the featured badge
   *
   * @category Badges
   */
  async setFeaturedBadge(badgeId: string): Promise<ApiEnvelope<Badge>> {
    return this.client.put<ApiEnvelope<Badge>>(
      `/v1/users/me/badges/${encodeURIComponent(badgeId)}/featured`,
    );
  }

  /**
   * Clear the current user's featured badge.
   *
   * @returns Promise resolving to success status
   *
   * @category Badges
   */
  async clearFeaturedBadge(): Promise<ApiEnvelope<{ success: boolean; message: string }>> {
    return this.client.delete<ApiEnvelope<{ success: boolean; message: string }>>(
      '/v1/users/me/badges/featured',
    );
  }

  /**
   * Get the current user's badge progress for gamification badges.
   *
   * Returns current listen/rating counts and next badges to earn.
   *
   * @returns Promise resolving to badge progress data
   *
   * @example
   * ```typescript
   * const response = await sdk.getBadgeProgress();
   * const progress = sdk.unwrap(response);
   * console.log(`Listen count: ${progress.listenCount}`);
   * if (progress.nextBadges.listenCount) {
   *   console.log(`Next badge: ${progress.nextBadges.listenCount.badge.name}`);
   * }
   * ```
   *
   * @category Badges
   */
  async getBadgeProgress(): Promise<ApiEnvelope<BadgeProgress>> {
    const response = await this.client.get<ApiEnvelope<{
      listen_count: number;
      rating_count: number;
      next_badges: {
        listen_count: {
          badge: Record<string, unknown>;
          current: number;
          needed: number;
          progress_percentage: number;
        } | null;
        rating_count: {
          badge: Record<string, unknown>;
          current: number;
          needed: number;
          progress_percentage: number;
        } | null;
      };
    }>>('/v1/users/me/badges/progress');

    // Transform snake_case to camelCase
    const data = response.data;
    const transformBadge = (b: Record<string, unknown>): Badge => ({
      id: String(b.id || ''),
      name: String(b.name || ''),
      description: b.description as string | undefined,
      iconUrl: b.icon_url as string | undefined,
      slug: b.slug as string | undefined,
      type: b.type as Badge['type'],
      threshold: b.threshold as number | undefined,
    });

    return {
      data: {
        listenCount: data.listen_count,
        ratingCount: data.rating_count,
        nextBadges: {
          listenCount: data.next_badges.listen_count ? {
            badge: transformBadge(data.next_badges.listen_count.badge),
            current: data.next_badges.listen_count.current,
            needed: data.next_badges.listen_count.needed,
            progressPercentage: data.next_badges.listen_count.progress_percentage,
          } : null,
          ratingCount: data.next_badges.rating_count ? {
            badge: transformBadge(data.next_badges.rating_count.badge),
            current: data.next_badges.rating_count.current,
            needed: data.next_badges.rating_count.needed,
            progressPercentage: data.next_badges.rating_count.progress_percentage,
          } : null,
        },
      },
    };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Settings
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Get global application settings.
   *
   * Includes site branding, available reactions, badges, genres, etc.
   *
   * @returns Promise resolving to application settings
   *
   * @category Settings
   */
  async getGlobalSettings(): Promise<ApiEnvelope<AppSettings>> {
    return this.client.get<ApiEnvelope<AppSettings>>("/v1/settings");
  }

  /**
   * Get notification types with display templates.
   *
   * Templates contain %s placeholder for actor name substitution.
   *
   * @returns Promise resolving to array of notification types
   *
   * @example
   * ```typescript
   * const response = await sdk.getNotificationTypes();
   * const types = sdk.unwrap(response);
   * // types = [{ name: "user_followed", description: "%s followed you" }, ...]
   * ```
   *
   * @category Settings
   */
  async getNotificationTypes(): Promise<ApiEnvelope<NotificationType[]>> {
    return this.client.get<ApiEnvelope<NotificationType[]>>("/v1/settings/notification-types");
  }

  /**
   * Get the current user's personal settings.
   *
   * @returns Promise resolving to user settings
   *
   * @category Settings
   */
  async getUserSettings(): Promise<ApiEnvelope<unknown>> {
    return this.client.get<ApiEnvelope<unknown>>('/v1/users/me/settings');
  }

  /**
   * Update the current user's personal settings.
   *
   * @param payload - Settings to update
   * @returns Promise resolving to updated settings
   *
   * @category Settings
   */
  async updateUserSettings(
    payload: Record<string, unknown>,
  ): Promise<ApiEnvelope<unknown>> {
    return this.client.patch<ApiEnvelope<unknown>>('/v1/users/me/settings', { body: payload });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Uploads / Imports
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Import a song from an external URL.
   *
   * @param payload - Import parameters (url, title, artist, etc.)
   * @returns Promise resolving to the upload job status
   *
   * @category Uploads
   */
  async importSong(payload: Record<string, unknown>): Promise<ApiEnvelope<UploadJob>> {
    return this.client.post<ApiEnvelope<UploadJob>>("/v1/songs/import", { body: payload });
  }

  /**
   * Upload a file to a specified endpoint.
   *
   * @param path - The API endpoint path
   * @param file - The file to upload
   * @param additionalData - Additional form fields to include
   * @returns Promise resolving to the upload response
   *
   * @category Uploads
   */
  async uploadFile(
    path: string,
    file: Blob,
    additionalData?: Record<string, unknown>,
  ): Promise<ApiEnvelope<unknown>> {
    const form = new FormData();
    form.append("file", file);
    if (additionalData) {
      Object.entries(additionalData).forEach(([key, value]) =>
        form.append(key, String(value)),
      );
    }
    return this.client.post<ApiEnvelope<unknown>>(path, { body: form });
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Analytics
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Get analytics dashboard data for songs.
   *
   * @param params - Optional filter parameters
   * @param params.startDate - Start date filter (ISO format)
   * @param params.endDate - End date filter (ISO format)
   * @param params.username - Filter by specific user
   * @returns Promise resolving to dashboard analytics data
   *
   * @category Analytics
   */
  async getAnalyticsDashboard(params?: {
    startDate?: string;
    endDate?: string;
    username?: string;
  }): Promise<ApiEnvelope<unknown>> {
    const queryParams = new URLSearchParams();
    if (params?.startDate) queryParams.append("start_date", params.startDate);
    if (params?.endDate) queryParams.append("end_date", params.endDate);
    if (params?.username) queryParams.append("username", params.username);
    const queryString = queryParams.toString();
    return this.client.get<ApiEnvelope<unknown>>(
      `/v1/analytics/songs/dashboard${queryString ? `?${queryString}` : ""}`,
    );
  }

  async getSongAnalytics(
    postId: number,
    params?: {
      startDate?: string;
      endDate?: string;
    },
  ): Promise<ApiEnvelope<unknown>> {
    const queryParams = new URLSearchParams();
    if (params?.startDate) queryParams.append("start_date", params.startDate);
    if (params?.endDate) queryParams.append("end_date", params.endDate);
    const queryString = queryParams.toString();
    return this.client.get<ApiEnvelope<unknown>>(
      `/v1/analytics/songs/song/${postId}${queryString ? `?${queryString}` : ""}`,
    );
  }

  async getAnalyticsTimeSeries(params: {
    metric: string;
    startDate?: string;
    endDate?: string;
    postId?: number;
    username?: string;
  }): Promise<ApiEnvelope<unknown>> {
    const queryParams = new URLSearchParams();
    queryParams.append("metric", params.metric);
    if (params.startDate) queryParams.append("start_date", params.startDate);
    if (params.endDate) queryParams.append("end_date", params.endDate);
    if (params.postId) queryParams.append("post_id", params.postId.toString());
    if (params.username) queryParams.append("username", params.username);
    return this.client.get<ApiEnvelope<unknown>>(
      `/v1/analytics/songs/time-series?${queryParams.toString()}`,
    );
  }

  async getTopSongs(params?: {
    startDate?: string;
    endDate?: string;
    limit?: number;
    username?: string;
  }): Promise<ApiEnvelope<unknown>> {
    const queryParams = new URLSearchParams();
    if (params?.startDate) queryParams.append("start_date", params.startDate);
    if (params?.endDate) queryParams.append("end_date", params.endDate);
    if (params?.limit) queryParams.append("limit", params.limit.toString());
    if (params?.username) queryParams.append("username", params.username);
    const queryString = queryParams.toString();
    return this.client.get<ApiEnvelope<unknown>>(
      `/v1/analytics/songs/top-songs${queryString ? `?${queryString}` : ""}`,
    );
  }

  async getAnalyticsDemographics(params?: {
    startDate?: string;
    endDate?: string;
    postId?: number;
  }): Promise<ApiEnvelope<unknown>> {
    const queryParams = new URLSearchParams();
    if (params?.startDate) queryParams.append("start_date", params.startDate);
    if (params?.endDate) queryParams.append("end_date", params.endDate);
    if (params?.postId) queryParams.append("post_id", params.postId.toString());
    const queryString = queryParams.toString();
    return this.client.get<ApiEnvelope<unknown>>(
      `/v1/analytics/songs/demographics${queryString ? `?${queryString}` : ""}`,
    );
  }

  // ---------------------------------------------------------------------------
  // Post Analytics
  // ---------------------------------------------------------------------------

  /**
   * Get analytics for a specific post (views, impressions, engagement).
   *
   * Only accessible by the post author or admins.
   *
   * @param ulid - The ULID of the post
   * @param params - Optional date range
   * @returns Promise resolving to post analytics data
   *
   * @category Analytics
   */
  async getPostAnalytics(
    ulid: string,
    params?: { startDate?: string; endDate?: string },
  ): Promise<ApiEnvelope<unknown>> {
    const queryParams = new URLSearchParams();
    if (params?.startDate) queryParams.append("start_date", params.startDate);
    if (params?.endDate) queryParams.append("end_date", params.endDate);
    const queryString = queryParams.toString();
    return this.client.get<ApiEnvelope<unknown>>(
      `/v1/analytics/posts/${encodeURIComponent(ulid)}${queryString ? `?${queryString}` : ""}`,
    );
  }

  /**
   * Get author analytics dashboard with aggregate metrics across all posts.
   *
   * @param params - Optional date range and content type filter
   * @returns Promise resolving to dashboard data
   *
   * @category Analytics
   */
  async getPostAnalyticsDashboard(params?: {
    startDate?: string;
    endDate?: string;
    contentType?: "post" | "song" | "video" | "all";
  }): Promise<ApiEnvelope<unknown>> {
    const queryParams = new URLSearchParams();
    if (params?.startDate) queryParams.append("start_date", params.startDate);
    if (params?.endDate) queryParams.append("end_date", params.endDate);
    if (params?.contentType) queryParams.append("content_type", params.contentType);
    const queryString = queryParams.toString();
    return this.client.get<ApiEnvelope<unknown>>(
      `/v1/analytics/posts/dashboard${queryString ? `?${queryString}` : ""}`,
    );
  }

  /**
   * Batch report post impressions (when posts appear in a user's feed).
   *
   * Call this when posts are rendered in the feed to track impressions.
   *
   * @param impressions - Array of impression events
   * @returns Promise resolving to count of recorded impressions
   *
   * @example
   * ```typescript
   * await sdk.reportPostImpressions([
   *   { postUlid: 'abc123...', context: 'feed' },
   *   { postUlid: 'def456...', context: 'profile' },
   * ]);
   * ```
   *
   * @category Analytics
   */
  async reportPostImpressions(
    impressions: Array<{ postUlid: string; context: "feed" | "profile" | "search" | "hashtag" | "embed" }>,
  ): Promise<ApiEnvelope<{ recorded: number }>> {
    return this.client.post<ApiEnvelope<{ recorded: number }>>(
      "/v1/analytics/posts/impressions",
      { body: { impressions } },
    );
  }

  // ---------------------------------------------------------------------------
  // CEO Dashboard
  // ---------------------------------------------------------------------------

  /**
   * Get CEO Dashboard summary metrics
   * @param params - Optional date range or preset (7d, 30d, 90d, 365d)
   * @returns Dashboard summary with key metrics and category breakdowns
   */
  async getCEODashboardSummary(params?: {
    preset?: "7d" | "30d" | "90d" | "365d";
    startDate?: string;
    endDate?: string;
  }): Promise<ApiEnvelope<DashboardSummary>> {
    const queryParams = new URLSearchParams();
    if (params?.preset) queryParams.append("preset", params.preset);
    if (params?.startDate) queryParams.append("start_date", params.startDate);
    if (params?.endDate) queryParams.append("end_date", params.endDate);
    const queryString = queryParams.toString();
    return this.client.get<ApiEnvelope<DashboardSummary>>(
      `/v1/admin/dashboard/summary${queryString ? `?${queryString}` : ""}`,
    );
  }

  /**
   * Get CEO Dashboard timeseries data for a specific metric
   * @param params - Metric name and optional date range
   * @returns Timeseries data points
   */
  async getCEODashboardTimeseries(params: {
    metric: string;
    preset?: "7d" | "30d" | "90d" | "365d";
    startDate?: string;
    endDate?: string;
  }): Promise<ApiEnvelope<DashboardTimeseries>> {
    const queryParams = new URLSearchParams();
    queryParams.append("metric", params.metric);
    if (params.preset) queryParams.append("preset", params.preset);
    if (params.startDate) queryParams.append("start_date", params.startDate);
    if (params.endDate) queryParams.append("end_date", params.endDate);
    return this.client.get<ApiEnvelope<DashboardTimeseries>>(
      `/v1/admin/dashboard/timeseries?${queryParams.toString()}`,
    );
  }

  /**
   * Get user listening distribution (logarithmic buckets)
   * @param params - Optional date range
   * @returns Distribution of users by listening time
   */
  async getCEODashboardListeningDistribution(params?: {
    preset?: "7d" | "30d" | "90d" | "365d";
    startDate?: string;
    endDate?: string;
  }): Promise<ApiEnvelope<DashboardListeningDistribution>> {
    const queryParams = new URLSearchParams();
    if (params?.preset) queryParams.append("preset", params.preset);
    if (params?.startDate) queryParams.append("start_date", params.startDate);
    if (params?.endDate) queryParams.append("end_date", params.endDate);
    const queryString = queryParams.toString();
    return this.client.get<ApiEnvelope<DashboardListeningDistribution>>(
      `/v1/admin/dashboard/listening-distribution${queryString ? `?${queryString}` : ""}`,
    );
  }

  /**
   * Get hourly active users for the last 24 hours
   * @returns Hourly active user counts
   */
  async getCEODashboardHourlyActiveUsers(): Promise<ApiEnvelope<DashboardHourlyActiveUsers>> {
    return this.client.get<ApiEnvelope<DashboardHourlyActiveUsers>>(
      "/v1/admin/dashboard/hourly-active-users",
    );
  }

  // ---------------------------------------------------------------------------
  // Push Notifications
  // ---------------------------------------------------------------------------

  async createPushSubscription(subscription: PushSubscriptionJSON): Promise<ApiEnvelope<unknown>> {
    return this.client.post<ApiEnvelope<unknown>>("/v1/subscriptions", {
      body: {
        endpoint: subscription.endpoint,
        publicKey: subscription.keys?.p256dh ?? null,
        authToken: subscription.keys?.auth ?? null,
        contentEncoding: "aes128gcm",
      },
    });
  }

  async deletePushSubscription(endpoint: string): Promise<void> {
    await this.client.delete("/v1/subscriptions", {
      body: { endpoint },
    });
  }

  // ---------------------------------------------------------------------------
  // Profile / User Likes
  // ---------------------------------------------------------------------------

  async getProfileLikes(params: {
    username: string;
    cursor?: string;
    rating?: number;
    per_page?: number;
  }): Promise<ApiEnvelope<unknown>> {
    // Include username in the path as per API specification
    const payload: Record<string, unknown> = {
      per_page: params.per_page || 20,
    };

    if (params.cursor) {
      payload.cursor = params.cursor;
    }

    if (params.rating !== undefined && params.rating > 0) {
      payload.rating = params.rating;
    }

    return this.client.post<ApiEnvelope<unknown>>(
      `/v1/profile/${params.username}/likes`,
      { body: payload }
    );
  }

  /**
   * Get liked posts for a user's profile with hydration.
   * Returns a FeedPage with full post objects.
   */
  async getProfileLikesFeed(username: string, cursor?: string | null): Promise<FeedPage> {
    const response = await this.getProfileLikes({
      username,
      cursor: cursor || undefined,
      per_page: 20,
      rating: 1, // Include all rated posts (1-5), not just highly rated (>=3)
    });

    const envelope = response as ApiEnvelope<any[]>;
    const collection = this.unwrap<any[]>(envelope);
    const nextCursor = this.extractNextCursor(envelope);

    if (!Array.isArray(collection) || collection.length === 0) {
      return { ulids: [], posts: [], nextCursor: null };
    }

    // Check if collection contains full post objects or just feed items
    const firstItem = collection[0];
    const hasContentFields = firstItem && (
      firstItem.body !== undefined ||
      firstItem.title !== undefined ||
      firstItem.content !== undefined ||
      firstItem.song_title !== undefined ||
      firstItem.songTitle !== undefined
    );

    if (hasContentFields) {
      // Collection contains full post objects - use them directly
      const posts = collection.map((item) => this.normalizePost(item)).filter(Boolean) as Post[];
      const ulids = posts.map((p) => p.ulid).filter((id): id is string => Boolean(id));
      return { ulids, posts, nextCursor: nextCursor ?? null };
    }

    // Extract ULIDs and hydrate
    const ulids = collection.map((item) => item.ulid).filter(Boolean);
    let posts: Post[] = [];

    if (ulids.length > 0) {
      const hydrated = await this.fetchPostsBatch(ulids);
      posts = ulids
        .map((id) => hydrated[id])
        .filter((post): post is Post => Boolean(post));
    }

    return { ulids, posts, nextCursor: nextCursor ?? null };
  }

  // ---------------------------------------------------------------------------
  // Engagement helpers for cache
  // ---------------------------------------------------------------------------

  async updateCachedEngagement(
    postUlid: Ulid,
    engagement: Record<string, unknown>,
  ): Promise<void> {
    const cache = await this.cachePromise;
    const cached = await cache.getPost(postUlid);
    if (!cached) return;

    // The engagement API returns data with:
    // - userReaction at top level
    // - postEngagement as a nested object with counts/reactions
    // We need to properly merge these into the cached post structure
    const { postEngagement: nestedEngagement, userReaction, ...otherFields } = engagement;

    // Build the new postEngagement by merging:
    // 1. Existing postEngagement
    // 2. Nested postEngagement from API (if present)
    // 3. userReaction (should be in postEngagement for our type)
    // 4. Other relevant fields
    const newPostEngagement = {
      ...cached.postEngagement,
      ...(nestedEngagement as Record<string, unknown> || {}),
      userReaction: userReaction as string | null | undefined,
    };

    const updated = {
      ...cached,
      ...otherFields, // Include any other fields like updatedAt
      postEngagement: newPostEngagement,
    };

    await cache.setPost(postUlid, updated);
  }

  // ---------------------------------------------------------------------------
  // Songs: detail + channels
  // ---------------------------------------------------------------------------

  async getSongDetail(songUlid: Ulid): Promise<ApiEnvelope<Post>> {
    return this.client.get<ApiEnvelope<Post>>(
      `/v1/songs/${encodeURIComponent(songUlid)}`,
    );
  }

  /**
   * Create a new song (audio post).
   * Audio and cover image should be uploaded via uploadMediaFile first.
   *
   * @param payload - Song creation payload
   * @param payload.groupName - Artist/group name
   * @param payload.songTitle - Song title
   * @param payload.audioUrl - URL of the uploaded audio file (from S3 multipart upload)
   * @param payload.songArt - Array of cover image URLs (optional)
   * @param payload.lyrics - Song lyrics (optional)
   * @param payload.genreId - Genre ID from app settings (optional)
   * @param payload.enterWsom - Whether to enter WSOM contest (deprecated, use enterWsomEvent)
   * @param payload.enterWsomEvent - WSOM event ID to enter the song into (optional)
   */
  async createSong(payload: {
    groupName: string;
    songTitle: string;
    audioUrl: string;
    songArt?: string[];
    lyrics?: string;
    genreId?: number;
    enterWsom?: boolean;
    enterWsomEvent?: number;
  }): Promise<Post> {
    const response = await this.client.put<ApiEnvelope<Post>>("/v1/songs/add", {
      body: payload,
    });
    const post = this.unwrap<Post>(response);

    // Read-after-write: fetch full post data to ensure we have complete data with all relationships
    // The create endpoint may return minimal data, so we fetch the full post
    const postId = this.getPostIdentifier(post);
    if (postId) {
      const fullPost = await this.getPostByUlid(postId, true);
      if (fullPost) {
        return fullPost;
      }
    }

    // Fallback to caching the create response if read-after-write fails
    await this.cachePost(post);
    return post;
  }

  async getSongChannels(): Promise<ApiEnvelope<SongChannel[]>> {
    return this.client.get<ApiEnvelope<SongChannel[]>>("/v1/songs/channels");
  }

  async listSongChannels(): Promise<ApiEnvelope<SongChannel[]>> {
    return this.client.get<ApiEnvelope<SongChannel[]>>("/v1/songs/channels/list");
  }

  /**
   * Generate a personalized mix queue based on a seed song.
   * Returns a queue of 30 songs similar to the seed, based on genre,
   * user listening history, and engagement data.
   *
   * @param seedUlid - The ULID of the seed song to generate the mix from
   * @returns Queue of posts and metadata
   */
  async generateMixQueue(seedUlid: Ulid): Promise<{
    queue: Post[];
    seed_post: Post;
    queue_size: number;
  }> {
    const response = await this.client.post<
      ApiEnvelope<{
        queue: Post[];
        seed_post: Post;
        queue_size: number;
      }>
    >("/v1/songs/generate-queue", {
      body: { seed_ulid: seedUlid },
    });
    return this.unwrap(response);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Chat / Conversations
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Get all chat groups/conversations for the current user.
   *
   * @param params - Optional query parameters for filtering/pagination
   * @returns Promise resolving to array of chat groups
   *
   * @example
   * ```typescript
   * const response = await sdk.getChatGroups();
   * const groups = sdk.unwrap(response);
   * groups.forEach(g => console.log(`${g.name}: ${g.unreadCount} unread`));
   * ```
   *
   * @category Chat
   */
  async getChatGroups(params?: Record<string, unknown>): Promise<ApiEnvelope<ChatGroup[]>> {
    return this.client.get<ApiEnvelope<ChatGroup[]>>("/v1/chat/groups", { query: params });
  }

  /**
   * Create a new chat group/conversation.
   *
   * @param payload - Group creation data (members, name, etc.)
   * @returns Promise resolving to the created chat group
   *
   * @category Chat
   */
  async createChatGroup(
    payload: CreateChatGroupPayload,
  ): Promise<ApiEnvelope<ChatGroup>> {
    return this.client.post<ApiEnvelope<ChatGroup>>("/v1/chat/groups", {
      body: payload as unknown as Record<string, unknown>,
    });
  }

  /**
   * Mark all messages in a chat group as read.
   *
   * @param groupUlid - The ULID of the chat group
   *
   * @category Chat
   */
  async markChatGroupRead(groupUlid: string): Promise<void> {
    await this.client.post(`/v1/chat/groups/${encodeURIComponent(groupUlid)}/read`);
  }

  /**
   * Mute push notifications for new messages in a chat group.
   *
   * Pass `null` to unmute. To mute forever, pass a far-future time.
   *
   * @param groupUlid - The ULID of the chat group
   * @param until - ISO 8601 time to mute until (must be in the future), or null to unmute
   * @returns Promise resolving to the stored mute time
   *
   * @category Chat
   */
  async muteChatGroup(
    groupUlid: string,
    until: string | null,
  ): Promise<ApiEnvelope<ChatMuteState>> {
    return this.client.post<ApiEnvelope<ChatMuteState>>(
      `/v1/chat/groups/${encodeURIComponent(groupUlid)}/mute`,
      { body: { until } },
    );
  }

  /**
   * Get messages from a chat group.
   *
   * @param groupUlid - The ULID of the chat group
   * @param params - Optional query parameters for pagination
   * @returns Promise resolving to array of chat messages
   *
   * @example
   * ```typescript
   * const response = await sdk.getChatMessages(groupUlid);
   * const messages = sdk.unwrap(response);
   * messages.forEach(m => console.log(`${m.sender?.username}: ${m.body}`));
   * ```
   *
   * @category Chat
   */
  async getChatMessages(
    groupUlid: string,
    params?: Record<string, unknown>,
  ): Promise<ChatMessagesPage> {
    const raw = await this.client.get<Record<string, unknown>>(
      `/v1/chat/groups/${encodeURIComponent(groupUlid)}/messages`,
      { query: params },
    );
    return this.normalizeChatMessagesPage(raw, groupUlid);
  }

  /**
   * Normalize a raw chat-messages response into a {@link ChatMessagesPage}.
   *
   * The backend returns the message array under `data` (with `messages` kept as
   * a back-compat alias) and the cursor under `next_cursor`/`nextCursor`. Each
   * message is a CHAT-type post, so sender identity is flattened here.
   *
   * @category Chat
   */
  private normalizeChatMessagesPage(
    raw: unknown,
    groupUlid: string,
  ): ChatMessagesPage {
    const obj = (raw ?? {}) as Record<string, unknown>;

    let rawMessages: unknown[] = [];
    if (Array.isArray(obj)) {
      rawMessages = obj as unknown[];
    } else if (Array.isArray(obj.data)) {
      rawMessages = obj.data as unknown[];
    } else if (Array.isArray(obj.messages)) {
      rawMessages = obj.messages as unknown[];
    } else if (obj.data && typeof obj.data === "object") {
      const inner = obj.data as Record<string, unknown>;
      if (Array.isArray(inner.data)) rawMessages = inner.data as unknown[];
      else if (Array.isArray(inner.messages))
        rawMessages = inner.messages as unknown[];
    }

    const data = rawMessages
      .filter(
        (m): m is Record<string, unknown> =>
          m != null &&
          typeof m === "object" &&
          ((m as Record<string, unknown>).id != null ||
            (m as Record<string, unknown>).ulid != null),
      )
      .map((m) => this.normalizeChatMessage(m, groupUlid));

    const nextCursor =
      (obj.next_cursor as string | null | undefined) ??
      (obj.nextCursor as string | null | undefined) ??
      null;

    const hasMore =
      (obj.has_more as boolean | undefined) ??
      (obj.hasMore as boolean | undefined) ??
      (data.length > 0 && !!nextCursor);

    return { data, nextCursor, hasMore };
  }

  /**
   * Normalize a single raw chat message (CHAT-type post payload) into the flat
   * {@link ChatMessage} shape.
   *
   * @category Chat
   */
  private normalizeChatMessage(
    raw: Record<string, unknown>,
    groupUlid?: string,
  ): ChatMessage {
    const user = raw.user as Record<string, unknown> | undefined;
    const userId = (user?.userId as string | undefined) ?? (raw.userId as string | undefined);
    const username = raw.username as string | undefined;

    const images = Array.isArray(raw.images)
      ? (raw.images as unknown[]).filter(
          (i): i is ChatAttachment =>
            !!i && typeof i === "object" && "url" in (i as object),
        )
      : undefined;

    return {
      ...raw,
      id: String(raw.id ?? raw.ulid ?? ""),
      ulid: raw.ulid as string | undefined,
      groupUlid:
        (raw.groupUlid as string | undefined) ??
        (raw.groupId as string | undefined) ??
        groupUlid,
      username,
      userId,
      senderId: userId,
      senderUlid: userId,
      user: user as ChatMessage["user"],
      sender: userId
        ? {
            ulid: userId,
            username: username ?? "",
            name: (user?.name as string | undefined) ?? username,
            avatar: user?.avatar as string | undefined,
          }
        : undefined,
      body: (raw.body as string | undefined) ?? "",
      attachments: images,
      images,
      createdAt: raw.createdAt as string | undefined,
      readAt: raw.readAt as string | null | undefined,
      reactionCounts:
        ((raw.postEngagement as Record<string, unknown> | undefined)?.reactionCounts as
          | Record<string, number>
          | undefined) ?? (raw.reactionCounts as Record<string, number> | undefined),
      userReaction: raw.userReaction as string | null | undefined,
    };
  }

  /**
   * Send a message to a chat group.
   *
   * @param groupUlid - The ULID of the chat group
   * @param payload - Message data (body text, attachments, etc.)
   * @returns Promise resolving to the sent message
   *
   * @example
   * ```typescript
   * const response = await sdk.sendChatMessage(groupUlid, { body: 'Hello!' });
   * const message = sdk.unwrap(response);
   * ```
   *
   * @category Chat
   */
  async sendChatMessage(
    groupUlid: string,
    payload: SendChatMessagePayload,
  ): Promise<ApiEnvelope<ChatMessage>> {
    const raw = await this.client.post<Record<string, unknown>>(
      `/v1/chat/groups/${encodeURIComponent(groupUlid)}/messages`,
      { body: payload as unknown as Record<string, unknown> },
    );
    // Backend wraps the sent message under `data`; tolerate a flat body too.
    const obj = (raw ?? {}) as Record<string, unknown>;
    const inner =
      obj.data && typeof obj.data === "object"
        ? (obj.data as Record<string, unknown>)
        : obj;
    return { data: this.normalizeChatMessage(inner, groupUlid) };
  }

  /**
   * Find or create a 1:1 DM conversation with a specific user.
   *
   * If a DM already exists between the current user and the target user,
   * it returns the existing conversation. Otherwise, creates a new one.
   *
   * @param userUlid - The ULID of the user to DM
   * @returns Promise resolving to the DM conversation
   *
   * @example
   * ```typescript
   * const response = await sdk.findOrCreateDm(targetUserUlid);
   * const dm = sdk.unwrap(response);
   * await sdk.sendChatMessage(dm.ulid, { body: 'Hey!' });
   * ```
   *
   * @category Chat
   */
  async findOrCreateDm(userUlid: string): Promise<ApiEnvelope<ChatGroup>> {
    return this.client.post<ApiEnvelope<ChatGroup>>(
      `/v1/chat/dm/${encodeURIComponent(userUlid)}`,
    );
  }

  /**
   * List DM conversations only (excludes group chats).
   *
   * @param params - Optional query parameters
   * @returns Promise resolving to array of DM conversations
   *
   * @category Chat
   */
  async getDmConversations(params?: Record<string, unknown>): Promise<ApiEnvelope<ChatGroup[]>> {
    return this.client.get<ApiEnvelope<ChatGroup[]>>("/v1/chat/groups", {
      query: { ...params, type: "dm" },
    });
  }

  /**
   * Edit the body of a chat message.
   *
   * Only the author can edit, within the tenant's post edit window.
   *
   * @param groupUlid - The ULID of the chat group
   * @param messageUlid - The ULID of the message to edit
   * @param payload - The new message body
   * @returns Promise resolving to the updated message (`edited` is true)
   *
   * @category Chat
   */
  async editChatMessage(
    groupUlid: string,
    messageUlid: string,
    payload: EditChatMessagePayload,
  ): Promise<ApiEnvelope<ChatMessage>> {
    const raw = await this.client.patch<Record<string, unknown>>(
      `/v1/chat/groups/${encodeURIComponent(groupUlid)}/messages/${encodeURIComponent(messageUlid)}`,
      { body: payload as unknown as Record<string, unknown> },
    );
    const obj = (raw ?? {}) as Record<string, unknown>;
    const inner =
      obj.data && typeof obj.data === "object"
        ? (obj.data as Record<string, unknown>)
        : obj;
    return { data: this.normalizeChatMessage(inner, groupUlid) };
  }

  /**
   * Delete a chat message.
   *
   * The author, the group owner and group moderators can delete a message.
   *
   * @param groupUlid - The ULID of the chat group
   * @param messageUlid - The ULID of the message to delete
   *
   * @category Chat
   */
  async deleteChatMessage(groupUlid: string, messageUlid: string): Promise<void> {
    await this.client.delete(
      `/v1/chat/groups/${encodeURIComponent(groupUlid)}/messages/${encodeURIComponent(messageUlid)}`,
    );
  }

  /**
   * Get the total unread chat message count across all conversations.
   *
   * Useful for a global badge counter.
   *
   * @returns Promise resolving to `{ unreadCount }`
   *
   * @example
   * ```typescript
   * const { unreadCount } = await sdk.getChatUnreadCount();
   * ```
   *
   * @category Chat
   */
  async getChatUnreadCount(): Promise<{ unreadCount: number }> {
    const raw = await this.client.get<Record<string, unknown>>(
      "/v1/chat/unread-count",
    );
    const obj = (raw ?? {}) as Record<string, unknown>;
    // Backend returns `{ unread_count }`; tolerate `{ data: { unread_count } }`
    // and camelCase variants.
    const inner =
      obj.data && typeof obj.data === "object"
        ? (obj.data as Record<string, unknown>)
        : obj;
    const count =
      (inner.unread_count as number | undefined) ??
      (inner.unreadCount as number | undefined) ??
      0;
    return { unreadCount: Number(count) || 0 };
  }

  // ---------------------------------------------------------------------------
  // Group Moderation (for MODERATED visibility groups)
  // ---------------------------------------------------------------------------

  /**
   * Get posts pending moderation for a group
   * @param groupUlid - The group's ULID
   * @param params - Optional pagination params (cursor, limit)
   */
  async getModerationQueue(
    groupUlid: string,
    params?: { cursor?: string; limit?: number },
  ): Promise<ModerationQueueResponse> {
    const response = await this.client.get<ApiEnvelope<ModerationQueueResponse>>(
      `/v1/group/${encodeURIComponent(groupUlid)}/moderation-queue`,
      { query: params },
    );
    return this.unwrap<ModerationQueueResponse>(response);
  }

  /**
   * Approve a pending post in a moderated group
   * @param groupUlid - The group's ULID
   * @param postUlid - The post's ULID to approve
   */
  async approvePost(
    groupUlid: string,
    postUlid: string,
  ): Promise<ModerationActionResponse> {
    const response = await this.client.post<ApiEnvelope<ModerationActionResponse>>(
      `/v1/group/${encodeURIComponent(groupUlid)}/posts/${encodeURIComponent(postUlid)}/approve`,
    );
    const result = this.unwrap<ModerationActionResponse>(response);

    // Update the post's moderation status in Dexie cache
    const cache = await this.cachePromise;
    const cachedPost = await cache.getPost(postUlid);
    if (cachedPost) {
      await cache.setPost(postUlid, {
        ...cachedPost,
        group_moderation_status: "approved",
      });
    }

    return result;
  }

  /**
   * Reject a pending post in a moderated group
   * @param groupUlid - The group's ULID
   * @param postUlid - The post's ULID to reject
   * @param reason - Reason for rejection (will be sent to the author)
   */
  async rejectPost(
    groupUlid: string,
    postUlid: string,
    reason: string,
  ): Promise<ModerationActionResponse> {
    const response = await this.client.post<ApiEnvelope<ModerationActionResponse>>(
      `/v1/group/${encodeURIComponent(groupUlid)}/posts/${encodeURIComponent(postUlid)}/reject`,
      { body: { reason } },
    );
    const result = this.unwrap<ModerationActionResponse>(response);

    // Remove the rejected post from Dexie cache
    const cache = await this.cachePromise;
    await cache.deletePost(postUlid);

    return result;
  }

  // ---------------------------------------------------------------------------
  // Content Moderation Feed (025-moderation-feed)
  // ---------------------------------------------------------------------------

  /**
   * Get the moderation feed with optional filters.
   * GET /v1/moderation/feed
   *
   * @param filters - Optional filters for the feed
   * @returns Paginated moderation feed items
   */
  async getModerationFeed(
    filters: ModerationFeedFilters = {}
  ): Promise<ModerationFeedResponse> {
    const query: Record<string, string> = {};
    if (filters.content_type) query.content_type = filters.content_type;
    if (filters.violation_type) query.violation_type = filters.violation_type;
    if (filters.status) query.status = filters.status;
    if (filters.source) query.source = filters.source;
    if (filters.date_from) query.date_from = filters.date_from;
    if (filters.date_to) query.date_to = filters.date_to;
    if (filters.cursor) query.cursor = filters.cursor;
    if (filters.limit) query.limit = String(filters.limit);

    // API returns { data: [...], meta: {...} } directly (no ApiEnvelope wrapper)
    const response = await this.client.get<ModerationFeedResponse>(
      "/v1/moderation/feed",
      { query: Object.keys(query).length > 0 ? query : undefined }
    );
    return response;
  }

  /**
   * Get a single moderation feed item by ID.
   * GET /v1/moderation/feed/{itemId}
   *
   * @param itemId - The moderation item ID
   * @returns The moderation feed item
   */
  async getModerationItem(itemId: string): Promise<ModerationFeedItemResponse> {
    const response = await this.client.get<ApiEnvelope<ModerationFeedItemResponse>>(
      `/v1/moderation/feed/${encodeURIComponent(itemId)}`
    );
    return this.unwrap<ModerationFeedItemResponse>(response);
  }

  /**
   * Take a moderation action on a feed item.
   * POST /v1/moderation/feed/{itemId}/action
   *
   * @param itemId - The moderation item ID
   * @param action - The action to take
   * @returns Action result with updated item and user status
   */
  async takeModerationAction(
    itemId: string,
    action: ModerationFeedActionRequest
  ): Promise<ModerationFeedActionResponse> {
    const response = await this.client.post<ApiEnvelope<ModerationFeedActionResponse>>(
      `/v1/moderation/feed/${encodeURIComponent(itemId)}/action`,
      { body: action }
    );
    return this.unwrap<ModerationFeedActionResponse>(response);
  }

  /**
   * Get moderation history for a specific piece of content.
   * GET /v1/moderation/history/content/{type}/{ulid}
   *
   * @param contentType - The content type (post, comment, playlist)
   * @param contentUlid - The content ULID
   * @returns Content moderation history
   */
  async getContentModerationHistory(
    contentType: 'post' | 'comment' | 'playlist',
    contentUlid: string
  ): Promise<ModerationFeedContentHistoryResponse> {
    const response = await this.client.get<ApiEnvelope<ModerationFeedContentHistoryResponse>>(
      `/v1/moderation/history/content/${encodeURIComponent(contentType)}/${encodeURIComponent(contentUlid)}`
    );
    return this.unwrap<ModerationFeedContentHistoryResponse>(response);
  }

  /**
   * Get violation history for a specific user.
   * GET /v1/moderation/history/user/{ulid}
   *
   * @param userUlid - The user ULID
   * @returns User violation history
   */
  async getUserViolationHistory(
    userUlid: string
  ): Promise<ModerationFeedUserHistoryResponse> {
    const response = await this.client.get<ApiEnvelope<ModerationFeedUserHistoryResponse>>(
      `/v1/moderation/history/user/${encodeURIComponent(userUlid)}`
    );
    return this.unwrap<ModerationFeedUserHistoryResponse>(response);
  }

  /**
   * Get moderation statistics.
   * GET /v1/moderation/stats
   *
   * @returns Moderation statistics
   */
  async getModerationStats(): Promise<ModerationFeedStatsResponse> {
    const response = await this.client.get<ApiEnvelope<ModerationFeedStatsResponse>>(
      "/v1/moderation/stats"
    );
    return this.unwrap<ModerationFeedStatsResponse>(response);
  }

  // ---------------------------------------------------------------------------
  // User Genre Preferences
  // ---------------------------------------------------------------------------

  /**
   * Get current user's genre preferences
   */
  async getGenrePreferences(): Promise<GenrePreferencesResponse> {
    const response = await this.client.get<ApiEnvelope<GenrePreferencesResponse>>(
      "/v1/users/me/genre-preferences",
    );
    return this.unwrap<GenrePreferencesResponse>(response);
  }

  /**
   * Update multiple genre preferences at once
   */
  async updateGenrePreferences(
    preferences: GenrePreferenceUpdate[],
  ): Promise<{ message: string; updatedCount: number }> {
    // Transform camelCase to snake_case for backend API
    const transformedPreferences = preferences.map((pref) => ({
      genre_id: pref.genreId,
      is_enabled: pref.isEnabled,
      ...(pref.sortOrder !== undefined && { sort_order: pref.sortOrder }),
    }));

    const response = await this.client.put<
      ApiEnvelope<{ message: string; updatedCount: number }>
    >("/v1/users/me/genre-preferences", {
      body: { preferences: transformedPreferences },
    });
    return this.unwrap<{ message: string; updatedCount: number }>(response);
  }

  /**
   * Toggle a single genre preference on/off
   */
  async toggleGenrePreference(
    genreId: number,
  ): Promise<{ message: string; genreId: number; isEnabled: boolean }> {
    const response = await this.client.patch<
      ApiEnvelope<{ message: string; genreId: number; isEnabled: boolean }>
    >(`/v1/users/me/genre-preferences/${genreId}/toggle`);
    return this.unwrap<{ message: string; genreId: number; isEnabled: boolean }>(response);
  }

  /**
   * Reset genre preferences to defaults (all tenant-enabled genres)
   */
  async resetGenrePreferences(): Promise<{ message: string; enabledCount: number }> {
    const response = await this.client.post<
      ApiEnvelope<{ message: string; enabledCount: number }>
    >("/v1/users/me/genre-preferences/reset");
    return this.unwrap<{ message: string; enabledCount: number }>(response);
  }

  // ---------------------------------------------------------------------------
  // Artist Catalog Entitlements (AI Artist Hub)
  // ---------------------------------------------------------------------------

  /**
   * Get the authenticated user's artist catalog entitlements.
   *
   * Returns plan flags plus hosted song count and storage usage for AI Artist Hub.
   *
   * @category Users
   *
   * @example
   * ```typescript
   * const entitlements = await sdk.getArtistEntitlements();
   * console.log(`${entitlements.songsUsed}/${entitlements.songsLimit ?? '∞'} songs`);
   * ```
   */
  async getArtistEntitlements(): Promise<ArtistEntitlements> {
    const response = await this.client.get<ApiEnvelope<Record<string, unknown>>>(
      "/v1/users/me/entitlements",
    );
    const raw = this.unwrap<Record<string, unknown>>(response);
    return this.normalizeArtistEntitlements(raw);
  }

  private normalizeArtistEntitlements(raw: Record<string, unknown>): ArtistEntitlements {
    const data = snakeToCamelObject(raw) as Partial<ArtistEntitlements>;
    const songsLimit =
      data.songsLimit === null || raw.songs_limit === null
        ? null
        : Number(data.songsLimit ?? raw.songs_limit ?? 10);

    return {
      artistPro: Boolean(data.artistPro),
      artistStudio: Boolean(data.artistStudio),
      songsUsed: Number(data.songsUsed ?? 0),
      songsLimit,
      storageBytesUsed: Number(data.storageBytesUsed ?? 0),
      storageBytesLimit: Number(data.storageBytesLimit ?? 0),
    };
  }

  /**
   * Start Stripe Checkout for Artist Pro or Artist Studio.
   *
   * @category Users
   */
  async startArtistSubscriptionCheckout(
    input: ArtistSubscriptionCheckoutInput,
  ): Promise<ArtistSubscriptionCheckoutResult> {
    const response = await this.client.post<ApiEnvelope<Record<string, unknown>>>(
      "/v1/users/me/artist-subscription/checkout",
      {
        body: {
          plan: input.plan,
          success_url: input.successUrl,
          cancel_url: input.cancelUrl,
        },
      },
    );
    const raw = this.unwrap<Record<string, unknown>>(response);
    const checkoutUrl = String(raw.checkout_url ?? raw.checkoutUrl ?? "");
    if (!checkoutUrl) {
      throw new Error("Checkout URL missing from server response.");
    }
    return { checkoutUrl };
  }

  /**
   * Confirm Artist subscription after Stripe redirect.
   *
   * Syncs the subscription when webhooks have not arrived yet (common in local dev).
   *
   * @category Users
   */
  async confirmArtistSubscriptionCheckout(sessionId: string): Promise<ArtistEntitlements> {
    const response = await this.client.post<ApiEnvelope<Record<string, unknown>>>(
      "/v1/users/me/artist-subscription/confirm",
      { body: { session_id: sessionId } },
    );
    const raw = this.unwrap<Record<string, unknown>>(response);
    return this.normalizeArtistEntitlements(raw);
  }

  /**
   * Get trending genres by percentage of audio views
   * Returns genres ordered by popularity (trendingScore)
   */
  async getTrendingGenres(): Promise<TrendingGenre[]> {
    const response = await this.client.get<ApiEnvelope<TrendingGenre[]>>(
      "/v1/songs/feed/trending/genres",
    );
    return this.unwrap<TrendingGenre[]>(response);
  }

  /**
   * Trending creators ranked by recent video views.
   *
   * @param params.kind - "videos" (long-form, default) or "shorts" (vertical/SHORT).
   *   Selects the backing endpoint; both return the same TrendingUser shape.
   */
  async getTrendingUsers(params?: {
    limit?: number;
    kind?: "videos" | "shorts";
  }): Promise<TrendingUser[]> {
    const queryParams = new URLSearchParams();
    if (params?.limit) {
      queryParams.append("limit", params.limit.toString());
    }
    const queryString = queryParams.toString();
    const path =
      params?.kind === "shorts"
        ? "/v1/posts/feed/trending/shorts/users"
        : "/v1/posts/feed/trending/users";
    const response = await this.client.get<ApiEnvelope<TrendingUser[]>>(
      `${path}${queryString ? `?${queryString}` : ""}`,
    );
    return this.unwrap<TrendingUser[]>(response);
  }

  /**
   * Get trending hashtags
   * Returns hashtags ordered by usage count
   * TODO: Switch back to /v1/trending/hashtags/last24 once we have more users
   */
  async getTrendingHashtags(limit: number = 5): Promise<TrendingHashtag[]> {
    const response = await this.client.get<ApiEnvelope<{ hashtags: TrendingHashtag[] }>>(
      "/v1/trending/hashtags/allTime",
    );
    const data = this.unwrap<{ hashtags: TrendingHashtag[] }>(response);
    return (data.hashtags || []).slice(0, limit);
  }

  /**
   * Get trending songs for sidebar display
   * Returns songs with title, artist, cover image, and play count
   */
  async getTrendingSongs(limit: number = 5, bypassCache: boolean = false): Promise<TrendingSong[]> {
    const params = new URLSearchParams();
    params.append('limit', limit.toString());
    if (bypassCache) {
      params.append('nocache', '1');
    }
    const response = await this.client.get<ApiEnvelope<TrendingSong[]>>(
      `/v1/songs/feed/trending/sidebar?${params.toString()}`,
    );
    return this.unwrap<TrendingSong[]>(response);
  }

  // ---------------------------------------------------------------------------
  // Signup / Demographics
  // ---------------------------------------------------------------------------

  /**
   * Get signup configuration including demographic questions and legal documents
   * Returns questions with their options and current user responses
   */
  async getSignupConfig(): Promise<SignupConfig> {
    const response = await this.client.get<ApiEnvelope<SignupConfig>>(
      "/v1/signup/config",
    );
    return this.unwrap<SignupConfig>(response);
  }

  /**
   * Save demographic question responses
   * @param responses - Array of question responses to save
   */
  async saveDemographicResponses(
    responses: DemographicResponseInput[],
  ): Promise<{ message: string }> {
    const response = await this.client.post<ApiEnvelope<{ message: string }>>(
      "/v1/signup/responses",
      { body: { responses } },
    );
    return this.unwrap<{ message: string }>(response);
  }

  /**
   * Accept legal agreement documents
   * @param documents - Array of document acceptances with timestamps
   */
  async acceptAgreements(
    documents: AgreementAcceptanceInput[],
  ): Promise<{ message: string }> {
    const response = await this.client.post<ApiEnvelope<{ message: string }>>(
      "/v1/signup/agreements",
      { body: { documents } },
    );
    return this.unwrap<{ message: string }>(response);
  }

  /**
   * Mark account setup as complete
   * Validates all requirements are met before completing
   */
  async completeSignup(): Promise<{ message: string }> {
    const response = await this.client.post<ApiEnvelope<{ message: string }>>(
      "/v1/signup/complete",
    );
    return this.unwrap<{ message: string }>(response);
  }

  // ---------------------------------------------------------------------------
  // Passkey (WebAuthn) Methods
  // ---------------------------------------------------------------------------

  /**
   * Check if email has registered passkeys
   * Note: This endpoint does not require authentication
   */
  async passkeyCheckHasPasskeys(email: string): Promise<PasskeyCheckResponse> {
    const response = await this.client.post<PasskeyCheckResponse>(
      "/v1/auth/passkey/check",
      { body: { email }, skipAuth: true },
    );
    return snakeToCamelObject(this.unwrap(response));
  }

  /**
   * Get WebAuthn authentication options for passkey login
   * Note: This endpoint does not require authentication
   * @param email Optional email to filter available credentials
   */
  async passkeyGetAuthenticateOptions(
    email?: string,
  ): Promise<PasskeyAuthenticateOptionsResponse> {
    const response = await this.client.post<PasskeyAuthenticateOptionsResponse>(
      "/v1/auth/passkey/authenticate-options",
      { body: email ? { email } : {}, skipAuth: true },
    );
    return snakeToCamelObject(this.unwrap(response));
  }

  /**
   * Authenticate with a passkey credential
   * Note: This endpoint does not require authentication
   * @param sessionId Session ID from authenticate-options call
   * @param credential The WebAuthn credential response
   */
  async passkeyAuthenticate(
    sessionId: string,
    credential: unknown,
  ): Promise<PasskeyAuthenticateResponse> {
    const response = await this.client.post<PasskeyAuthenticateResponse>(
      "/v1/auth/passkey/authenticate",
      {
        body: { session_id: sessionId, credential },
        skipAuth: true,
        credentials: this.useRefreshCookie ? "include" : undefined,
      },
    );
    return snakeToCamelObject(this.unwrap(response));
  }

  /**
   * Get WebAuthn registration options for adding a new passkey
   * @param name Display name for the passkey
   */
  async passkeyGetRegisterOptions(
    name: string,
  ): Promise<PasskeyRegisterOptionsResponse> {
    const response = await this.client.post<PasskeyRegisterOptionsResponse>(
      "/v1/auth/passkey/register-options",
      { body: { name } },
    );
    return this.unwrap(response);
  }

  /**
   * Register a new passkey credential
   * @param credential The WebAuthn credential response
   */
  async passkeyRegister(credential: unknown): Promise<PasskeyRegisterResponse> {
    const response = await this.client.post<PasskeyRegisterResponse>(
      "/v1/auth/passkey/register",
      { body: { credential } },
    );
    return snakeToCamelObject(this.unwrap(response));
  }

  /**
   * List all passkeys for the current user
   */
  async passkeyList(): Promise<Passkey[]> {
    const response = await this.client.get<PasskeyListResponse>(
      "/v1/auth/passkeys",
    );
    const result = snakeToCamelObject(this.unwrap(response));
    return result.passkeys ?? [];
  }

  /**
   * Rename a passkey
   * @param id Passkey ID
   * @param name New name for the passkey
   */
  async passkeyRename(id: string, name: string): Promise<PasskeyUpdateResponse> {
    const response = await this.client.patch<PasskeyUpdateResponse>(
      `/v1/auth/passkeys/${id}`,
      { body: { name } },
    );
    return snakeToCamelObject(this.unwrap(response));
  }

  /**
   * Delete a passkey
   * @param id Passkey ID
   */
  async passkeyDelete(id: string): Promise<void> {
    await this.client.delete(`/v1/auth/passkeys/${id}`);
  }

  // ---------------------------------------------------------------------------
  // Poll Methods
  // ---------------------------------------------------------------------------

  /**
   * Get poll data for a post
   */
  async pollGet(postUlid: string): Promise<Poll | null> {
    const response = await this.client.get<{ poll: Poll | null }>(
      `/v1/posts/${postUlid}/polls`,
    );
    const result = this.unwrap(response);
    return result.poll ?? null;
  }

  /**
   * Get current user's vote on a poll
   */
  async pollGetMyVote(postUlid: string): Promise<PollUserVote | null> {
    const response = await this.client.get<{ vote: PollUserVote | null }>(
      `/v1/posts/${postUlid}/polls/me`,
    );
    const result = this.unwrap(response);
    return result.vote ?? null;
  }

  /**
   * Vote on a poll
   * @param postUlid Post ULID
   * @param optionId Poll option ID to vote for. Must be a string because
   *                 option IDs are 64-bit snowflakes that exceed
   *                 `Number.MAX_SAFE_INTEGER`.
   */
  async pollVote(postUlid: string, optionId: string): Promise<Poll> {
    const response = await this.client.post<{ poll: Poll }>(
      `/v1/posts/${postUlid}/polls/vote`,
      { body: { optionId } },
    );
    const result = this.unwrap(response);
    return result.poll;
  }

  /**
   * Remove vote from a poll
   */
  async pollRemoveVote(postUlid: string): Promise<Poll> {
    const response = await this.client.delete<{ poll: Poll }>(
      `/v1/posts/${postUlid}/polls/vote`,
    );
    const result = this.unwrap(response);
    return result.poll;
  }

  /**
   * Batch fetch polls for multiple posts
   * @param postUlids Array of post ULIDs
   */
  async pollBatchGet(postUlids: string[]): Promise<BatchPollsResponse> {
    const response = await this.client.post<BatchPollsResponse>(
      "/v1/posts/polls/batch",
      { body: { ulids: postUlids } },
    );
    return this.unwrap(response);
  }

  // ---------------------------------------------------------------------------
  // Trending Methods
  // ---------------------------------------------------------------------------

  /**
   * Get trending posts feed (all post types)
   * Hydrates posts with full data via batch fetch
   */
  async trendingGetPosts(cursor?: string): Promise<FeedPage> {
    const params = new URLSearchParams();
    if (cursor) params.append("cursor", cursor);

    const queryString = params.toString();
    const endpoint = `/v1/trending/posts${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<ApiEnvelope<Post[]>>(endpoint);
    const feedItems = this.unwrap(response) ?? [];

    // Extract ULIDs from feed items (they are objects with { ulid: "..." })
    const ulids = (Array.isArray(feedItems) ? feedItems : [])
      .map((item) => item.ulid || item.id)
      .filter((u): u is string => !!u);

    this.log(`[SDK] 📊 trendingGetPosts: Got ${ulids.length} ULIDs from feed endpoint`);

    // Hydrate posts with full data via batch fetch
    const hydratedPosts = await this.fetchPostsBatch(ulids);
    this.log(`[SDK] 💧 trendingGetPosts: Hydrated ${Object.keys(hydratedPosts).length} posts`);

    // Map hydrated posts back to original order
    const posts = ulids
      .map((ulid) => hydratedPosts[ulid])
      .filter((p): p is Post => !!p);

    return {
      ulids,
      posts,
      nextCursor: this.extractNextCursor(response as ApiEnvelope<unknown>),
    };
  }

  /**
   * Get trending songs feed
   * Hydrates posts with full data via batch fetch
   */
  async trendingGetSongs(cursor?: string): Promise<FeedPage> {
    const params = new URLSearchParams();
    if (cursor) params.append("cursor", cursor);

    const queryString = params.toString();
    const endpoint = `/v1/songs/feed/trending${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<ApiEnvelope<Post[]>>(endpoint);
    const feedItems = this.unwrap(response) ?? [];

    // Extract ULIDs from feed items (they may be minimal post objects)
    const ulids = feedItems
      .map((item) => item.ulid || item.id)
      .filter((u): u is string => !!u);

    this.log(`[SDK] 📊 trendingGetSongs: Got ${ulids.length} ULIDs from feed endpoint`);

    // Hydrate posts with full data via batch fetch
    // This ensures we have title, images, and all other fields
    const hydratedPosts = await this.fetchPostsBatch(ulids);
    this.log(`[SDK] 💧 trendingGetSongs: Hydrated ${Object.keys(hydratedPosts).length} posts`);

    // Map hydrated posts back to original order
    const posts = ulids
      .map((ulid) => hydratedPosts[ulid])
      .filter((p): p is Post => !!p);

    return {
      ulids,
      posts,
      nextCursor: this.extractNextCursor(response as ApiEnvelope<unknown>),
    };
  }

  /**
   * Get trending videos feed
   * Hydrates posts with full data via batch fetch
   */
  async trendingGetVideos(cursor?: string): Promise<FeedPage> {
    const params = new URLSearchParams();
    if (cursor) params.append("cursor", cursor);

    const queryString = params.toString();
    const endpoint = `/v1/trending/videos${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<ApiEnvelope<Post[]>>(endpoint);
    const feedItems = this.unwrap(response) ?? [];

    // Extract ULIDs from feed items
    const ulids = feedItems
      .map((item) => item.ulid || item.id)
      .filter((u): u is string => !!u);

    // Hydrate posts with full data via batch fetch
    const hydratedPosts = await this.fetchPostsBatch(ulids);

    // Map hydrated posts back to original order
    const posts = ulids
      .map((ulid) => hydratedPosts[ulid])
      .filter((p): p is Post => !!p);

    return {
      ulids,
      posts,
      nextCursor: this.extractNextCursor(response as ApiEnvelope<unknown>),
    };
  }

  /**
   * Get trending shorts feed
   * Hydrates posts with full data via batch fetch
   */
  async trendingGetShorts(cursor?: string): Promise<FeedPage> {
    const params = new URLSearchParams();
    if (cursor) params.append("cursor", cursor);

    const queryString = params.toString();
    const endpoint = `/v1/trending/shorts${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<ApiEnvelope<Post[]>>(endpoint);
    const feedItems = this.unwrap(response) ?? [];

    // Extract ULIDs from feed items
    const ulids = feedItems
      .map((item) => item.ulid || item.id)
      .filter((u): u is string => !!u);

    // Hydrate posts with full data via batch fetch
    const hydratedPosts = await this.fetchPostsBatch(ulids);

    // Map hydrated posts back to original order
    const posts = ulids
      .map((ulid) => hydratedPosts[ulid])
      .filter((p): p is Post => !!p);

    return {
      ulids,
      posts,
      nextCursor: this.extractNextCursor(response as ApiEnvelope<unknown>),
    };
  }

  /**
   * Get all videos feed
   */
  async videosGetAll(cursor?: string): Promise<FeedPage> {
    const params = new URLSearchParams();
    if (cursor) params.append("cursor", cursor);

    const queryString = params.toString();
    const endpoint = `/v1/videos/all${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<ApiEnvelope<Post[]>>(endpoint);
    const posts = this.unwrap(response) ?? [];

    // Cache posts
    await Promise.all(posts.map((post) => this.cachePost(post)));

    return {
      ulids: posts.map((p) => p.ulid).filter((u): u is string => !!u),
      posts,
      nextCursor: this.extractNextCursor(response as ApiEnvelope<unknown>),
    };
  }

  /**
   * Get all shorts feed
   */
  async shortsGetAll(cursor?: string): Promise<FeedPage> {
    const params = new URLSearchParams();
    if (cursor) params.append("cursor", cursor);

    const queryString = params.toString();
    const endpoint = `/v1/shorts/all${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<ApiEnvelope<Post[]>>(endpoint);
    const posts = this.unwrap(response) ?? [];

    // Cache posts
    await Promise.all(posts.map((post) => this.cachePost(post)));

    return {
      ulids: posts.map((p) => p.ulid).filter((u): u is string => !!u),
      posts,
      nextCursor: this.extractNextCursor(response as ApiEnvelope<unknown>),
    };
  }

  // ---------------------------------------------------------------------------
  // Push Notification Methods
  // ---------------------------------------------------------------------------

  /**
   * Register device for push notifications
   * @param token FCM/APNS token
   * @param platform Device platform (ios, android, web)
   */
  async pushNotificationRegister(
    token: string,
    platform: "ios" | "android" | "web",
  ): Promise<PushNotificationRegisterResponse> {
    const response = await this.client.post<PushNotificationRegisterResponse>(
      "/v1/push-notifications/register",
      { body: { token, platform } },
    );
    return this.unwrap(response);
  }

  // ---------------------------------------------------------------------------
  // Branding Methods
  // ---------------------------------------------------------------------------

  /**
   * Get site branding configuration
   * Note: This endpoint is at the root, not under /v1
   */
  async brandingGet(): Promise<Branding> {
    const response = await this.client.get<Branding>("/branding.json");
    return this.unwrap(response);
  }

  // ---------------------------------------------------------------------------
  // Cache helpers
  // ---------------------------------------------------------------------------

  private async cachePost(post: Post): Promise<void> {
    const id = this.getPostIdentifier(post);
    if (!id) return;
    const cache = await this.cachePromise;
    await cache.setPost(id, this.normalizePost(post));
  }

  private getPostIdentifier(post: Pick<Post, "id" | "ulid"> | null | undefined): Ulid | null {
    if (!post) return null;
    return ((post.ulid || post.id) as Ulid | undefined) ?? null;
  }

  private unwrap<T>(payload: ApiEnvelope<T> | T): T {
    if (payload && typeof payload === "object" && "data" in (payload as any)) {
      return (payload as ApiEnvelope<T>).data;
    }
    return payload as T;
  }

  private extractAuthTokens(
    payload: ApiEnvelope<AuthTokens | Record<string, unknown>> | AuthTokens | Record<string, unknown>,
    context: string,
  ): AuthTokens {
    const unwrapped = this.unwrap(payload);
    if (!unwrapped || typeof unwrapped !== "object") {
      throw new InvalidAuthResponseError(context);
    }

    const response = unwrapped as Record<string, unknown>;
    const accessToken =
      typeof response.access_token === "string"
        ? response.access_token
        : typeof response.accessToken === "string"
          ? response.accessToken
          : undefined;
    const refreshToken =
      typeof response.refresh_token === "string"
        ? response.refresh_token
        : typeof response.refreshToken === "string"
          ? response.refreshToken
          : undefined;

    if (!accessToken) {
      throw new InvalidAuthResponseError(context);
    }

    // Derive an absolute expiry. API sends either `expires_at` (ISO) or
    // `expires_in` (seconds from now); prefer the absolute form when present.
    let expiresAt: string | undefined;
    if (typeof response.expires_at === "string") {
      expiresAt = response.expires_at;
    } else if (typeof response.expiresAt === "string") {
      expiresAt = response.expiresAt;
    } else {
      const expiresIn =
        typeof response.expires_in === "number"
          ? response.expires_in
          : typeof response.expiresIn === "number"
            ? response.expiresIn
            : undefined;
      if (expiresIn !== undefined) {
        expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
      }
    }

    const tokens: AuthTokens = { accessToken };
    if (refreshToken) tokens.refreshToken = refreshToken;
    if (expiresAt) tokens.expiresAt = expiresAt;
    return tokens;
  }

  private extractNextCursor(payload: ApiEnvelope<unknown>): string | null | undefined {
    return (
      payload?.nextCursor ??
      payload?.meta?.nextCursor ??
      payload?.meta?.pagination?.nextCursor ??
      null
    );
  }

  /**
   * Normalize post data from API to SDK format.
   * Handles field name variations between API responses.
   */
  private normalizePost(post: Post): Post {
    const p = post as Record<string, unknown>;
    const normalized: Post = { ...post };

    // Normalize postType -> type
    if (!normalized.type && normalized.postType) {
      normalized.type = normalized.postType;
    }

    // Normalize title variations (song_title, songTitle -> title)
    // Only normalize if title is completely missing (null/undefined), not if it's empty string
    // Empty string is a valid value that should be preserved
    if (normalized.title === null || normalized.title === undefined) {
      normalized.title = (p.song_title || p.songTitle || p.name) as string | undefined;
    }
    
    // Ensure images array is preserved (even if empty)
    // The spread operator should preserve it, but be explicit
    if (p.images !== undefined) {
      (normalized as Record<string, unknown>).images = p.images;
    }

    // Normalize artist variations
    if (!normalized.artist) {
      normalized.artist = (p.artist_name || p.artistName) as string | undefined;
    }

    // Normalize album variations
    if (!normalized.album) {
      normalized.album = (p.album_name || p.albumName) as string | undefined;
    }

    // Normalize userId variations (user_ulid, userULID -> userId)
    if (!normalized.userId) {
      normalized.userId = (p.user_ulid || p.userULID) as string | undefined;
    }

    // Normalize embedded user object if present
    // API may return user as { ulid, username, name, avatar } or { ulid, username, displayName, avatarUrl }
    // Or sometimes user data is at post level (username, displayName at post root)
    const userObj = p.user as Record<string, unknown> | undefined;

    // Start with existing user object or create new one
    const normalizedUser: Record<string, unknown> = userObj && typeof userObj === 'object'
      ? { ...userObj }
      : {};

    // Pull user fields from post level into user object
    // Some API responses have username/displayName at post root level
    if (!normalizedUser.username && p.username) {
      normalizedUser.username = p.username;
    }
    if (!normalizedUser.displayName && p.displayName) {
      normalizedUser.displayName = p.displayName;
    }
    if (!normalizedUser.name && p.name) {
      normalizedUser.name = p.name;
    }
    if (!normalizedUser.avatar && p.avatar) {
      normalizedUser.avatar = p.avatar;
    }
    if (!normalizedUser.avatarUrl && p.avatarUrl) {
      normalizedUser.avatarUrl = p.avatarUrl;
    }

    // Normalize name/displayName within user object
    if (!normalizedUser.name && normalizedUser.displayName) {
      normalizedUser.name = normalizedUser.displayName;
    }
    if (!normalizedUser.displayName && normalizedUser.name) {
      normalizedUser.displayName = normalizedUser.name;
    }

    // Normalize avatar/avatarUrl within user object
    if (!normalizedUser.avatar && normalizedUser.avatarUrl) {
      normalizedUser.avatar = normalizedUser.avatarUrl;
    }
    if (!normalizedUser.avatarUrl && normalizedUser.avatar) {
      normalizedUser.avatarUrl = normalizedUser.avatar;
    }

    // If we have a user.ulid but no post.userId, use it
    if (!normalized.userId && normalizedUser.ulid) {
      normalized.userId = normalizedUser.ulid as string;
    }
    // Or if user has userId, use that
    if (!normalized.userId && normalizedUser.userId) {
      normalized.userId = normalizedUser.userId as string;
    }

    // Only set user object if we have some user data
    if (Object.keys(normalizedUser).length > 0) {
      (normalized as Record<string, unknown>).user = normalizedUser;
    }

    // Normalize rating stats (API returns snake_case, we use camelCase)
    const ratingStats = p.ratingStats as Record<string, unknown> | undefined;
    if (ratingStats) {
      (normalized as Record<string, unknown>).ratingStats = {
        average: ratingStats.average_rating ?? ratingStats.average,
        total: ratingStats.total_ratings ?? ratingStats.total,
        distribution: ratingStats.rating_distribution ?? ratingStats.distribution,
      };
      // Also set top-level averageRating and ratingCount for convenience
      if (!p.averageRating) {
        (normalized as Record<string, unknown>).averageRating = ratingStats.average_rating ?? ratingStats.average;
      }
      if (!p.ratingCount) {
        (normalized as Record<string, unknown>).ratingCount = ratingStats.total_ratings ?? ratingStats.total;
      }
    }

    // Normalize userRating if present
    if (p.userRating !== undefined) {
      (normalized as Record<string, unknown>).userRating = p.userRating;
    }

    // Normalize poll data (API returns snake_case, frontend expects camelCase)
    const poll = p.poll as Record<string, unknown> | undefined;
    if (poll) {
      (normalized as Record<string, unknown>).poll = normalizePoll(poll);
    }

    // Calculate and store engagement hash for change detection
    // This allows engagement polling to detect if data has actually changed
    const engagementData = extractEngagementData(normalized as Record<string, unknown>);
    normalized._engagementHash = hashObject(engagementData);

    return normalized;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // User Management / Delegation
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Get managed user limit status for the current user.
   *
   * Returns whether the user can create more managed users based on their badge tier.
   *
   * @returns Promise resolving to limit status (can_create, current_count, limit)
   *
   * @example
   * ```typescript
   * const response = await sdk.getUserManagementLimitStatus();
   * const status = sdk.unwrap(response);
   * if (status.can_create) {
   *   console.log(`Can create ${status.remaining} more managed users`);
   * }
   * ```
   *
   * @category Delegation
   */
  async getUserManagementLimitStatus(): Promise<ApiEnvelope<import("./types.js").LimitStatus>> {
    return this.client.get<ApiEnvelope<import("./types.js").LimitStatus>>("/v1/user-management/limit-status");
  }

  /**
   * Create a new managed user account.
   *
   * Creates a user and establishes a management assignment in one operation.
   *
   * @param requestData - User creation data including credentials and scopes
   * @returns Promise resolving to the created user and assignment
   *
   * @category Delegation
   */
  async createManagedUser(
    requestData: import("./types.js").CreateManagedUserRequest,
  ): Promise<ApiEnvelope<import("./types.js").CreateManagedUserResponse>> {
    return this.client.post<ApiEnvelope<import("./types.js").CreateManagedUserResponse>>(
      "/v1/user-management/managed-users",
      { body: requestData },
    );
  }

  /**
   * List managed user assignments for the current manager.
   *
   * @param params - Optional filter parameters
   * @param params.scope - Filter by delegation scope
   * @param params.status - Filter by status (default: "active")
   * @param params.cursor - Cursor for pagination
   * @param params.limit - Maximum results (default: 20)
   * @returns Promise resolving to assignment list with pagination
   *
   * @category Delegation
   */
  async listManagedUserAssignments(params?: {
    scope?: string;
    status?: string;
    cursor?: string;
    limit?: number;
  }): Promise<ApiEnvelope<import("./types.js").AssignmentListResponse>> {
    return this.client.get<ApiEnvelope<import("./types.js").AssignmentListResponse>>(
      "/v1/user-management/assignments",
      {
        query: {
          scope: params?.scope,
          status: params?.status || "active",
          cursor: params?.cursor,
          limit: params?.limit || 20,
        },
      },
    );
  }

  /**
   * Revoke a managed user assignment.
   *
   * Ends the delegation relationship between manager and managed user.
   *
   * @param assignmentUlid - The ULID of the assignment to revoke
   * @returns Promise resolving to revocation details
   *
   * @category Delegation
   */
  async revokeManagedUserAssignment(
    assignmentUlid: string,
  ): Promise<ApiEnvelope<import("./types.js").RevokeAssignmentData>> {
    return this.client.delete<ApiEnvelope<import("./types.js").RevokeAssignmentData>>(
      `/v1/user-management/assignments/${encodeURIComponent(assignmentUlid)}`,
    );
  }

  /**
   * Issue a short-lived acting context token for a managed user.
   *
   * The token is used in X-Acting-Context-Token header for delegated operations.
   *
   * @param assignmentUlid - The ULID of the assignment
   * @param request - Token request with intended action and TTL
   * @returns Promise resolving to the acting context token and metadata
   *
   * @example
   * ```typescript
   * const response = await sdk.issueManagedUserToken(assignmentUlid, {
   *   intended_action: 'edit_profile',
   *   ttl_seconds: 300,
   * });
   * const token = sdk.unwrap(response);
   * // Use token.acting_context_token in subsequent requests
   * ```
   *
   * @category Delegation
   */
  async issueManagedUserToken(
    assignmentUlid: string,
    request: import("./types.js").IssueTokenRequest,
  ): Promise<ApiEnvelope<import("./types.js").IssueTokenResponse>> {
    return this.client.post<ApiEnvelope<import("./types.js").IssueTokenResponse>>(
      `/v1/user-management/assignments/${encodeURIComponent(assignmentUlid)}/token`,
      { body: request },
    );
  }

  /**
   * Update a managed user's profile on their behalf.
   *
   * Requires acting context headers from issueManagedUserToken.
   * Implements read-after-write to keep IndexedDB cache in sync.
   *
   * @param userUlid - The ULID of the managed user
   * @param data - Profile fields to update
   * @param actingHeaders - Headers containing X-Acting-Context-Token and X-Acting-User-ULID
   * @returns Promise resolving to updated profile and audit entry
   *
   * @category Delegation
   */
  async updateManagedUserProfile(
    userUlid: string,
    data: import("./types.js").ManagedProfileUpdateRequest,
    actingHeaders: Record<string, string>,
  ): Promise<ApiEnvelope<import("./types.js").ManagedProfileUpdateData>> {
    // Send the update request
    const response = await this.client.patch<ApiEnvelope<import("./types.js").ManagedProfileUpdateData>>(
      `/v1/user-management/users/${encodeURIComponent(userUlid)}`,
      {
        body: data,
        headers: actingHeaders,
      },
    );

    // Read-after-write: Fetch the updated profile directly from API to update cache
    try {
      this.log('📡 SDK: Fetching updated managed user profile from API:', userUlid);
      const freshProfile = await this.client.get<ApiEnvelope<Record<string, unknown>>>(
        `/v1/profile/ulid/${encodeURIComponent(userUlid)}`,
      );

      if (freshProfile.data) {
        // Update IndexedDB cache with the fresh profile data
        const cache = await this.cachePromise;
        const normalized = this.normalizeUserProfile(freshProfile.data);
        await cache.setUser(normalized.ulid, normalized);
        this.log('✅ SDK: Updated managed user cache after profile update:', userUlid);
      }
    } catch (error) {
      console.error('⚠️ SDK: Failed to update cache after managed user profile update:', error);
      // Don't throw - the update succeeded, cache update is best-effort
    }

    return response;
  }

  /**
   * Upload avatar for a managed user.
   *
   * Allows a manager to update the avatar image for a managed user.
   * Requires acting context headers obtained from issueManagedUserToken.
   *
   * @param userUlid - The ULID of the managed user
   * @param file - The avatar image file (JPEG/PNG recommended)
   * @param actingHeaders - Headers containing X-Acting-Context-Token and X-Acting-User-ULID
   * @returns Promise resolving to the new avatar URL
   *
   * @example
   * ```typescript
   * const tokenResponse = await sdk.issueManagedUserToken(assignmentUlid, {
   *   intended_action: 'edit_avatar',
   *   ttl_seconds: 300,
   * });
   * const token = sdk.unwrap(tokenResponse);
   *
   * const avatarFile = document.querySelector('input[type="file"]').files[0];
   * const response = await sdk.uploadManagedUserAvatar(
   *   userUlid,
   *   avatarFile,
   *   {
   *     'X-Acting-Context-Token': token.acting_context_token,
   *     'X-Acting-User-ULID': userUlid,
   *   }
   * );
   * console.log('New avatar URL:', sdk.unwrap(response).avatar_url);
   * ```
   *
   * @category Delegation
   */
  async uploadManagedUserAvatar(
    userUlid: string,
    file: File,
    actingHeaders: Record<string, string>,
  ): Promise<ApiEnvelope<{ avatar_url: string }>> {
    const formData = new FormData();
    formData.append("avatar", file);

    return this.client.post<ApiEnvelope<{ avatar_url: string }>>(
      `/v1/user-management/users/${encodeURIComponent(userUlid)}/avatar`,
      {
        body: formData,
        headers: actingHeaders,
      },
    );
  }

  /**
   * List audit entries for a managed user.
   *
   * Returns a paginated log of actions taken on behalf of a managed user,
   * including profile updates, avatar changes, and other delegated operations.
   *
   * @param userUlid - The ULID of the managed user
   * @param params - Optional filtering and pagination parameters
   * @param params.action - Filter by specific action type
   * @param params.cursor - Pagination cursor for next page
   * @param params.per_page - Number of entries per page (default: 20)
   * @returns Promise resolving to paginated audit entries
   *
   * @example
   * ```typescript
   * // Get all audit entries for a managed user
   * const response = await sdk.listManagedUserAudits(userUlid);
   * const audits = sdk.unwrap(response);
   *
   * audits.forEach(entry => {
   *   console.log(`${entry.action} at ${entry.created_at} by ${entry.actor_ulid}`);
   * });
   *
   * // Filter by action type
   * const profileUpdates = await sdk.listManagedUserAudits(userUlid, {
   *   action: 'profile_update',
   *   per_page: 50,
   * });
   * ```
   *
   * @category Delegation
   */
  async listManagedUserAudits(
    userUlid: string,
    params?: {
      action?: string;
      cursor?: string;
      per_page?: number;
    },
  ): Promise<ApiEnvelope<import("./types.js").ManagedUserAuditEntry[]>> {
    return this.client.get<ApiEnvelope<import("./types.js").ManagedUserAuditEntry[]>>(
      `/v1/user-management/users/${encodeURIComponent(userUlid)}/audits`,
      {
        query: {
          action: params?.action,
          cursor: params?.cursor,
          per_page: params?.per_page || 20,
        },
      },
    );
  }

  /**
   * Send audio view tracking data for analytics.
   *
   * Reports listening progress for audio posts to the server for analytics
   * and recommendation purposes. Typically called periodically during playback.
   *
   * @param payload - The tracking payload
   * @param payload.views - Array of view segments with position data
   * @param payload.timestamp - Unix timestamp when the data was collected
   * @param payload.client_id - Unique identifier for the client session
   * @returns Promise that resolves when tracking data is sent
   *
   * @example
   * ```typescript
   * await sdk.sendAudioViews({
   *   views: [
   *     {
   *       post_ulid: '01HX...ULID',
   *       start_second: 0,
   *       end_second: 30,
   *       last_position: 30,
   *     },
   *   ],
   *   timestamp: Date.now(),
   *   client_id: 'unique-session-id',
   * });
   * ```
   *
   * @category Analytics
   */
  async sendAudioViews(payload: {
    views: Array<{
      post_ulid: string;
      start_second: number;
      end_second: number;
      last_position: number;
    }>;
    timestamp: number;
    client_id: string;
  }): Promise<void> {
    await this.client.post<void>("/v1/audio-views", {
      body: payload,
    });
  }

  /**
   * Send batched video view tracking data (authenticated).
   *
   * Tracks video viewing progress using segment-based bitmap tracking.
   * Each view records the start and end seconds watched, allowing the
   * backend to build a bitmap of viewed segments for completion tracking.
   *
   * Views are batched client-side and sent periodically or on page unload.
   * Send the same `play_id` (a UUID) on every segment of one play and a new
   * one per play; the backend then keeps one row per play. Without it the
   * backend keeps one row per user and post. Batches over 100 views are
   * sent as several requests (the backend rejects more than 100).
   *
   * @param payload - The tracking payload
   * @param payload.views - Array of view segments with position data
   * @returns Promise that resolves when tracking data is sent
   *
   * @example
   * ```typescript
   * await sdk.sendVideoViews({
   *   views: [
   *     {
   *       post_ulid: '01HX...ULID',
   *       start_second: 0,
   *       end_second: 30,
   *       last_position: 30,
   *     },
   *   ],
   * });
   * ```
   *
   * @category Analytics
   */
  async sendVideoViews(payload: {
    views: VideoViewSegment[];
  }): Promise<void> {
    await this.postVideoViewChunks("/v1/video-views", payload.views);
  }

  /**
   * Send batched video view tracking data (unauthenticated).
   *
   * Same as sendVideoViews but for unauthenticated users. The backend
   * attributes these views to a default anonymous user and ignores
   * `play_id`.
   *
   * @param payload - The tracking payload
   * @param payload.views - Array of view segments with position data
   * @returns Promise that resolves when tracking data is sent
   *
   * @example
   * ```typescript
   * await sdk.sendVideoViewsNoAuth({
   *   views: [
   *     {
   *       post_ulid: '01HX...ULID',
   *       start_second: 0,
   *       end_second: 15,
   *       last_position: 15,
   *     },
   *   ],
   * });
   * ```
   *
   * @category Analytics
   */
  async sendVideoViewsNoAuth(payload: {
    views: VideoViewSegment[];
  }): Promise<void> {
    await this.postVideoViewChunks("/v1/video-views-na", payload.views);
  }

  /** The backend rejects a video-views request with more than 100 views. */
  private async postVideoViewChunks(path: string, views: VideoViewSegment[]): Promise<void> {
    for (let i = 0; i < views.length; i += MAX_VIDEO_VIEWS_PER_REQUEST) {
      await this.client.post<void>(path, {
        body: { views: views.slice(i, i + MAX_VIDEO_VIEWS_PER_REQUEST) },
      });
    }
  }

  /**
   * Get all 3 Daily Mix playlists.
   *
   * Returns personalized daily mix playlists generated based on the user's
   * listening history and preferences. These playlists are refreshed daily.
   *
   * @returns Promise resolving to array of 3 Daily Mix playlists
   *
   * @example
   * ```typescript
   * const dailyMixes = await sdk.getDailyMixes();
   * dailyMixes.forEach((mix, index) => {
   *   console.log(`Daily Mix ${index + 1}: ${mix.name}`);
   * });
   * ```
   *
   * @category Playlists
   */
  async getDailyMixes(): Promise<Playlist[]> {
    return this.client.get<Playlist[]>("/v1/smart-playlists/daily-mixes");
  }

  /**
   * Get Discover Weekly playlist
   * GET /v1/smart-playlists/discover-weekly
   */
  async getDiscoverWeekly(): Promise<Playlist | null> {
    return this.client.get<Playlist | null>("/v1/smart-playlists/discover-weekly");
  }

  /**
   * Get user's music preferences and listening stats
   * GET /v1/smart-playlists/preferences
   */
  async getUserMusicPreferences(): Promise<{
    genre_affinities?: Record<string, number>;
    top_genres?: number[];
    listening_stats?: {
      total_listens: number;
      complete_listens: number;
      partial_listens: number;
      avg_completion: number;
      total_listening_time_minutes: number;
      last_listened_at: string | null;
    };
  } | null> {
    return this.client.get("/v1/smart-playlists/preferences");
  }

  /**
   * Force refresh a smart playlist
   * POST /v1/smart-playlists/refresh/{playlistId}
   */
  async refreshSmartPlaylist(playlistId: string): Promise<Playlist> {
    return this.client.post<Playlist>(`/v1/smart-playlists/refresh/${playlistId}`);
  }

  // ---------------------------------------------------------------------------
  // Audio Ads
  // ---------------------------------------------------------------------------

  /**
   * Get all active audio ads for playback between songs.
   * Returns all active audio ads for frontend caching. The frontend
   * should cache these locally and handle rotation. Refresh every
   * 5 minutes to pick up any changes (new ads or removed ads).
   *
   * This is a public endpoint - no authentication required.
   *
   * GET /v1/ads/audio
   *
   * @returns Array of audio ads (empty array if none available)
   */
  async getAudioAds(): Promise<AudioAd[]> {
    const response = await this.client.get<ApiEnvelope<AudioAd[]>>("/v1/ads/audio");
    return response?.data ?? [];
  }

  // ---------------------------------------------------------------------------
  // Creator Boost Ads (PRD_ADS.md §6 / §11)
  // ---------------------------------------------------------------------------

  /**
   * List the authenticated creator's own boosts (every status).
   *
   * Per ADS_ROADMAP.md §1.FE-7 — companion to the public feed-mix
   * endpoint which only returns approved + in-window ads. This call
   * shows the creator their own boosts regardless of status so they
   * can spot a PENDING boost waiting on review or a finished one
   * whose performance they want to inspect.
   *
   * GET /v1/ads/my-boosts
   *
   * @returns Raw response payload (AdResourceCollection-shaped).
   */
  async listMyBoosts(): Promise<unknown> {
    return this.client.get<unknown>("/v1/ads/my-boosts");
  }

  /**
   * Boost an existing post.
   *
   * When `amountCents` is provided the server runs the v1 paid boost
   * flow (Stripe PaymentIntent + trust-based auto-approve from PRD §10).
   * When omitted, the legacy draft-boost flow runs unchanged so the
   * cutover is incremental.
   *
   * POST /v1/ads/boosted
   *
   * @param input Boost parameters (post ULID, dates, optional amount)
   * @returns Raw boost response payload (shape matches AdResourceCollection)
   */
  async boostPost(input: BoostPostInput): Promise<unknown> {
    return this.client.post<unknown>("/v1/ads/boosted", { body: input });
  }

  /**
   * Fire-and-forget impression beacon for a served ad.
   *
   * Per PRD_ADS.md §11 — increments ad_metadata.impressions, writes a
   * post_impressions row tagged is_ad=true, and bumps the per-user
   * frequency cap (auth users only).
   *
   * Failures are swallowed — impression accounting must never break
   * ad rendering. Uses keepalive so beacons fired during page unload
   * still complete.
   *
   * POST /v1/posts/ads/{ulid}/impression
   */
  recordAdImpression(postUlid: string, options: AdImpressionInput = {}): void {
    if (!postUlid) {
      return;
    }

    void this.client
      .post<unknown>(`/v1/posts/ads/${postUlid}/impression`, {
        body: {
          slot: options.slot ?? "feed",
          context: options.context ?? "feed",
        },
      })
      .catch(() => {
        // Swallow — beacon failures are non-fatal.
      });
  }

  /**
   * Record an ad click and resolve the click-through target URL.
   *
   * Per PRD_ADS.md §11 — increments ad_metadata.clicks, recomputes CTR
   * server-side, and returns where the client should navigate. Boost
   * ads point at the parent organic post; pure ads point at the ad
   * post page itself.
   *
   * Pass the slot the ad rendered in, the same one sent to
   * `recordAdImpression`. A post can run in several slots (e.g. feed and
   * video_postroll), and the slot picks which one the click counts against.
   *
   * POST /v1/posts/ads/{ulid}/click
   */
  async recordAdClick(postUlid: string, slot?: AdSlot): Promise<AdClickResponse> {
    return this.client.post<AdClickResponse>(
      `/v1/posts/ads/${postUlid}/click`,
      slot ? { body: { slot } } : undefined,
    );
  }

  /**
   * Fetch a small set of eligible boost ads to interleave into a feed.
   *
   * Per PRD_ADS.md §9 — server applies tenant + approved + window
   * scopes plus the per-user frequency cap (auth users only).
   *
   * GET /v1/posts/ads/feed-mix
   *
   * @param options Optional count (1-5, default 2) + slot (default 'feed')
   * @returns Raw feed-mix payload (shape matches AdResourceCollection)
   */
  async getAdFeedMix(options: FeedMixOptions = {}): Promise<unknown> {
    return this.client.get<unknown>("/v1/posts/ads/feed-mix", {
      query: options as Record<string, unknown>,
    });
  }

  /**
   * Fetch ads for one banner placement (sidebar, profile banner).
   *
   * Server applies the same tenant + approved + window scopes as the feed
   * mix, plus a slot filter so a feed boost never fills a banner box. The
   * response echoes the placement's pixel dimensions so the caller can
   * reserve the space before the creative loads.
   *
   * An empty `ads` array is a normal unfilled slot, not an error.
   *
   * GET /v1/ads/slot
   *
   * @param slot Banner placement to fill
   * @param options Optional count (1-3, default 1)
   * @returns Placement dimensions plus any eligible creatives
   */
  async getSlotAds(
    slot: AdBannerSlot,
    options: AdSlotOptions = {},
  ): Promise<AdSlotResponse> {
    return this.client.get<AdSlotResponse>("/v1/ads/slot", {
      query: { slot, ...options } as Record<string, unknown>,
    });
  }

  /**
   * Fetch the ad breaks for one host video.
   *
   * The server decides which positions are enabled for the tenant, selects
   * at most one video creative per position, and excludes any ad derived
   * from the host video itself so a video never breaks to itself.
   *
   * No impression is recorded here — the player fires the usual beacon via
   * `recordAdImpression` when a break actually plays.
   *
   * An empty `positions` array means the host carries no breaks (not a
   * video, or every position disabled), and a `null` `ad` on a position
   * means the break went unfilled. Neither is an error.
   *
   * GET /v1/ads/video-breaks
   *
   * @param postUlid ULID of the host video post
   * @returns Enabled break positions and their creatives
   */
  async getVideoBreaks(postUlid: string): Promise<AdVideoBreaksResponse> {
    return this.client.get<AdVideoBreaksResponse>("/v1/ads/video-breaks", {
      query: { postUlid },
    });
  }

  // ---------------------------------------------------------------------------
  // Blog Posts
  // ---------------------------------------------------------------------------

  /**
   * List published blog posts with filtering and pagination.
   * GET /v1/blog
   *
   * @param options - Filtering and pagination options
   * @returns Paginated list of blog posts
   */
  async listBlogPosts(options?: BlogListOptions): Promise<BlogListResponse> {
    const response = await this.client.get<BlogListResponse>("/v1/blog", {
      query: options as Record<string, unknown>,
    });
    return response;
  }

  /**
   * Get featured blog posts.
   * GET /v1/blog/featured
   *
   * @returns Array of featured blog posts
   */
  async getFeaturedBlogPosts(): Promise<BlogPostListItem[]> {
    const response = await this.client.get<ApiEnvelope<BlogPostListItem[]>>("/v1/blog/featured");
    return response?.data ?? [];
  }

  /**
   * Get blog categories.
   * GET /v1/blog/categories
   *
   * @returns Array of blog categories with post counts
   */
  async getBlogCategories(): Promise<BlogCategory[]> {
    const response = await this.client.get<ApiEnvelope<BlogCategory[]>>("/v1/blog/categories");
    return response?.data ?? [];
  }

  /**
   * Get a single blog post by slug.
   * GET /v1/blog/{slug}
   *
   * @param slug - Blog post slug
   * @returns Full blog post details
   */
  async getBlogPost(slug: string): Promise<BlogPost> {
    const response = await this.client.get<ApiEnvelope<BlogPost>>(`/v1/blog/${encodeURIComponent(slug)}`);
    return this.unwrap(response);
  }

  /**
   * Create a new blog post.
   * POST /v1/blog
   *
   * @param input - Blog post creation data
   * @returns Created blog post
   */
  async createBlogPost(input: CreateBlogPostInput): Promise<BlogPost> {
    const response = await this.client.post<ApiEnvelope<BlogPost>>("/v1/blog", {
      body: input,
    });
    const created = this.unwrap(response);
    // Read-after-write: refetch by slug so the caller gets server-rendered
    // contentHtml, populated authors/categories/tags, and any normalized fields.
    if (!created?.slug) return created;
    try {
      return await this.getBlogPost(created.slug);
    } catch (err) {
      this.log("[SDK] createBlogPost read-after-write failed:", err);
      return created;
    }
  }

  /**
   * Update an existing blog post.
   * PUT /v1/blog/{ulid}
   *
   * @param ulid - Blog post ULID
   * @param input - Blog post update data
   * @returns Updated blog post
   */
  async updateBlogPost(ulid: Ulid, input: UpdateBlogPostInput): Promise<BlogPost> {
    const response = await this.client.put<ApiEnvelope<BlogPost>>(`/v1/blog/${encodeURIComponent(ulid)}`, {
      body: input,
    });
    const updated = this.unwrap(response);
    // Read-after-write: slug may change with title; prefer the slug from the
    // PUT response (post-rename) over the URL ulid for the refetch.
    if (!updated?.slug) return updated;
    try {
      return await this.getBlogPost(updated.slug);
    } catch (err) {
      this.log("[SDK] updateBlogPost read-after-write failed:", err);
      return updated;
    }
  }

  /**
   * Delete a blog post (soft delete).
   * DELETE /v1/blog/{ulid}
   *
   * @param ulid - Blog post ULID
   */
  async deleteBlogPost(ulid: Ulid): Promise<void> {
    await this.client.delete(`/v1/blog/${encodeURIComponent(ulid)}`);
  }

  /**
   * Publish a draft blog post.
   * POST /v1/blog/{ulid}/publish
   *
   * @param ulid - Blog post ULID
   * @returns Published blog post
   */
  async publishBlogPost(ulid: Ulid): Promise<BlogPost> {
    const response = await this.client.post<ApiEnvelope<BlogPost>>(`/v1/blog/${encodeURIComponent(ulid)}/publish`);
    return this.unwrap(response);
  }

  /**
   * Schedule a blog post for future publication.
   * POST /v1/blog/{ulid}/schedule
   *
   * @param ulid - Blog post ULID
   * @param scheduledFor - ISO 8601 datetime string for scheduled publication
   * @returns Scheduled blog post
   */
  async scheduleBlogPost(ulid: Ulid, scheduledFor: string): Promise<BlogPost> {
    const response = await this.client.post<ApiEnvelope<BlogPost>>(`/v1/blog/${encodeURIComponent(ulid)}/schedule`, {
      body: { scheduled_for: scheduledFor },
    });
    return this.unwrap(response);
  }

  /**
   * Search blog posts via Typesense.
   * POST /v1/blog/search
   *
   * @param options - Search options
   * @returns Paginated search results
   */
  async searchBlogPosts(options: BlogSearchOptions): Promise<BlogListResponse> {
    const response = await this.client.post<BlogListResponse>("/v1/blog/search", {
      body: options,
    });
    return response;
  }

  // ---------------------------------------------------------------------------
  // Group Methods
  // ---------------------------------------------------------------------------

  /**
   * Get all groups with optional pagination.
   * GET /v1/groups
   *
   * @param cursor - Optional cursor for pagination
   * @returns List of groups
   */
  async getGroups(cursor?: string): Promise<GroupListResponse> {
    const response = await this.client.get<Group[]>("/v1/groups", {
      query: cursor ? { cursor } : undefined,
    });
    // The API returns data array directly, need to extract cursor from headers or response
    const data = Array.isArray(response) ? response : (response as unknown as { data?: Group[] }).data || [];
    const rawResponse = response as unknown as { next_cursor?: string; nextCursor?: string };

    // Warm per-group cache so subsequent getGroup() calls hit IndexedDB.
    if (data.length > 0) {
      try {
        const cache = await this.cachePromise;
        await cache.setGroups(data);
      } catch (err) {
        this.log("[SDK] warm group cache failed:", err);
      }
    }

    return {
      data,
      nextCursor: rawResponse.next_cursor || rawResponse.nextCursor,
    };
  }

  /**
   * Fetch a single group from the API and write it through to cache.
   * @internal
   */
  private async fetchGroupFromNetwork(groupUlid: Ulid): Promise<Group> {
    try {
      const response = await this.client.get<ApiEnvelope<Group>>(
        `/v1/groups/${encodeURIComponent(groupUlid)}`,
      );
      const group = this.unwrap(response);
      if (group) {
        this.groupNotFound.delete(groupUlid);
        try {
          const cache = await this.cachePromise;
          await cache.setGroup(groupUlid, group);
        } catch (err) {
          this.log("[SDK] setGroup cache write failed:", err);
        }
      }
      return group;
    } catch (err) {
      // Tombstone 404s so subsequent reads short-circuit for 60s instead of
      // pounding the API for a group the server has already said is gone.
      // Also evict the cached row if present — without this, an SWR refresh
      // that catches a server-side delete would keep serving the stale group
      // for up to 24h (until the hard TTL expires).
      const status = (err as { status?: number })?.status;
      if (status === 404) {
        this.groupNotFound.set(groupUlid, Date.now() + this.negativeCacheTtlMs);
        try {
          const cache = await this.cachePromise;
          await cache.deleteGroup(groupUlid);
        } catch (cacheErr) {
          this.log("[SDK] cache delete after 404 failed:", cacheErr);
        }
      }
      throw err;
    }
  }

  /**
   * Get a single group by its ULID.
   * GET /v1/groups/{groupUlid}
   *
   * Stale-while-revalidate: returns the cached group if present and within
   * the hard TTL. If the cached entry is past the soft refresh TTL
   * (default 30 min) a background refresh is fired but the cached value is
   * still returned immediately. Cache misses await the network fetch.
   *
   * @param groupUlid - The ULID of the group
   * @returns The group details
   */
  async getGroup(groupUlid: Ulid): Promise<Group> {
    // Negative-cache short-circuit: replay the 404 instead of refetching.
    if (this.hasFreshNegativeCache(this.groupNotFound, groupUlid)) {
      const err = new Error(`Group ${groupUlid} not found`);
      (err as { status?: number }).status = 404;
      throw err;
    }

    const cache = await this.cachePromise;
    const entry = await cache.getGroupEntry(groupUlid);

    if (entry) {
      if (cache.isPastRefreshTTL(entry)) {
        // Promise-map dedupe: concurrent callers reuse the same in-flight
        // GET. The promise removes itself from the map when settled.
        if (!this.groupRefreshInFlight.has(groupUlid)) {
          const p = this.fetchGroupFromNetwork(groupUlid)
            .catch((err) => {
              this.log("[SDK] background group refresh failed for", groupUlid, err);
              throw err;
            })
            .finally(() => {
              this.groupRefreshInFlight.delete(groupUlid);
            });
          // Swallow rejections at the top level — this is fire-and-forget.
          p.catch(() => undefined);
          this.groupRefreshInFlight.set(groupUlid, p as Promise<Group>);
        }
      }
      return entry.data;
    }

    // Cache miss: also dedupe so a flurry of cold reads only fires one GET.
    const inFlight = this.groupRefreshInFlight.get(groupUlid);
    if (inFlight) return inFlight;

    const p = this.fetchGroupFromNetwork(groupUlid).finally(() => {
      this.groupRefreshInFlight.delete(groupUlid);
    });
    this.groupRefreshInFlight.set(groupUlid, p);
    return p;
  }

  /**
   * Create a new group.
   * POST /v1/group/add
   *
   * Read-after-write: the create response is shaped by the server-side
   * resource and may omit computed fields (`membersCount`, `memberRole`,
   * `isJoined`, owner block, normalized media URLs). After the POST
   * succeeds, we fetch the canonical group via `fetchGroupFromNetwork`
   * and return that — matching the `updateGroup` contract.
   *
   * If the follow-up GET fails for any reason (network blip, transient
   * 5xx), we fall back to the create-response group so the caller still
   * gets a usable object. The cache is best-effort; failures are logged
   * but never thrown.
   *
   * @param request - Group creation request
   * @returns The fully-hydrated group (with isJoined: true, computed counts, etc.)
   */
  async createGroup(request: CreateGroupRequest): Promise<Group> {
    const response = await this.client.post<ApiEnvelope<{ group: Group }>>(
      "/v1/group/add",
      { body: request },
    );
    const unwrapped = this.unwrap(response);
    // API returns { group: {...} } due to GroupResource wrapper
    const created = unwrapped.group || (unwrapped as unknown as Group);
    const id = (created?.ulid || created?.id) as Ulid | undefined;
    if (!id) {
      // No id to refetch — return whatever the API gave us.
      return created;
    }

    this.groupNotFound.delete(id);

    // Read-after-write: fetch canonical group + cache write-through.
    try {
      return await this.fetchGroupFromNetwork(id);
    } catch (err) {
      this.log("[SDK] createGroup read-after-write fetch failed, returning create response:", err);
      // Best-effort: still warm the cache with the create payload so
      // subsequent reads avoid a guaranteed network round-trip.
      try {
        const cache = await this.cachePromise;
        await cache.setGroup(id, created);
      } catch (cacheErr) {
        this.log("[SDK] cache write after createGroup failed:", cacheErr);
      }
      return created;
    }
  }

  /**
   * Join a group.
   * POST /v1/group/join
   *
   * @param groupId - The ULID or ID of the group to join
   * @returns Success response
   */
  async joinGroup(groupId: string): Promise<void> {
    await this.client.post("/v1/group/join", {
      body: { groupId },
    });
    // Membership/role flipped server-side; drop cached copy so the next
    // read fetches fresh isJoined/memberRole/membersCount.
    try {
      const cache = await this.cachePromise;
      await cache.deleteGroup(groupId);
    } catch (err) {
      this.log("[SDK] cache invalidate after joinGroup failed:", err);
    }
  }

  /**
   * Leave a group.
   * POST /v1/group/leave
   *
   * @param groupId - The ULID or ID of the group to leave
   * @returns Success response
   */
  async leaveGroup(groupId: string): Promise<void> {
    await this.client.post("/v1/group/leave", {
      body: { groupId },
    });
    try {
      const cache = await this.cachePromise;
      await cache.deleteGroup(groupId);
    } catch (err) {
      this.log("[SDK] cache invalidate after leaveGroup failed:", err);
    }
  }

  /**
   * Get posts in a group feed.
   * POST /v1/feeds/group
   *
   * @param groupUlid - The ULID of the group
   * @param options - Optional parameters (limit, cursor)
   * @returns List of group posts with pagination
   */
  async getGroupPosts(
    groupUlid: Ulid,
    options?: { limit?: number; cursor?: string },
  ): Promise<{ data: GroupPost[]; nextCursor?: string }> {
    const params = new URLSearchParams();
    if (options?.limit) params.set("limit", String(options.limit));
    if (options?.cursor) params.set("cursor", options.cursor);
    const queryString = params.toString();
    const url = `/v1/feeds/group${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.post<ApiEnvelope<GroupPost[]>>(url, {
      body: { groupId: groupUlid },
    });
    const rawResponse = response as unknown as { data?: GroupPost[]; nextCursor?: string; next_cursor?: string };
    const data = rawResponse.data ?? (Array.isArray(response) ? response : []);
    return {
      data: snakeToCamelObject(data),
      nextCursor: rawResponse.nextCursor ?? rawResponse.next_cursor,
    };
  }

  /**
   * Toggle favorite status of a group.
   * POST /v1/group/{groupUlid}/favorite
   *
   * @param groupUlid - The ULID of the group
   * @returns Updated favorite status
   */
  async toggleGroupFavorite(groupUlid: Ulid): Promise<{ isFavorite: boolean }> {
    const response = await this.client.post<ApiEnvelope<{ isFavorite: boolean }>>(
      `/v1/group/${encodeURIComponent(groupUlid)}/favorite`,
    );
    return this.unwrap(response);
  }

  // Group Management Methods

  /**
   * Get members of a group.
   * GET /v1/group/{groupUlid}/members
   *
   * @param groupUlid - The ULID of the group
   * @returns List of group members
   */
  async getGroupMembers(groupUlid: Ulid): Promise<GroupMember[]> {
    const response = await this.client.get<ApiEnvelope<GroupMember[]>>(
      `/v1/group/${encodeURIComponent(groupUlid)}/members`,
    );
    return this.unwrap(response) || [];
  }

  /**
   * Get moderators of a group.
   * GET /v1/group/{groupUlid}/moderators
   *
   * @param groupUlid - The ULID of the group
   * @returns List of group moderators
   */
  async getGroupModerators(groupUlid: Ulid): Promise<GroupMember[]> {
    const response = await this.client.get<ApiEnvelope<GroupMember[]>>(
      `/v1/group/${encodeURIComponent(groupUlid)}/moderators`,
    );
    return this.unwrap(response) || [];
  }

  /**
   * Get banned users from a group.
   * POST /v1/group/banned-users
   *
   * @param groupUlid - The ULID of the group
   * @returns List of banned users
   */
  async getGroupBannedUsers(groupUlid: Ulid): Promise<GroupMember[]> {
    const response = await this.client.post<ApiEnvelope<GroupMember[]>>(
      "/v1/group/banned-users",
      { body: { groupId: groupUlid } },
    );
    return this.unwrap(response) || [];
  }

  /**
   * Get moderation log for a group.
   * GET /v1/group/{groupUlid}/moderation-log
   *
   * @param groupUlid - The ULID of the group
   * @returns List of moderation log entries
   */
  async getGroupModerationLog(groupUlid: Ulid): Promise<GroupModerationLogEntry[]> {
    const response = await this.client.get<ApiEnvelope<GroupModerationLogEntry[]>>(
      `/v1/group/${encodeURIComponent(groupUlid)}/moderation-log`,
    );
    return this.unwrap(response) || [];
  }

  /**
   * Invite a user to a group.
   * POST /v1/group/{groupUlid}/invite
   *
   * @param groupUlid - The ULID of the group
   * @param userUlid - The ULID of the user to invite
   */
  async inviteToGroup(groupUlid: Ulid, userUlid: Ulid): Promise<void> {
    await this.client.post(`/v1/group/${encodeURIComponent(groupUlid)}/invite`, {
      body: { userId: userUlid },
    });
  }

  /**
   * Promote a member to moderator.
   * POST /v1/group/{groupUlid}/moderators
   *
   * @param groupUlid - The ULID of the group
   * @param userUlid - The ULID of the user to promote
   */
  async promoteToModerator(groupUlid: Ulid, userUlid: Ulid): Promise<void> {
    await this.client.post(`/v1/group/${encodeURIComponent(groupUlid)}/moderators`, {
      body: { userId: userUlid },
    });
  }

  /**
   * Demote a moderator to regular member.
   * DELETE /v1/group/{groupUlid}/moderators/{userUlid}
   *
   * @param groupUlid - The ULID of the group
   * @param userUlid - The ULID of the moderator to demote
   */
  async demoteFromModerator(groupUlid: Ulid, userUlid: Ulid): Promise<void> {
    await this.client.delete(
      `/v1/group/${encodeURIComponent(groupUlid)}/moderators/${encodeURIComponent(userUlid)}`,
    );
  }

  /**
   * Mute a member in a group.
   * POST /v1/group/{groupUlid}/mute
   *
   * @param groupUlid - The ULID of the group
   * @param userUlid - The ULID of the user to mute
   */
  async muteGroupMember(groupUlid: Ulid, userUlid: Ulid): Promise<void> {
    await this.client.post(`/v1/group/${encodeURIComponent(groupUlid)}/mute`, {
      body: { userId: userUlid },
    });
  }

  /**
   * Unmute a member in a group.
   * POST /v1/group/{groupUlid}/mute with _method DELETE
   *
   * @param groupUlid - The ULID of the group
   * @param userUlid - The ULID of the user to unmute
   */
  async unmuteGroupMember(groupUlid: Ulid, userUlid: Ulid): Promise<void> {
    await this.client.post(`/v1/group/${encodeURIComponent(groupUlid)}/mute`, {
      body: { _method: "DELETE", userId: userUlid },
    });
  }

  /**
   * Ban a member from a group.
   * POST /v1/group/ban
   *
   * @param groupUlid - The ULID of the group
   * @param userUlid - The ULID of the user to ban
   */
  async banGroupMember(groupUlid: Ulid, userUlid: Ulid): Promise<void> {
    await this.client.post("/v1/group/ban", {
      body: { userId: userUlid, groupId: groupUlid },
    });
  }

  /**
   * Unban a user from a group.
   * POST /v1/group/unban
   *
   * @param groupUlid - The ULID of the group
   * @param userUlid - The ULID of the user to unban
   */
  async unbanGroupMember(groupUlid: Ulid, userUlid: Ulid): Promise<void> {
    await this.client.post("/v1/group/unban", {
      body: { userId: userUlid, groupId: groupUlid },
    });
  }

  /**
   * Update group settings (avatar, background, etc.).
   * PATCH /v1/group/edit
   *
   * @param request - The update request with group ID and fields to update
   * @returns The updated group (read-after-write)
   */
  async updateGroup(request: UpdateGroupRequest): Promise<Group> {
    await this.client.patch("/v1/group/edit", {
      body: request,
    });
    // Read-after-write: bypass cache, fetch fresh from network, write through.
    return this.fetchGroupFromNetwork(request.groupId);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Referral Tracking
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Record a referral visit for analytics tracking.
   * POST /v1/referral-visits
   *
   * @param params - Referral visit details
   * @param params.referralCode - The referral code from the URL
   * @param params.destinationType - Type of destination (profile, playlist, song, content)
   * @param params.destinationId - ID of the destination resource
   * @param params.landingPath - The path the user landed on
   *
   * @example
   * ```typescript
   * await sdk.recordReferralVisit({
   *   referralCode: 'ABC123',
   *   destinationType: 'profile',
   *   destinationId: 'username',
   *   landingPath: '/profile/username'
   * });
   * ```
   *
   * @category Analytics
   */
  async recordReferralVisit(params: {
    referralCode: string;
    destinationType?: string;
    destinationId?: string;
    landingPath?: string;
  }): Promise<void> {
    await this.client.post("/v1/referral-visits", {
      body: {
        referral_code: params.referralCode,
        destination_type: params.destinationType,
        destination_id: params.destinationId,
        landing_path: params.landingPath,
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Feedback & Bug Reports
  // ---------------------------------------------------------------------------

  /**
   * Submit general feedback.
   *
   * @param message - The feedback message (max 500 characters)
   *
   * @category Feedback
   */
  async submitFeedback(message: string): Promise<void> {
    await this.client.post("/v1/feedback", {
      body: { message },
    });
  }

  /**
   * Submit a bug report with optional video and screenshot attachments.
   *
   * @param params - Bug report details
   *
   * @category Feedback
   */
  async submitBugReport(params: {
    title: string;
    description: string;
    category: "bug" | "feature" | "feedback" | "other";
    severity?: "low" | "medium" | "high" | "critical";
    systemInfo?: Record<string, unknown>;
    consoleErrors?: string[];
    videoKey?: string;
    screenshotKey?: string;
    apiCalls?: Record<string, unknown>[];
  }): Promise<unknown> {
    return this.client.post("/v1/feedback/bug-reports", {
      body: {
        title: params.title,
        description: params.description,
        category: params.category,
        severity: params.severity,
        system_info: params.systemInfo,
        console_errors: params.consoleErrors,
        video_key: params.videoKey,
        screenshot_key: params.screenshotKey,
        api_calls: params.apiCalls,
      },
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // Business Directory API
  // ═══════════════════════════════════════════════════════════════════════════

  // ─────────────────────────────────────────────────────────────────────────────
  // Public Routes - Businesses
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Fetch businesses with optional filtering.
   * GET /v1/businesses
   *
   * @param filters - Optional filters (category, city, search, featured)
   * @returns List of businesses with pagination info
   *
   * @example
   * ```typescript
   * const result = await sdk.fetchBusinesses({ category: 'restaurants', city: 'Port of Spain' });
   * console.log(result.businesses);
   * ```
   *
   * @category Business Directory
   */
  async fetchBusinesses(filters?: {
    category?: string;
    city?: string;
    search?: string;
    featured?: boolean;
    perPage?: number;
    cursor?: string | null;
  }): Promise<import("./types/business.js").BusinessListResponse> {
    const params = new URLSearchParams();
    if (filters?.category) params.append("category", filters.category);
    if (filters?.city) params.append("city", filters.city);
    if (filters?.search) params.append("search", filters.search);
    if (filters?.featured) params.append("featured", "true");
    if (filters?.perPage != null) params.append("per_page", String(filters.perPage));
    if (filters?.cursor != null && filters.cursor !== "") params.append("cursor", filters.cursor);

    const queryString = params.toString();
    const url = `/v1/businesses${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<{
      data: import("./types/business.js").Business[];
      meta?: { next_cursor?: string };
    }>(url);

    return {
      businesses: response.data || [],
      nextCursor: response.meta?.next_cursor || null,
      hasMore: !!response.meta?.next_cursor,
    };
  }

  /**
   * Fetch a single business by ULID.
   * GET /v1/businesses/{ulid}
   *
   * @param ulid - Business ULID
   * @returns Business details or null if not found
   *
   * @category Business Directory
   */
  async fetchBusiness(ulid: string): Promise<import("./types/business.js").Business | null> {
    const response = await this.client.get<
      ApiEnvelope<import("./types/business.js").Business> | import("./types/business.js").Business
    >(`/v1/businesses/${ulid}`);
    
    return this.unwrap(response) || null;
  }

  /**
   * Search businesses.
   * GET /v1/businesses/search
   *
   * Uses offset pagination (page / per_page). The returned `nextCursor` is a
   * synthetic string containing the next page number so callers can pass it
   * back uniformly with the cursor-based list methods on this SDK.
   *
   * @param query - Search query
   * @param filters - Optional filters (city, category, region, perPage, page).
   *   Pass `lat` + `lng` to restrict results to `radiusKm` (server default 10,
   *   max 100) around that point, sorted nearest first. `radiusKm` without
   *   both coordinates (and without `city`) searches around the visitor's
   *   approximate location, which the server resolves from Cloudflare edge
   *   headers, then GeoIP. `sort` is `nearest` (the default with a location),
   *   `relevance` (best text match, the default without one) or `rating`;
   *   `nearest` without a location falls back to `relevance`.
   * @returns Paginated list of matching businesses
   *
   * @example
   * ```typescript
   * const result = await sdk.searchBusinesses("pizza", {
   *   city: "Port of Spain",
   *   perPage: 20,
   *   page: 1,
   * });
   * console.log(result.businesses, result.hasMore, result.nextCursor);
   * ```
   *
   * @remarks
   * BREAKING CHANGE (v1.0.53): previously returned `Business[]`. Now returns
   * `BusinessListResponse` to expose pagination. Callers that treated the
   * result as an array must be updated to read `.businesses`.
   *
   * @category Business Directory
   */
  async searchBusinesses(
    query: string,
    filters?: {
      city?: string;
      category?: string;
      region?: string;
      lat?: number;
      lng?: number;
      radiusKm?: number;
      perPage?: number;
      page?: number;
      sort?: "nearest" | "relevance" | "rating";
    }
  ): Promise<import("./types/business.js").BusinessListResponse> {
    const params = new URLSearchParams({ q: query });
    if (filters?.city) params.append("city", filters.city);
    if (filters?.category) params.append("category", filters.category);
    if (filters?.region) params.append("region", filters.region);
    if (filters?.lat != null && filters?.lng != null) {
      params.append("lat", String(filters.lat));
      params.append("lng", String(filters.lng));
    }
    // The API validates radius as an integer (km).
    if (filters?.radiusKm != null) params.append("radius", String(Math.round(filters.radiusKm)));
    if (filters?.perPage != null) params.append("per_page", String(filters.perPage));
    if (filters?.page != null) params.append("page", String(filters.page));
    if (filters?.sort) params.append("sort", filters.sort);

    const response = await this.client.get<{
      data: import("./types/business.js").Business[];
      found?: number;
      page?: number;
      per_page?: number;
    }>(`/v1/businesses/search?${params.toString()}`);

    const data = response.data || [];
    const page = response.page ?? filters?.page ?? 1;
    const perPage = response.per_page ?? filters?.perPage ?? 20;

    // Prefer server-provided `found` for an exact hasMore. When the server
    // omits `found` (older API, or cc-social#582 not yet deployed), fall back
    // to a full-page heuristic: if we got a full page, assume there's more.
    const hasMore =
      response.found != null
        ? page * perPage < response.found
        : data.length >= perPage;

    return {
      businesses: data,
      nextCursor: hasMore ? String(page + 1) : null,
      hasMore,
    };
  }

  /**
   * Fetch featured businesses.
   * GET /v1/businesses/featured
   *
   * @param limit - Number of businesses to fetch
   * @returns List of featured businesses
   *
   * @category Business Directory
   */
  async fetchFeaturedBusinesses(limit = 6): Promise<import("./types/business.js").Business[]> {
    const response = await this.client.get<
      import("./types/business.js").Business[]
    >(`/v1/businesses/featured?limit=${limit}`);
    // API returns a flat array (not wrapped in { data })
    return Array.isArray(response) ? response : (response as unknown as { data: import("./types/business.js").Business[] }).data || [];
  }

  /**
   * Set a business as featured (admin-only).
   * POST /v1/businesses/{ulid}/featured
   *
   * @param ulid - Business ULID
   * @param options - Optional featured_until expiration date (ISO 8601)
   * @returns Updated business
   *
   * @category Business Directory
   */
  async setBusinessFeatured(
    ulid: string,
    options?: { featuredUntil?: string }
  ): Promise<import("./types/business.js").Business> {
    return this.client.post<import("./types/business.js").Business>(
      `/v1/businesses/${ulid}/featured`,
      options?.featuredUntil
        ? { body: { featured_until: options.featuredUntil } }
        : undefined
    );
  }

  /**
   * Clear a business's featured status (admin-only).
   * DELETE /v1/businesses/{ulid}/featured
   *
   * @param ulid - Business ULID
   * @returns Updated business
   *
   * @category Business Directory
   */
  async clearBusinessFeatured(
    ulid: string
  ): Promise<import("./types/business.js").Business> {
    return this.client.delete<import("./types/business.js").Business>(
      `/v1/businesses/${ulid}/featured`
    );
  }

  /**
   * Fetch nearby businesses.
   * GET /v1/businesses/nearby
   *
   * @param latitude - User's latitude
   * @param longitude - User's longitude
   * @param radius - Search radius in whole miles, 1-50 (default: 10)
   * @param categoryId - Optional category id; matches that category only, not its children
   * @param sort - `nearest` (default) or `rating` (highest rated first, distance breaks ties)
   * @returns List of nearby businesses
   *
   * @category Business Directory
   */
  async fetchNearbyBusinesses(
    latitude: number,
    longitude: number,
    radius = 10,
    categoryId?: string,
    sort?: "nearest" | "rating"
  ): Promise<import("./types/business.js").Business[]> {
    const params = new URLSearchParams({
      lat: String(latitude),
      lng: String(longitude),
      radius: String(radius),
    });
    if (categoryId) params.append("category", categoryId);
    if (sort) params.append("sort", sort);
    const response = await this.client.get<{
      data: import("./types/business.js").Business[];
    }>(`/v1/businesses/nearby?${params.toString()}`);
    return response.data || [];
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Public Routes - Categories
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Fetch all business categories.
   * GET /v1/business-categories
   *
   * @returns List of categories
   *
   * @category Business Directory
   */
  async fetchBusinessCategories(options?: {
    parentOnly?: boolean;
    withChildren?: boolean;
  }): Promise<import("./types/business.js").BusinessCategory[]> {
    const params = new URLSearchParams();
    if (options?.parentOnly) params.append("parent_only", "true");
    if (options?.withChildren) params.append("with_children", "true");

    const queryString = params.toString();
    const url = `/v1/business-categories${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<unknown>(url);

    // Handle both direct array and {data: [...]} wrapped responses
    if (Array.isArray(response)) {
      return response as import("./types/business.js").BusinessCategory[];
    }

    const data = (response as { data?: import("./types/business.js").BusinessCategory[] })?.data;
    return data || [];
  }

  /**
   * Fetch a single category by slug.
   * GET /v1/business-categories/{slug}
   *
   * @param slug - Category slug
   * @returns Category details or null
   *
   * @category Business Directory
   */
  async fetchBusinessCategory(slug: string): Promise<import("./types/business.js").BusinessCategory | null> {
    const response = await this.client.get<
      import("./types/business.js").BusinessCategory | { data: import("./types/business.js").BusinessCategory }
    >(`/v1/business-categories/${slug}`);

    // Handle both direct object and {data: {...}} wrapped responses
    if (response && typeof response === 'object' && 'id' in response) {
      return response as import("./types/business.js").BusinessCategory;
    }
    return (response as any)?.data || null;
  }

  /**
   * Fetch businesses in a category.
   * GET /v1/business-categories/{slug}/businesses
   *
   * @param slug - Category slug
   * @param filters - Optional filters (city, region, subcategory, perPage, cursor)
   * @returns Paginated list of businesses
   *
   * @category Business Directory
   */
  async fetchBusinessesByCategory(
    slug: string,
    filters?: {
      city?: string;
      region?: string;
      subcategory?: string;
      perPage?: number;
      cursor?: string | null;
    }
  ): Promise<import("./types/business.js").BusinessListResponse> {
    const params = new URLSearchParams();
    if (filters?.city) params.append("city", filters.city);
    if (filters?.region) params.append("region", filters.region);
    if (filters?.subcategory) params.append("subcategory", filters.subcategory);
    if (filters?.perPage != null) params.append("per_page", String(filters.perPage));
    if (filters?.cursor != null && filters.cursor !== "") params.append("cursor", filters.cursor);

    const queryString = params.toString();
    const url = `/v1/business-categories/${slug}/businesses${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<{
      category?: any;
      businesses: {
        data: import("./types/business.js").Business[];
        next_cursor?: string;
      };
    }>(url);

    // This endpoint returns snake_case keys unlike /v1/businesses (camelCase).
    // Normalize to camelCase so consumers get a consistent Business shape.
    const businesses = (response?.businesses?.data || []).map(
      (b) => snakeToCamelObject(b)
    );

    return {
      businesses,
      nextCursor: response?.businesses?.next_cursor || null,
      hasMore: !!response?.businesses?.next_cursor,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Public Routes - Events
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Fetch business events.
   * GET /v1/business-events
   *
   * @param options - Filter options
   * @returns Paginated list of events
   *
   * @category Business Directory
   */
  async fetchBusinessEvents(options?: {
    businessId?: string;
    upcoming?: boolean;
    category?: string;
    city?: string;
    perPage?: number;
    cursor?: string | null;
  }): Promise<import("./types/business.js").BusinessEventListResponse> {
    const params = new URLSearchParams();
    if (options?.businessId) params.append("business_id", options.businessId);
    if (options?.upcoming) params.append("upcoming", "true");
    if (options?.category) params.append("category", options.category);
    if (options?.city) params.append("city", options.city);
    if (options?.perPage) params.append("per_page", String(options.perPage));
    if (options?.cursor) params.append("cursor", options.cursor);

    const queryString = params.toString();
    const url = `/v1/business-events${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<{
      data: import("./types/business.js").BusinessEvent[];
      meta?: { next_cursor?: string };
    }>(url);

    return {
      events: response.data || [],
      nextCursor: response.meta?.next_cursor || null,
      hasMore: !!response.meta?.next_cursor,
    };
  }

  /**
   * Fetch a single event.
   * GET /v1/business-events/{ulid}
   *
   * @param ulid - Event ULID
   * @returns Event details or null
   *
   * @category Business Directory
   */
  async fetchBusinessEvent(ulid: string): Promise<import("./types/business.js").BusinessEvent | null> {
    const response = await this.client.get<import("./types/business.js").BusinessEvent>(
      `/v1/business-events/${ulid}`
    );
    return response || null;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Authenticated Routes - Events
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Create a business event.
   * POST /v1/business-events
   *
   * @param data - Event data (camelCase; transformed to snake_case for API)
   * @returns Created event
   *
   * @remarks The event API does not have server-side camelCase mapping
   * (unlike BusinessController which has mapCamelCaseInput), so we
   * transform keys manually here.
   *
   * @category Business Directory
   */
  async createBusinessEvent(
    data: import("./types/business.js").BusinessEventInput
  ): Promise<import("./types/business.js").BusinessEvent> {
    const body: Record<string, unknown> = {
      business_id: data.businessId,
      title: data.title,
      description: data.description,
      category: data.category,
      tags: data.tags,
      venue_name: data.venueName,
      address: data.address,
      city: data.city,
      latitude: data.latitude,
      longitude: data.longitude,
      is_virtual: data.isVirtual,
      virtual_link: data.virtualLink,
      starts_at: data.startsAt,
      ends_at: data.endsAt,
      is_all_day: data.isAllDay,
      image_url: data.imageUrl,
      gallery: data.gallery,
      is_free: data.isFree,
      ticket_price: data.ticketPrice,
      ticket_link: data.ticketLink,
      capacity: data.capacity,
    };
    // Strip undefined values
    for (const key of Object.keys(body)) {
      if (body[key] === undefined) delete body[key];
    }

    const created = await this.client.post<import("./types/business.js").BusinessEvent>(
      "/v1/business-events",
      { body },
    );
    // Read-after-write: fetch canonical record with all server-computed fields.
    const ulid = (created as { ulid?: string; id?: string })?.ulid
      || (created as { ulid?: string; id?: string })?.id;
    if (!ulid) return created;
    try {
      const refetched = await this.fetchBusinessEvent(ulid);
      return refetched ?? created;
    } catch (err) {
      this.log("[SDK] createBusinessEvent read-after-write failed:", err);
      return created;
    }
  }

  /**
   * Update a business event.
   * PUT /v1/business-events/{ulid}
   *
   * @param ulid - Event ULID
   * @param data - Partial event data (camelCase; transformed to snake_case for API)
   * @returns Updated event
   *
   * @category Business Directory
   */
  async updateBusinessEvent(
    ulid: string,
    data: Partial<import("./types/business.js").BusinessEventInput>
  ): Promise<import("./types/business.js").BusinessEvent> {
    const body: Record<string, unknown> = {};
    if (data.title !== undefined) body.title = data.title;
    if (data.description !== undefined) body.description = data.description;
    if (data.category !== undefined) body.category = data.category;
    if (data.tags !== undefined) body.tags = data.tags;
    if (data.venueName !== undefined) body.venue_name = data.venueName;
    if (data.address !== undefined) body.address = data.address;
    if (data.city !== undefined) body.city = data.city;
    if (data.latitude !== undefined) body.latitude = data.latitude;
    if (data.longitude !== undefined) body.longitude = data.longitude;
    if (data.isVirtual !== undefined) body.is_virtual = data.isVirtual;
    if (data.virtualLink !== undefined) body.virtual_link = data.virtualLink;
    if (data.startsAt !== undefined) body.starts_at = data.startsAt;
    if (data.endsAt !== undefined) body.ends_at = data.endsAt;
    if (data.isAllDay !== undefined) body.is_all_day = data.isAllDay;
    if (data.imageUrl !== undefined) body.image_url = data.imageUrl;
    if (data.gallery !== undefined) body.gallery = data.gallery;
    if (data.isFree !== undefined) body.is_free = data.isFree;
    if (data.ticketPrice !== undefined) body.ticket_price = data.ticketPrice;
    if (data.ticketLink !== undefined) body.ticket_link = data.ticketLink;
    if (data.capacity !== undefined) body.capacity = data.capacity;

    const updated = await this.client.put<import("./types/business.js").BusinessEvent>(
      `/v1/business-events/${ulid}`,
      { body },
    );
    // Read-after-write so caller sees server-side normalization.
    try {
      const refetched = await this.fetchBusinessEvent(ulid);
      return refetched ?? updated;
    } catch (err) {
      this.log("[SDK] updateBusinessEvent read-after-write failed:", err);
      return updated;
    }
  }

  /**
   * Delete a business event.
   * DELETE /v1/business-events/{ulid}
   *
   * @param ulid - Event ULID
   *
   * @category Business Directory
   */
  async deleteBusinessEvent(ulid: string): Promise<void> {
    await this.client.delete(`/v1/business-events/${ulid}`);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Authenticated Routes - Event Favorites
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Check whether the authenticated user has saved an event.
   * GET /v1/business-events/{ulid}/favorite
   *
   * @param ulid - Event ULID
   * @returns Whether the event is favorited by the current user
   *
   * @category Business Directory
   */
  async checkEventFavorite(ulid: string): Promise<import("./types/business.js").EventSavedCheckResponse> {
    return this.client.get<import("./types/business.js").EventSavedCheckResponse>(
      `/v1/business-events/${encodeURIComponent(ulid)}/favorite`
    );
  }

  /**
   * Save an event for the authenticated user.
   * POST /v1/business-events/{ulid}/favorite
   *
   * Idempotent — saving an already-saved event is a no-op.
   *
   * @param ulid - Event ULID
   * @returns Updated favorite status
   *
   * @category Business Directory
   */
  async saveEventFavorite(ulid: string): Promise<import("./types/business.js").EventSavedCheckResponse> {
    return this.client.post<import("./types/business.js").EventSavedCheckResponse>(
      `/v1/business-events/${encodeURIComponent(ulid)}/favorite`
    );
  }

  /**
   * Remove a saved event for the authenticated user.
   * DELETE /v1/business-events/{ulid}/favorite
   *
   * No-op if the event was not saved.
   *
   * @param ulid - Event ULID
   *
   * @category Business Directory
   */
  async removeEventFavorite(ulid: string): Promise<void> {
    await this.client.delete(`/v1/business-events/${encodeURIComponent(ulid)}/favorite`);
  }

  /**
   * Fetch all event IDs the authenticated user has saved.
   * GET /v1/users/me/event-favorites
   *
   * @returns List of saved event ULIDs
   *
   * @category Business Directory
   */
  async fetchMyEventFavorites(): Promise<import("./types/business.js").EventFavoritesListResponse> {
    return this.client.get<import("./types/business.js").EventFavoritesListResponse>(
      "/v1/users/me/event-favorites"
    );
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Public Routes - Reviews
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Fetch reviews for a business.
   * GET /v1/businesses/{ulid}/reviews
   *
   * @param businessUlid - Business ULID
   * @param options - Pagination and filter options
   * @returns Paginated list of reviews
   *
   * @category Business Directory
   */
  async fetchBusinessReviews(
    businessUlid: string,
    options?: {
      cursor?: string | null;
      perPage?: number;
      sort?: 'newest' | 'highest' | 'lowest' | 'helpful';
      rating?: number;
      verifiedOnly?: boolean;
    }
  ): Promise<import("./types/business.js").BusinessReviewListResponse> {
    const params = new URLSearchParams();
    if (options?.perPage) params.append("per_page", String(options.perPage));
    if (options?.cursor) params.append("cursor", options.cursor);
    if (options?.sort) params.append("sort", options.sort);
    if (options?.rating) params.append("rating", String(options.rating));
    if (options?.verifiedOnly) params.append("verified_only", "1");

    const queryString = params.toString();
    const url = `/v1/businesses/${businessUlid}/reviews${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<{
      data: import("./types/business.js").BusinessReview[];
      pagination?: { nextCursor?: string | null; hasMore?: boolean };
    }>(url);

    return {
      reviews: response.data || [],
      nextCursor: response.pagination?.nextCursor || null,
      hasMore: response.pagination?.hasMore || false,
    };
  }

  /**
   * Fetch business reviews authored by a given user.
   * GET /v1/users/{userUlid}/reviews
   *
   * Returns only approved reviews when the requester is not the author.
   *
   * @param userUlid - Author user ULID
   * @param options - Pagination options
   * @returns Paginated list of reviews
   *
   * @category Business Directory
   */
  async fetchUserReviews(
    userUlid: string,
    options?: { cursor?: string | null; perPage?: number }
  ): Promise<import("./types/business.js").BusinessReviewListResponse> {
    const params = new URLSearchParams();
    if (options?.perPage) params.append("per_page", String(options.perPage));
    if (options?.cursor) params.append("cursor", options.cursor);

    const queryString = params.toString();
    const url = `/v1/users/${encodeURIComponent(userUlid)}/reviews${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<{
      data: import("./types/business.js").BusinessReview[];
      pagination?: { nextCursor?: string | null; hasMore?: boolean };
    }>(url);

    return {
      reviews: response.data || [],
      nextCursor: response.pagination?.nextCursor || null,
      hasMore: response.pagination?.hasMore || false,
      averageRating: 0,
    };
  }

  /**
   * Fetch business collections published publicly by another user.
   * GET /v1/users/{userUlid}/business-collections
   *
   * @param userUlid - Owner user ULID
   * @returns Public collections owned by that user
   *
   * @category Business Directory
   */
  async fetchUserBusinessCollections(
    userUlid: string
  ): Promise<import("./types/business.js").BusinessCollection[]> {
    const response = await this.client.get<{
      data: import("./types/business.js").BusinessCollection[];
    }>(`/v1/users/${encodeURIComponent(userUlid)}/business-collections`);
    return response.data || [];
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Authenticated Routes - Collections
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Fetch user's business collections.
   * GET /v1/users/me/business-collections
   *
   * @returns List of collections
   *
   * @category Business Directory
   */
  async fetchBusinessCollections(): Promise<import("./types/business.js").BusinessCollection[]> {
    const response = await this.client.get<{
      data: import("./types/business.js").BusinessCollection[];
    }>("/v1/users/me/business-collections");
    return response.data || [];
  }

  /**
   * Create a new business collection.
   * POST /v1/users/me/business-collections
   *
   * @param data - Collection data
   * @returns Created collection
   *
   * @category Business Directory
   */
  async createBusinessCollection(
    data: import("./types/business.js").BusinessCollectionInput
  ): Promise<import("./types/business.js").BusinessCollection> {
    return this.client.post<import("./types/business.js").BusinessCollection>(
      "/v1/users/me/business-collections",
      { body: this.serializeCollectionPayload(data) }
    );
  }

  /**
   * Update an existing business collection.
   * PUT /v1/users/me/business-collections/{id}
   *
   * @param collectionId - Collection ULID
   * @param data - Fields to update
   * @returns Updated collection
   *
   * @category Business Directory
   */
  async updateBusinessCollection(
    collectionId: string,
    data: Partial<import("./types/business.js").BusinessCollectionInput>
  ): Promise<import("./types/business.js").BusinessCollection> {
    return this.client.put<import("./types/business.js").BusinessCollection>(
      `/v1/users/me/business-collections/${encodeURIComponent(collectionId)}`,
      { body: this.serializeCollectionPayload(data) }
    );
  }

  /**
   * Delete a business collection. The default Favorites collection cannot be deleted.
   * DELETE /v1/users/me/business-collections/{id}
   *
   * @param collectionId - Collection ULID
   *
   * @category Business Directory
   */
  async deleteBusinessCollection(collectionId: string): Promise<void> {
    await this.client.delete(
      `/v1/users/me/business-collections/${encodeURIComponent(collectionId)}`
    );
  }

  private serializeCollectionPayload(
    data: Partial<import("./types/business.js").BusinessCollectionInput>
  ): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    if (data.name !== undefined) out.name = data.name;
    if (data.description !== undefined) out.description = data.description;
    if (data.icon !== undefined) out.icon = data.icon;
    if (data.color !== undefined) out.color = data.color;
    if (data.isPublic !== undefined) out.is_public = data.isPublic;
    return out;
  }

  /**
   * Add a business to a collection.
   * POST /v1/users/me/business-collections/{id}/businesses
   *
   * @param collectionId - Collection ULID
   * @param businessId - Business ULID
   *
   * @category Business Directory
   */
  async addBusinessToCollection(collectionId: string, businessId: string): Promise<void> {
    await this.client.post(`/v1/users/me/business-collections/${collectionId}/businesses`, {
      body: { business_id: businessId },
    });
  }

  /**
   * Remove a business from a collection.
   * DELETE /v1/users/me/business-collections/{collectionId}/businesses/{businessId}
   *
   * @param collectionId - Collection ULID
   * @param businessId - Business ULID
   *
   * @category Business Directory
   */
  async removeBusinessFromCollection(collectionId: string, businessId: string): Promise<void> {
    await this.client.delete(
      `/v1/users/me/business-collections/${collectionId}/businesses/${businessId}`
    );
  }

  /**
   * Fetch paginated businesses in an authenticated user's collection.
   * GET /v1/users/me/business-collections/{id}/businesses
   *
   * @param collectionId - Collection ULID
   * @param options - Pagination options
   * @returns Paginated list of businesses
   *
   * @category Business Directory
   */
  async fetchCollectionBusinesses(
    collectionId: string,
    options?: { cursor?: string | null; perPage?: number }
  ): Promise<import("./types/business.js").BusinessCollectionBusinessesResponse> {
    const params = new URLSearchParams();
    if (options?.perPage) params.append("per_page", String(options.perPage));
    if (options?.cursor) params.append("cursor", options.cursor);

    const queryString = params.toString();
    const url = `/v1/users/me/business-collections/${encodeURIComponent(collectionId)}/businesses${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<{
      data: import("./types/business.js").Business[];
      pagination?: { nextCursor?: string | null; hasMore?: boolean };
    }>(url);

    return {
      businesses: response.data || [],
      nextCursor: response.pagination?.nextCursor || null,
      hasMore: response.pagination?.hasMore || false,
    };
  }

  /**
   * Fetch paginated businesses in a public user's collection.
   * GET /v1/users/{userUlid}/business-collections/{collectionId}/businesses
   *
   * @param userUlid - User ULID
   * @param collectionId - Collection ULID
   * @param options - Pagination options
   * @returns Paginated list of businesses
   *
   * @category Business Directory
   */
  async fetchUserCollectionBusinesses(
    userUlid: string,
    collectionId: string,
    options?: { cursor?: string | null; perPage?: number }
  ): Promise<import("./types/business.js").BusinessCollectionBusinessesResponse> {
    const params = new URLSearchParams();
    if (options?.perPage) params.append("per_page", String(options.perPage));
    if (options?.cursor) params.append("cursor", options.cursor);

    const queryString = params.toString();
    const url = `/v1/users/${encodeURIComponent(userUlid)}/business-collections/${encodeURIComponent(collectionId)}/businesses${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<{
      data: import("./types/business.js").Business[];
      pagination?: { nextCursor?: string | null; hasMore?: boolean };
    }>(url);

    return {
      businesses: response.data || [],
      nextCursor: response.pagination?.nextCursor || null,
      hasMore: response.pagination?.hasMore || false,
    };
  }

  /**
   * Check which of the authenticated user's collections contain a business.
   * GET /v1/users/me/business-collections/check/{businessId}
   *
   * @param businessId - Business ULID
   * @returns List of collection IDs containing this business
   *
   * @category Business Directory
   */
  async checkBusinessSaved(
    businessId: string
  ): Promise<import("./types/business.js").BusinessSavedCheckResponse> {
    const response = await this.client.get<{ collectionIds: string[] }>(
      `/v1/users/me/business-collections/check/${encodeURIComponent(businessId)}`
    );
    return { collectionIds: response.collectionIds || [] };
  }

  /**
   * Fetch recently viewed businesses.
   * GET /v1/users/me/recently-viewed-businesses
   *
   * @returns List of recently viewed businesses
   *
   * @category Business Directory
   */
  async fetchRecentlyViewedBusinesses(): Promise<import("./types/business.js").RecentlyViewedBusiness[]> {
    const response = await this.client.get<{
      data: import("./types/business.js").RecentlyViewedBusiness[];
    }>("/v1/users/me/recently-viewed-businesses");
    return response.data || [];
  }

  /**
   * Fetch business reviews authored by the currently authenticated user.
   * GET /v1/users/me/reviews
   *
   * Includes reviews of any status (pending, approved, rejected, flagged).
   *
   * @param options - Pagination options
   * @returns Paginated list of the current user's reviews
   *
   * @category Business Directory
   */
  async fetchMyReviews(
    options?: { cursor?: string | null; perPage?: number }
  ): Promise<import("./types/business.js").BusinessReviewListResponse> {
    const params = new URLSearchParams();
    if (options?.perPage) params.append("per_page", String(options.perPage));
    if (options?.cursor) params.append("cursor", options.cursor);

    const queryString = params.toString();
    const url = `/v1/users/me/reviews${queryString ? `?${queryString}` : ""}`;

    const response = await this.client.get<{
      data: import("./types/business.js").BusinessReview[];
      pagination?: { nextCursor?: string | null; hasMore?: boolean };
    }>(url);

    return {
      reviews: response.data || [],
      nextCursor: response.pagination?.nextCursor || null,
      hasMore: response.pagination?.hasMore || false,
      averageRating: 0,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Authenticated Routes - Business Management
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Create a new business listing.
   * POST /v1/businesses
   *
   * @param data - Business data
   * @returns Created business
   *
   * @category Business Directory
   */
  async createBusiness(
    data: import("./types/business.js").BusinessInput
  ): Promise<import("./types/business.js").Business> {
    const created = await this.client.post<import("./types/business.js").Business>(
      "/v1/businesses",
      { body: data },
    );
    // Read-after-write: fetch canonical record with all server-computed fields.
    const ulid = (created as { ulid?: string; id?: string })?.ulid
      || (created as { ulid?: string; id?: string })?.id;
    if (!ulid) return created;
    try {
      const refetched = await this.fetchBusiness(ulid);
      return refetched ?? created;
    } catch (err) {
      this.log("[SDK] createBusiness read-after-write failed:", err);
      return created;
    }
  }

  /**
   * Update a business.
   * PUT /v1/businesses/{ulid}
   *
   * @param ulid - Business ULID
   * @param data - Updated business data
   * @returns Updated business
   *
   * @category Business Directory
   */
  async updateBusiness(
    ulid: string,
    data: import("./types/business.js").BusinessInput
  ): Promise<import("./types/business.js").Business> {
    const updated = await this.client.put<import("./types/business.js").Business>(
      `/v1/businesses/${ulid}`,
      { body: data }
    );
    // Read-after-write so caller sees server-side normalization + counts.
    try {
      const refetched = await this.fetchBusiness(ulid);
      return refetched ?? updated;
    } catch (err) {
      this.log("[SDK] updateBusiness read-after-write failed:", err);
      return updated;
    }
  }

  /**
   * Delete a business.
   * DELETE /v1/businesses/{ulid}
   *
   * @param ulid - Business ULID
   *
   * @category Business Directory
   */
  async deleteBusiness(ulid: string): Promise<void> {
    await this.client.delete(`/v1/businesses/${ulid}`);
  }

  /**
   * Fetch businesses owned by the authenticated user.
   * GET /v1/me/businesses
   *
   * @returns Array of businesses the current user owns
   *
   * @category Business Directory
   */
  async fetchMyBusinesses(): Promise<import("./types/business.js").Business[]> {
    const response = await this.client.get<{
      data: import("./types/business.js").Business[];
    }>("/v1/me/businesses");
    return response.data ?? [];
  }

  /**
   * Fetch aggregated analytics across all businesses owned by the authenticated user.
   * GET /v1/me/businesses/analytics
   *
   * Single server-side query — no client-side fan-out.
   *
   * @returns Aggregated BusinessAnalytics for all owned businesses
   *
   * @category Business Directory
   */
  async fetchMyBusinessesAnalytics(): Promise<import("./types/business.js").BusinessAnalytics> {
    const response = await this.client.get<{
      data: import("./types/business.js").BusinessAnalytics;
    }>("/v1/me/businesses/analytics");
    return response.data;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Authenticated Routes - Business Claims
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Request a business claim (step 1).
   * POST /v1/businesses/{businessId}/claim/verify
   *
   * Sends contact info and an optional supporting document (multipart).
   * The server sends a verification code to the provided email.
   *
   * @param businessId - Business ULID
   * @param data - Claimant contact details
   * @param document - Optional supporting document (PDF, JPG, PNG)
   * @returns Claim response with pending_id for verification step
   *
   * @category Business Directory
   */
  async requestBusinessClaim(
    businessId: string,
    data: import("./types/business.js").BusinessClaimInput,
    document?: File | null,
  ): Promise<import("./types/business.js").BusinessClaimResponse> {
    const formData = new FormData();
    formData.append("name", data.name);
    formData.append("email", data.email);
    if (data.phone) formData.append("phone", data.phone);
    formData.append("position", data.position);
    if (data.message) formData.append("message", data.message);
    if (document) formData.append("document", document);

    return this.client.post<import("./types/business.js").BusinessClaimResponse>(
      `/v1/businesses/${businessId}/claim/verify`,
      { body: formData },
    );
  }

  /**
   * Verify a business claim with the emailed code (step 2).
   * POST /v1/businesses/{businessId}/claim
   *
   * @param businessId - Business ULID
   * @param pendingId - The pending_id returned from requestBusinessClaim
   * @param verificationCode - Code sent to the claimant's email
   * @returns Success/failure response
   *
   * @category Business Directory
   */
  async verifyBusinessClaim(
    businessId: string,
    pendingId: string,
    verificationCode: string,
  ): Promise<import("./types/business.js").BusinessClaimVerifyResponse> {
    return this.client.post<import("./types/business.js").BusinessClaimVerifyResponse>(
      `/v1/businesses/${businessId}/claim`,
      { body: { pending_id: pendingId, verification_code: verificationCode } },
    );
  }

  /**
   * The signed-in user's saved directory home location.
   * GET /v1/me/directory-location
   *
   * Once saved, GET /v1/geo/approximate also returns it (source "home") for
   * this user.
   *
   * @returns The saved location, or all-null fields when none is saved
   *
   * @category Business Directory
   */
  async fetchDirectoryHomeLocation(): Promise<import("./types/business.js").DirectoryHomeLocation> {
    const response = await this.client.get<
      ApiEnvelope<import("./types/business.js").DirectoryHomeLocation> | import("./types/business.js").DirectoryHomeLocation
    >("/v1/me/directory-location");
    return this.unwrap(response);
  }

  /**
   * Save the signed-in user's directory home location.
   * PUT /v1/me/directory-location
   *
   * @param input - Coordinates, a short label and optional region
   * @returns The saved location
   *
   * @category Business Directory
   */
  async saveDirectoryHomeLocation(
    input: import("./types/business.js").DirectoryHomeLocationInput,
  ): Promise<import("./types/business.js").DirectoryHomeLocation> {
    const response = await this.client.put<
      ApiEnvelope<import("./types/business.js").DirectoryHomeLocation> | import("./types/business.js").DirectoryHomeLocation
    >("/v1/me/directory-location", { body: input });
    return this.unwrap(response);
  }

  /**
   * Clear the signed-in user's directory home location.
   * DELETE /v1/me/directory-location
   *
   * @category Business Directory
   */
  async clearDirectoryHomeLocation(): Promise<void> {
    await this.client.delete("/v1/me/directory-location");
  }

  /**
   * Verification methods available for claiming a listing.
   * GET /v1/businesses/{businessId}/claim/methods
   *
   * @param businessId - Business ULID
   * @returns Methods plus the masked listing phone and website domain
   *
   * @category Business Directory
   */
  async fetchBusinessClaimMethods(
    businessId: string,
  ): Promise<import("./types/business.js").BusinessClaimMethods> {
    const response = await this.client.get<
      ApiEnvelope<import("./types/business.js").BusinessClaimMethods> | import("./types/business.js").BusinessClaimMethods
    >(`/v1/businesses/${businessId}/claim/methods`);
    return this.unwrap(response);
  }

  /**
   * Start a claim with a verification method (multipart).
   * POST /v1/businesses/{businessId}/claim/start
   *
   * Sends a code by text, call or email, or returns website/DNS instructions,
   * or uploads the supporting document.
   *
   * @param businessId - Business ULID
   * @param input - Method, claimant details and method-specific fields
   * @returns pending_id and what the claimant must do next
   *
   * @category Business Directory
   */
  async startBusinessClaim(
    businessId: string,
    input: import("./types/business.js").BusinessClaimStartInput,
  ): Promise<import("./types/business.js").BusinessClaimStartResponse> {
    const formData = new FormData();
    formData.append("method", input.method);
    formData.append("name", input.name);
    formData.append("position", input.position);
    if (input.phone) formData.append("phone", input.phone);
    if (input.message) formData.append("message", input.message);
    if (input.email) formData.append("email", input.email);
    if (input.document) formData.append("document", input.document);

    const response = await this.client.post<
      ApiEnvelope<import("./types/business.js").BusinessClaimStartResponse> | import("./types/business.js").BusinessClaimStartResponse
    >(`/v1/businesses/${businessId}/claim/start`, { body: formData });
    return this.unwrap(response);
  }

  /**
   * Confirm a claim: send the code (text/call/email), the emailed link token,
   * or nothing for website/DNS checks and document claims.
   * POST /v1/businesses/{businessId}/claim/confirm
   *
   * @param businessId - Business ULID
   * @param pendingId - pending_id from startBusinessClaim
   * @param proof - `{ code }` or `{ token }`, or omit
   * @returns `approved` or `pending_review`
   *
   * @category Business Directory
   */
  async confirmBusinessClaim(
    businessId: string,
    pendingId: string,
    proof: { code?: string; token?: string } = {},
  ): Promise<import("./types/business.js").BusinessClaimConfirmResponse> {
    const response = await this.client.post<
      ApiEnvelope<import("./types/business.js").BusinessClaimConfirmResponse> | import("./types/business.js").BusinessClaimConfirmResponse
    >(`/v1/businesses/${businessId}/claim/confirm`, {
      body: { pending_id: pendingId, ...proof },
    });
    return this.unwrap(response);
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Authenticated Routes - Reviews
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Submit a business review.
   * POST /v1/businesses/{ulid}/reviews
   *
   * @param businessUlid - Business ULID
   * @param data - Review data
   * @returns Created review
   *
   * @category Business Directory
   */
  async submitBusinessReview(
    businessUlid: string,
    data: import("./types/business.js").BusinessReviewInput
  ): Promise<import("./types/business.js").BusinessReview> {
    return this.client.post<import("./types/business.js").BusinessReview>(
      `/v1/businesses/${businessUlid}/reviews`,
      { body: data }
    );
  }

  /**
   * Mark a review as helpful.
   * POST /v1/businesses/{ulid}/reviews/{reviewUlid}/helpful
   *
   * @param businessUlid - Business ULID
   * @param reviewUlid - Review ULID
   * @returns Updated helpful counts and user vote status
   *
   * @category Business Directory
   */
  async markBusinessReviewHelpful(
    businessUlid: string,
    reviewUlid: string
  ): Promise<import("./types/business.js").BusinessReviewHelpfulResponse> {
    return this.client.post<import("./types/business.js").BusinessReviewHelpfulResponse>(
      `/v1/businesses/${businessUlid}/reviews/${reviewUlid}/helpful`,
      { body: {} }
    );
  }

  /**
   * Remove helpful vote from a review.
   * DELETE /v1/businesses/{ulid}/reviews/{reviewUlid}/helpful
   *
   * @param businessUlid - Business ULID
   * @param reviewUlid - Review ULID
   * @returns Updated helpful counts and user vote status
   *
   * @category Business Directory
   */
  async removeBusinessReviewHelpful(
    businessUlid: string,
    reviewUlid: string
  ): Promise<import("./types/business.js").BusinessReviewHelpfulResponse> {
    return this.client.delete<import("./types/business.js").BusinessReviewHelpfulResponse>(
      `/v1/businesses/${businessUlid}/reviews/${reviewUlid}/helpful`
    );
  }

  /**
   * Mark a review as not helpful.
   * POST /v1/businesses/{ulid}/reviews/{reviewUlid}/not-helpful
   *
   * @param businessUlid - Business ULID
   * @param reviewUlid - Review ULID
   * @returns Updated helpful counts and user vote status
   *
   * @category Business Directory
   */
  async markBusinessReviewNotHelpful(
    businessUlid: string,
    reviewUlid: string
  ): Promise<import("./types/business.js").BusinessReviewHelpfulResponse> {
    return this.client.post<import("./types/business.js").BusinessReviewHelpfulResponse>(
      `/v1/businesses/${businessUlid}/reviews/${reviewUlid}/not-helpful`,
      { body: {} }
    );
  }

  /**
   * Remove not helpful vote from a review.
   * DELETE /v1/businesses/{ulid}/reviews/{reviewUlid}/not-helpful
   *
   * @param businessUlid - Business ULID
   * @param reviewUlid - Review ULID
   * @returns Updated helpful counts and user vote status
   *
   * @category Business Directory
   */
  async removeBusinessReviewNotHelpful(
    businessUlid: string,
    reviewUlid: string
  ): Promise<import("./types/business.js").BusinessReviewHelpfulResponse> {
    return this.client.delete<import("./types/business.js").BusinessReviewHelpfulResponse>(
      `/v1/businesses/${businessUlid}/reviews/${reviewUlid}/not-helpful`
    );
  }

  /**
   * Update an existing review.
   * PUT /v1/businesses/{ulid}/reviews/{reviewUlid}
   *
   * @param businessUlid - Business ULID
   * @param reviewUlid - Review ULID
   * @param data - Updated review data
   * @returns Updated review
   *
   * @category Business Directory
   */
  async updateBusinessReview(
    businessUlid: string,
    reviewUlid: string,
    data: import("./types/business.js").BusinessReviewUpdateInput
  ): Promise<import("./types/business.js").BusinessReview> {
    return this.client.put<import("./types/business.js").BusinessReview>(
      `/v1/businesses/${businessUlid}/reviews/${reviewUlid}`,
      { body: data }
    );
  }

  /**
   * Delete a review.
   * DELETE /v1/businesses/{ulid}/reviews/{reviewUlid}
   *
   * @param businessUlid - Business ULID
   * @param reviewUlid - Review ULID
   *
   * @category Business Directory
   */
  async deleteBusinessReview(businessUlid: string, reviewUlid: string): Promise<void> {
    await this.client.delete(`/v1/businesses/${businessUlid}/reviews/${reviewUlid}`);
  }

  /**
   * Add a business owner response to a review.
   * POST /v1/businesses/{ulid}/reviews/{reviewUlid}/respond
   *
   * @param businessUlid - Business ULID
   * @param reviewUlid - Review ULID
   * @param response - Response text (5-2000 chars)
   * @returns Updated review with response
   *
   * @category Business Directory
   */
  async respondToBusinessReview(
    businessUlid: string,
    reviewUlid: string,
    response: string
  ): Promise<import("./types/business.js").BusinessReview> {
    return this.client.post<import("./types/business.js").BusinessReview>(
      `/v1/businesses/${businessUlid}/reviews/${reviewUlid}/respond`,
      { body: { response } }
    );
  }

  /**
   * Report a business review for violating community guidelines.
   * POST /v1/businesses/{ulid}/reviews/{reviewUlid}/report
   *
   * @param businessUlid - Business ULID
   * @param reviewUlid - Review ULID to report
   * @param reason - Reason for reporting (spam, harassment, hate, misinformation, inappropriate, other)
   * @param details - Optional additional details about the report
   *
   * @category Business Directory
   */
  async reportBusinessReview(
    businessUlid: Ulid,
    reviewUlid: Ulid,
    reason: string,
    details?: string
  ): Promise<void> {
    await this.client.post(`/v1/businesses/${encodeURIComponent(businessUlid)}/reviews/${encodeURIComponent(reviewUlid)}/report`, {
      body: { reason, details },
    });
  }

  /**
   * Submit the public contact form for a business (step 1 of 2).
   * POST /v1/businesses/{id}/contact
   *
   * Public endpoint — no auth. When the response sets `requires_verification`,
   * a 6-digit code is emailed; pass the returned `pending_id` to
   * {@link verifyBusinessContact}. `input.website` is a honeypot (leave empty).
   *
   * @param businessId - Business ULID
   * @param input - Contact form fields (+ optional reCAPTCHA token, honeypot)
   * @returns Normalized contact response with pending_id/email surfaced
   *
   * @category Business Directory
   */
  async submitBusinessContact(
    businessId: string,
    input: import("./types/business.js").BusinessContactInput
  ): Promise<import("./types/business.js").BusinessContactResponse> {
    const { recaptchaToken, ...rest } = input;
    const raw = await this.client.post<{
      success?: boolean;
      message?: string;
      data?: { requires_verification?: boolean; pending_id?: string; email?: string };
      requires_verification?: boolean;
      pending_id?: string;
      email?: string;
    }>(`/v1/businesses/${encodeURIComponent(businessId)}/contact`, {
      skipAuth: true,
      body: { ...rest, recaptcha_token: recaptchaToken },
    });
    // Server may nest under `data` (claim-style) or return flat — normalize both.
    return {
      success: raw.success ?? true,
      message: raw.message ?? "",
      requires_verification: raw.data?.requires_verification ?? raw.requires_verification,
      pending_id: raw.data?.pending_id ?? raw.pending_id,
      email: raw.data?.email ?? raw.email,
    };
  }

  /**
   * Verify the emailed code and deliver the contact message (step 2 of 2).
   * POST /v1/businesses/{id}/contact/verify
   *
   * Public endpoint — no auth.
   *
   * @param businessId - Business ULID
   * @param pendingId - The pending_id from {@link submitBusinessContact}
   * @param code - 6-digit verification code from the email
   *
   * @category Business Directory
   */
  async verifyBusinessContact(
    businessId: string,
    pendingId: string,
    code: string
  ): Promise<{ success: boolean; message: string }> {
    return this.client.post<{ success: boolean; message: string }>(
      `/v1/businesses/${encodeURIComponent(businessId)}/contact/verify`,
      {
        skipAuth: true,
        body: { pending_id: pendingId, verification_code: code },
      }
    );
  }

  /**
   * Resolve a city / place name to centroid coordinates for distance search.
   * GET /v1/businesses/geocode-city?q={query}
   *
   * Public endpoint — no auth. The geocoding provider token stays server-side.
   * Returns null when the place can't be located (so callers can show a
   * "city not found" state without try/catch).
   *
   * @param query - City or place name (e.g. "Las Vegas")
   * @returns Centroid coordinates, or null if not found
   *
   * @category Business Directory
   */
  async geocodeCity(
    query: string
  ): Promise<import("./types/business.js").GeocodeCityResult | null> {
    const raw = await this.client.get<{
      latitude?: number;
      longitude?: number;
      data?: { latitude?: number; longitude?: number };
    }>(`/v1/businesses/geocode-city`, {
      skipAuth: true,
      query: { q: query },
    });
    // Accept either flat {latitude,longitude} or wrapped {data:{...}}.
    const lat = raw.latitude ?? raw.data?.latitude;
    const lng = raw.longitude ?? raw.data?.longitude;
    if (typeof lat !== "number" || typeof lng !== "number") return null;
    return { latitude: lat, longitude: lng };
  }

  /**
   * Approximate visitor location for centering a distance search without
   * asking for browser geolocation.
   * GET /v1/geo/approximate
   *
   * Public endpoint — no auth. Resolved server-side from Cloudflare edge
   * headers, then GeoIP. Coordinates are null when neither resolves (e.g. a
   * private/local IP).
   *
   * @returns Approximate location; `latitude`/`longitude` may be null
   *
   * @category Business Directory
   */
  async fetchApproximateLocation(): Promise<import("./types/business.js").ApproximateLocation> {
    const raw = await this.client.get<
      Partial<import("./types/business.js").ApproximateLocation> & {
        data?: Partial<import("./types/business.js").ApproximateLocation>;
      }
    >(`/v1/geo/approximate`);
    // Accept either flat or wrapped {data:{...}}, like geocodeCity.
    const body = raw.data ?? raw;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const latitude = num(body.latitude);
    const longitude = num(body.longitude);
    return {
      latitude: latitude != null && longitude != null ? latitude : null,
      longitude: latitude != null && longitude != null ? longitude : null,
      city: body.city ?? null,
      region: body.region ?? null,
      country: body.country ?? null,
      source: body.source ?? "none",
    };
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Authenticated Routes - Analytics
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Fetch business analytics dashboard.
   * GET /v1/businesses/{id}/analytics/dashboard
   *
   * @param businessId - Business ULID
   * @returns Analytics data
   *
   * @category Business Directory
   */
  async fetchBusinessAnalytics(businessId: string): Promise<import("./types/business.js").BusinessAnalytics> {
    const response = await this.client.get<{
      data: import("./types/business.js").BusinessAnalytics;
    }>(`/v1/businesses/${businessId}/analytics/dashboard`);
    return response.data;
  }

  // ─────────────────────────────────────────────────────────────────────────────
  // Stories
  // ─────────────────────────────────────────────────────────────────────────────

  /**
   * Get stories feed (stories from followed users and own stories).
   * GET /v1/stories/feed
   *
   * Stories are grouped by user, sorted by most recent.
   *
   * @returns Story feed grouped by user
   *
   * @example
   * ```typescript
   * const feed = await sdk.getStoryFeed();
   * for (const userStories of feed.data) {
   *   console.log(`${userStories.user.username} has ${userStories.storyCount} stories`);
   * }
   * ```
   *
   * @category Stories
   */
  async getStoryFeed(): Promise<StoryFeedResponse> {
    return this.client.get<StoryFeedResponse>("/v1/stories/feed");
  }

  /**
   * Get current user's own stories (includes archived/expired).
   * GET /v1/stories/me
   *
   * Returns all stories for the current user, including expired ones
   * that can be added to highlights.
   *
   * @returns Array of stories owned by the current user
   *
   * @category Stories
   */
  async getMyStories(): Promise<Story[]> {
    const response = await this.client.get<{ data: Story[] }>("/v1/stories/me");
    return response.data;
  }

  /**
   * Get active stories for a specific user.
   * GET /v1/stories/user/{username}
   *
   * Only returns non-expired stories (visible to others).
   *
   * @param username - Username of the user
   * @returns Array of active stories for the user
   *
   * @category Stories
   */
  async getUserStories(username: string): Promise<Story[]> {
    const response = await this.client.get<{ data: Story[] }>(
      `/v1/stories/user/${encodeURIComponent(username)}`
    );
    return response.data;
  }

  /**
   * Get a single story by ULID.
   * GET /v1/stories/{ulid}
   *
   * @param ulid - Story ULID
   * @returns The story if found and not expired
   *
   * @category Stories
   */
  async getStory(ulid: string): Promise<Story> {
    const response = await this.client.get<{ data: Story }>(
      `/v1/stories/${encodeURIComponent(ulid)}`
    );
    return response.data;
  }

  /**
   * Create a new story.
   * POST /v1/stories
   *
   * Stories expire after 24 hours. Maximum one media item per story.
   *
   * @param input - Story creation data
   * @returns The created story
   *
   * @example
   * ```typescript
   * const story = await sdk.createStory({
   *   imageIds: [123],
   *   caption: "Check this out!",
   *   visibility: "followers",
   * });
   * ```
   *
   * @category Stories
   */
  async createStory(input: CreateStoryInput): Promise<Story> {
    const response = await this.client.post<{ data: Story }>("/v1/stories", {
      body: {
        image_ids: input.imageIds,
        image_urls: input.imageUrls,
        caption: input.caption,
        visibility: input.visibility,
        // Default to 'default' group if no groupId provided (matches post creation behavior)
        ...(input.groupId ? { group_id: input.groupId } : { group_name: "default" }),
      },
    });
    return response.data;
  }

  /**
   * Delete a story.
   * DELETE /v1/stories/{ulid}
   *
   * Only the story owner can delete their stories.
   *
   * @param ulid - Story ULID
   *
   * @category Stories
   */
  async deleteStory(ulid: string): Promise<void> {
    await this.client.delete(`/v1/stories/${encodeURIComponent(ulid)}`);
  }

  /**
   * Mark a story as viewed.
   * POST /v1/stories/{ulid}/view
   *
   * Records that the current user has viewed this story.
   * Views on own stories are not tracked.
   *
   * @param ulid - Story ULID
   *
   * @category Stories
   */
  async markStoryViewed(ulid: string): Promise<void> {
    await this.client.post(`/v1/stories/${encodeURIComponent(ulid)}/view`, {
      body: {},
    });
  }

  /**
   * Get viewers for a story.
   * GET /v1/stories/{ulid}/viewers
   *
   * Only accessible by the story owner.
   *
   * @param ulid - Story ULID
   * @returns List of users who viewed the story
   *
   * @category Stories
   */
  async getStoryViewers(ulid: string): Promise<StoryViewersResponse> {
    return this.client.get<StoryViewersResponse>(
      `/v1/stories/${encodeURIComponent(ulid)}/viewers`
    );
  }
}
