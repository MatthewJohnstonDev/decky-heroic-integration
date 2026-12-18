import type { Host } from "../steam";
export type ClientDataLike = {
  installed?: boolean;
  display_status?: number;
  is_available_on_current_platform?: boolean;
  is_invalid_os_type?: boolean;
};

export type OverviewLike = Record<string, unknown> & {
  appid: number;
  app_type?: number;
  canonicalAppType?: number;
  visible_in_game_list?: boolean;
  installed?: boolean;
  size_on_disk?: number;
  steam_deck_compat_category?: number;
  metacritic_score?: number;
  review_percentage_with_bombs?: number;
  review_percentage_without_bombs?: number;
  review_score_with_bombs?: number;
  review_score_without_bombs?: number;
  rt_original_release_date?: number;
  rt_steam_release_date?: number;
  controller_support?: number;
  store_category?: number[];
  association?: { type: number; name: string }[];
  local_per_client_data?: ClientDataLike;
  most_available_per_client_data?: ClientDataLike;
  selected_per_client_data?: ClientDataLike;
  per_client_data?: ClientDataLike[];
  BIsShortcut?: () => boolean;
  BIsModOrShortcut?: () => boolean;
  BIsOwned?: () => boolean;
  BIsSteamDeckVerified?: () => boolean;
  BIsSteamOSCompatible?: () => boolean;
  BHasObservables?: () => boolean;
  __dhiHeroicShortcut?: boolean;
};

// appStore.m_mapApps: a MobX shallow map from app ID to overview.
export type AppMapLike = {
  get(appid: number): unknown;
  set(appid: number, overview: unknown): unknown;
  merge?(entries: [number, unknown][]): unknown;
};

export type CollectionLike = Record<string, unknown> & {
  id?: string;
  m_strId?: string;
  m_rgApps?: number[];
  m_setApps?: Set<number>;
  m_mapApps?: Map<number, unknown>;
  visibleApps?: unknown[];
  allApps?: unknown[];
  apps?: Set<number> | Map<number, unknown>;
  UpdateApps?: (toAdd: unknown[], toRemove: number[]) => void;
  SetApps?: (rgApps: number[]) => void;
  UpdateAllApps?: () => void;
  ClearAppCounts?: () => void;
};

export type CollectionStoreLike = {
  allGamesCollection?: CollectionLike;
  localGamesCollection?: CollectionLike;
  myGamesCollection?: CollectionLike;
  allAppsCollection?: CollectionLike;
  deckGamesCollection?: CollectionLike;
  deckDesktopApps?: CollectionLike;
  BIsHidden?: (appId: number) => boolean;
  BIsVisible?: (app: unknown) => boolean;
};

type AppDetailsStoreLike = {
  GetDescriptions?: (
    appid: number,
  ) => { strFullDescription?: string; strSnippet?: string } | null;
  GetAssociations?: (appid: number) => {
    rgDevelopers?: { strName: string; strURL: string }[];
    rgPublishers?: { strName: string; strURL: string }[];
    rgFranchises?: { strName: string; strURL: string }[];
  } | null;
};

export type NativeSteamHost = Host & {
  appStore: Host["appStore"] & { m_mapApps?: AppMapLike };
  collectionStore?: CollectionStoreLike;
  appDetailsStore?: AppDetailsStoreLike;
  SteamUIStore?: {
    Navigate?: (route: string, ...args: unknown[]) => unknown;
    MainRunningAppID?: number;
    NavigateToRunningApp?: (replaceHistoryEntry: boolean) => void;
  };
};
