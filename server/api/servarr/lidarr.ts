import ServarrBase from './base';

/**
 * Lidarr API client.
 *
 * Lidarr's v1 API exposes the same system/status, qualityProfile, rootfolder,
 * tag and command endpoints that Radarr/Sonarr expose on v3, so all of that
 * is already provided by ServarrBase. This class adds the artist-specific
 * endpoints (metadata profiles, lookup-by-mbid, add artist) that back the
 * music request flow: Seerr resolves an artist on MusicBrainz, then asks
 * Lidarr to look up and add that same artist (matched by MusicBrainz ID) and
 * start monitoring/searching for it, the same way Radarr/Sonarr requests add
 * and monitor a movie/show.
 */

export interface LidarrMetadataProfile {
  id: number;
  name: string;
}

export interface LidarrArtistLookupResult {
  artistName: string;
  foreignArtistId: string; // MusicBrainz artist id
  overview?: string;
  disambiguation?: string;
  genres?: string[];
  images?: { coverType: string; url: string }[];
  // present only once the artist already exists in Lidarr's own DB
  id?: number;
  monitored?: boolean;
}

export interface LidarrArtist extends LidarrArtistLookupResult {
  id: number;
  monitored: boolean;
  path?: string;
  qualityProfileId: number;
  metadataProfileId: number;
}

export interface LidarrAlbum {
  id: number;
  // The MusicBrainz release-group id -- how an album match from music.ts
  // (which only ever has MusicBrainz ids, never Lidarr's own) finds the
  // right Lidarr-internal album to monitor/search.
  foreignAlbumId: string;
  title: string;
  artistId: number;
  monitored: boolean;
}

class LidarrAPI extends ServarrBase<Record<string, never>> {
  constructor({ url, apiKey }: { url: string; apiKey: string }) {
    super({ url, apiKey, cacheName: 'lidarr', apiName: 'Lidarr' });
  }

  public getMetadataProfiles = async (): Promise<LidarrMetadataProfile[]> => {
    try {
      const data = await this.getRolling<LidarrMetadataProfile[]>(
        '/metadataprofile',
        undefined,
        3600
      );

      return data;
    } catch (e) {
      throw new Error(
        `[Lidarr] Failed to retrieve metadata profiles: ${e.message}`,
        { cause: e }
      );
    }
  };

  public getArtists = async (): Promise<LidarrArtist[]> => {
    try {
      // Not cached with a TTL: callers use this right before deciding whether
      // to add an artist, and a stale "not yet added" answer would let a
      // request silently no-op against an artist Lidarr already has.
      const response = await this.axios.get<LidarrArtist[]>('/artist');

      return response.data;
    } catch (e) {
      throw new Error(
        `[Lidarr] Failed to retrieve artists: ${e.message}`,
        { cause: e }
      );
    }
  };

  /**
   * A single artist as Lidarr's own database currently has it (not the
   * metadata-provider lookup shape) -- used to re-check/fix up its
   * `monitored` flag for an album-level request (see setArtistMonitored).
   */
  public getArtist = async (artistId: number): Promise<LidarrArtist> => {
    try {
      const response = await this.axios.get<LidarrArtist>(
        `/artist/${artistId}`
      );

      return response.data;
    } catch (e) {
      throw new Error(`[Lidarr] Failed to retrieve artist: ${e.message}`, {
        cause: e,
      });
    }
  };

  /**
   * Flips the artist-level monitored flag. Lidarr's manual/automatic album
   * search only ever runs for a monitored artist -- an explicit per-album
   * AlbumSearch command (see searchAlbums below) is no exception -- so an
   * album/song request needs this true even though it deliberately leaves
   * the artist's *other* albums unmonitored (addArtist's monitor: 'none').
   * Lidarr's own POST /artist appears to not always honor a top-level
   * monitored: true passed alongside addOptions.monitor: 'none' -- the
   * newly-created artist can come back unmonitored regardless -- so this is
   * called unconditionally for an album-level request rather than trusted
   * to have already taken at creation time. Lidarr's PUT /artist expects
   * the full resource, so this takes (and returns) the whole artist object,
   * not just the flag.
   */
  public setArtistMonitored = async (
    artist: LidarrArtist,
    monitored: boolean
  ): Promise<LidarrArtist> => {
    try {
      const response = await this.axios.put<LidarrArtist>(
        `/artist/${artist.id}`,
        { ...artist, monitored }
      );

      return response.data;
    } catch (e) {
      throw new Error(
        `[Lidarr] Failed to update artist monitored status: ${e.message}`,
        { cause: e }
      );
    }
  };

