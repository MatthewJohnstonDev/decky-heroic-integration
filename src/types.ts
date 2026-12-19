export const HEROIC_LIBRARY_ROUTE = "/heroic-library";

export type StoreName = "Epic" | "GOG" | "Amazon";
export type RunnerName = "legendary" | "gog" | "nile";

export type Game = {
  key?: string;
  runner: string;
  store: string;
  id: string;
  title: string;
  installed: boolean;
  /** Heroic lists an install that failed. Only Heroic can repair or remove it. */
  needsRepair?: boolean;
  /** A newer build is available. "plugin" updates in Gaming Mode; "heroic" hands off to Heroic. */
  update?: "plugin" | "heroic";
  modified: number;
  developer?: string | null;
  installSize?: string | null;
  installSizeBytes?: number | null;
  canRunOffline?: boolean | null;
  artCover?: string | null;
  artSquare?: string | null;
  artLogo?: string | null;
  artBackground?: string | null;
  description?: string | null;
  genres?: string[];
  releaseDate?: string | null;
  releaseYear?: number | null;
};

export type MatchSource =
  | "auto"
  | "manual"
  | "ambiguous"
  | "unmatched"
  | "manual_unmatched"
  | "unresolved";

export type MatchCandidate = {
  steamAppId: number;
  title: string;
  capsuleImage?: string | null;
  developers?: string[];
  releaseYear?: number | null;
  score: number;
  blocked?: boolean;
  reasons?: string[];
  warnings?: string[];
};

export type IdentityMapping = {
  heroicKey: string;
  steamAppId: number | null;
  matchSource: MatchSource;
  confidence: number;
  steamTitle: string | null;
  shortcutId: number | null;
  managedByPlugin?: boolean;
  /** User excluded this item from bulk Steam sync (e.g. tool, beta, soundtrack). */
  skipSync?: boolean;
  /** Explicit permission to include this item even if its title looks like an extra. */
  allowSync?: boolean;
  candidates: MatchCandidate[];
  updatedAt: number;
};

export type SteamReviewSummary = {
  scoreDesc: string;
  total: number;
  positive: number;
  percent: number;
};

export type DeckCompatCheck = {
  locToken?: string;
  displayType?: number;
  text: string;
  passed: boolean;
};

type PlatformCompatibility = {
  category: number;
  checks: { locToken: string; displayType: number }[];
};

export type DeckCompatInfo = {
  platforms?: Record<"steamOS" | "machine" | "frame", PlatformCompatibility>;
  category: number;
  label: string;
  checks: DeckCompatCheck[];
};

export type ProtonDbInfo = {
  tier: string;
  total: number;
};

export type SteamScreenshot = {
  full: string;
  thumbnail: string;
};

export type SteamMetadataSummary = {
  steamAppId: number;
  title?: string | null;
  shortDescription?: string | null;
  headerImage?: string | null;
  capsuleImage?: string | null;
  gridImage?: string | null;
  reviews?: SteamReviewSummary | null;
  deckCompat?: DeckCompatInfo | null;
  protonDb?: ProtonDbInfo | null;
  metacritic?: number | null;
  genres?: string[];
  features?: string[];
  developers?: string[];
  publishers?: string[];
  releaseDate?: string | null;
  releaseYear?: number | null;
  releaseTimestamp?: number | null;
};

export type SteamMetadata = SteamMetadataSummary & {
  shortDescription?: string | null;
  developers?: string[];
  publishers?: string[];
  releaseYear?: number | null;
  features?: string[];
  heroImage?: string | null;
  logoImage?: string | null;
  screenshots?: SteamScreenshot[];
  storeUrl?: string | null;
  provenanceNote?: string;
  cachedAt?: number;
};

export type StoreStatus = {
  available: boolean;
  modified: number | null;
};

export type HeroicCapabilities = {
  installMode: "flatpak" | "native" | "missing";
  flatpakDetected: boolean;
  nativeDetected: boolean;
  cacheDirectory: string;
  stores: Record<string, StoreStatus>;
  capabilities: {
    readLibrary: boolean;
    launchViaSteamShortcut: boolean;
    installControl: string;
    uninstallControl: string;
    downloadProgress: boolean;
  };
};

export type LibrarySnapshot = {
  games: Game[];
  warnings: string[];
  capabilities?: HeroicCapabilities;
  mappings?: Record<string, IdentityMapping>;
  metadataSummaries?: Record<string, SteamMetadataSummary>;
};

export type PluginSettings = {
  autoMatchOnView: boolean;
  autoApplyArtwork: boolean;
  injectIntoNativeLibrary: boolean;
  treatAsSteamPlatform: boolean;
  cardsPerRow: number;
  /** The library page reopens on the last tab used. */
  defaultTab: "all" | "installed" | "uninstalled";
};

export const DEFAULT_SETTINGS: PluginSettings = {
  autoMatchOnView: true,
  autoApplyArtwork: true,
  injectIntoNativeLibrary: true,
  treatAsSteamPlatform: true,
  cardsPerRow: 4,
  defaultTab: "all",
};

export type ArtworkAsset = {
  base64: string;
  ext: string;
  sourceUrl: string;
};

export type ArtworkBundle = {
  grid: ArtworkAsset | null;
  hero: ArtworkAsset | null;
  logo: ArtworkAsset | null;
  header?: ArtworkAsset | null;
};

export type GameMetadataResponse = {
  game: Game | null;
  mapping: IdentityMapping | null;
  metadata: SteamMetadata | null;
  offline: boolean;
  error?: string | null;
};

export type MappingUpdate = {
  mappings: Record<string, IdentityMapping>;
  metadataSummaries: Record<string, SteamMetadataSummary>;
};

export type LibraryMatchState = {
  id: string;
  status: "idle" | "running" | "stopping" | "done" | "cancelled" | "failed";
  phase?: "match" | "details";
  done?: number;
  total?: number;
  matched?: number;
  review?: number;
  details?: number;
  failed?: number;
  /** Seconds left while Steam asks for fewer requests. */
  waiting?: number;
  message?: string;
};

export type InteropEntry = {
  heroicKey: string;
  runner: string;
  appName: string;
  steamAppId: number | null;
  matchSource: MatchSource;
  confidence: number;
};

export type HeroicInteropBridge = Readonly<{
  version: 1;
  getSteamAppIdForShortcut(shortcutId: number): number | null;
  getEntryForShortcut(shortcutId: number): InteropEntry | null;
  getAllShortcutMappings(): Record<string, InteropEntry>;
  subscribe(listener: () => void): () => void;
}>;