  /**
   * Changes the artist-level display name Lidarr has stored -- the *only*
   * name field Lidarr's artist record has (confirmed against Lidarr's own
   * ArtistResource schema: no alias/alternate-name field exists anywhere on
   * it), and the one its own ReleaseSearchService builds indexer queries
   * from. Used to briefly rename an artist to one of their MusicBrainz
   * aliases, trigger a search, then rename back -- giving indexers a real
   * chance at a release only tagged under a former/alternate name, since
   * Lidarr itself has no way to search under more than one name at once.
   * Like setArtistMonitored, this sends the artist's full resource (minus
   * the one changed field) since Lidarr's PUT /artist expects the whole
   * object.
   */
  public renameArtist = async (
    artist: LidarrArtist,
    artistName: string
  ): Promise<LidarrArtist> => {
    try {
      const response = await this.axios.put<LidarrArtist>(
        `/artist/${artist.id}`,
        { ...artist, artistName }
      );

      return response.data;
    } catch (e) {
      throw new Error(`[Lidarr] Failed to rename artist: ${e.message}`, {
        cause: e,
      });
    }
  };

  /**
   * Looks up an artist by MusicBrainz ID via Lidarr's own metadata-provider
   * lookup (Lidarr accepts `lidarr:<mbid>` as a search term for an exact
   * match). Returns undefined if Lidarr's metadata provider has nothing for
   * that id.
   */
  public lookupArtistByMbid = async (
    mbid: string
  ): Promise<LidarrArtistLookupResult | undefined> => {
    try {
      const response = await this.axios.get<LidarrArtistLookupResult[]>(
        '/artist/lookup',
        { params: { term: `lidarr:${mbid}` } }
      );

      return response.data[0];
    } catch (e) {
      throw new Error(
        `[Lidarr] Failed to look up artist ${mbid}: ${e.message}`,
        { cause: e }
      );
    }
  };

  public addArtist = async (options: {
    artist: LidarrArtistLookupResult;
    qualityProfileId: number;
    metadataProfileId: number;
    rootFolderPath: string;
    tags?: number[];
    // Defaults preserve the original whole-artist request behavior: monitor
    // and immediately search for every album. An album- or song-level
    // request (music.ts's /request route, when a specific albumId is given)
    // instead adds the artist unmonitored and with no blanket search, then
    // monitors/searches only the one matching album itself afterwards --
    // otherwise adding a not-yet-known artist for a single-song request
    // would grab their entire discography.
    monitor?: 'all' | 'none';
    searchForMissingAlbums?: boolean;
  }): Promise<LidarrArtist> => {
    try {
      const response = await this.axios.post<LidarrArtist>('/artist', {
        ...options.artist,
        qualityProfileId: options.qualityProfileId,
        metadataProfileId: options.metadataProfileId,
        rootFolderPath: options.rootFolderPath,
        tags: options.tags ?? [],
        monitored: true,
        addOptions: {
          monitor: options.monitor ?? 'all',
          searchForMissingAlbums: options.searchForMissingAlbums ?? true,
        },
      });

      return response.data;
    } catch (e) {
      throw new Error(`[Lidarr] Failed to add artist: ${e.message}`, {
        cause: e,
      });
    }
  };

  /**
   * All of an artist's albums as Lidarr knows them (populated from Lidarr's
   * own metadata provider once the artist has been added, even if
   * unmonitored) -- used to find the Lidarr-internal album id matching a
   * MusicBrainz release-group id for an album- or song-level request.
   */
  public getAlbums = async (artistId: number): Promise<LidarrAlbum[]> => {
    try {
      const response = await this.axios.get<LidarrAlbum[]>('/album', {
        params: { artistId },
      });

      return response.data;
    } catch (e) {
      throw new Error(`[Lidarr] Failed to retrieve albums: ${e.message}`, {
        cause: e,
      });
    }
  };

  /**
   * Flips monitored on/off for specific albums, same bulk shape Lidarr's own
   * UI uses -- the album-level analogue of this artist being added with
   * monitored: true above.
   */
  public monitorAlbums = async (
    albumIds: number[],
    monitored = true
  ): Promise<void> => {
    try {
      await this.axios.put('/album/monitor', { albumIds, monitored });
    } catch (e) {
      throw new Error(`[Lidarr] Failed to monitor albums: ${e.message}`, {
        cause: e,
      });
    }
  };

  /**
   * Triggers Lidarr to immediately search for specific albums, the
   * album-level analogue of addArtist's searchForMissingAlbums.
   */
  public searchAlbums = async (albumIds: number[]): Promise<void> => {
    try {
      await this.runCommand('AlbumSearch', { albumIds });
    } catch (e) {
      throw new Error(`[Lidarr] Failed to search albums: ${e.message}`, {
        cause: e,
      });
    }
  };
}

export default LidarrAPI;
