import RadarrAPI from '@server/api/servarr/radarr';
import SonarrAPI from '@server/api/servarr/sonarr';
import {
  MediaRequestStatus,
  MediaStatus,
  MediaType,
} from '@server/constants/media';
import { getRepository } from '@server/datasource';
import { MediaRequest } from '@server/entity/MediaRequest';
import downloadTracker from '@server/lib/downloadtracker';
import type {
  RunnableScanner,
  StatusBase,
} from '@server/lib/scanners/baseScanner';
import { getSettings } from '@server/lib/settings';
import logger from '@server/logger';

// How long an approved request can sit in "Processing" with nothing moving
// in Radarr/Sonarr's own download queue before we treat it as stuck and
// trigger a fresh search. Short enough to recover the same day, long enough
// that a slow (but genuinely working) download doesn't get retried out from
// under itself.
const STUCK_AFTER_MS = 6 * 60 * 60 * 1000; // 6 hours

// Movie/TV only for now. The music-request feature in this fork stores its
// state outside Seerr's native Media/MediaRequest model, so a Lidarr
// equivalent needs its own investigation before it can be added here.
class RequestRetry implements RunnableScanner<StatusBase> {
  private running = false;
  private progress = 0;
  private total = 0;

  public status(): StatusBase {
    return {
      running: this.running,
      progress: this.progress,
      total: this.total,
    };
  }

  public cancel(): void {
    this.running = false;
  }

  public async run(): Promise<void> {
    this.running = true;
    this.progress = 0;
    this.total = 0;

    try {
      const requestRepository = getRepository(MediaRequest);

      // media is eager-loaded on MediaRequest, so this also pulls in each
      // request's linked Media (including whichever Radarr/Sonarr instance
      // and arr-side id it was sent to) with no extra joins needed.
      const requests = await requestRepository.find({
        where: [
          {
            status: MediaRequestStatus.APPROVED,
            type: MediaType.MOVIE,
            is4k: false,
            media: { status: MediaStatus.PROCESSING },
          },
          {
            status: MediaRequestStatus.APPROVED,
            type: MediaType.MOVIE,
            is4k: true,
            media: { status4k: MediaStatus.PROCESSING },
          },
          {
            status: MediaRequestStatus.APPROVED,
            type: MediaType.TV,
            is4k: false,
            media: { status: MediaStatus.PROCESSING },
          },
          {
            status: MediaRequestStatus.APPROVED,
            type: MediaType.TV,
            is4k: true,
            media: { status4k: MediaStatus.PROCESSING },
          },
        ],
      });

      this.total = requests.length;
      logger.info(
        `Request Retry: checking ${requests.length} processing request(s)`,
        { label: 'Request Retry' }
      );

      for (const request of requests) {
        if (!this.running) {
          break; // cancelled mid-run
        }

        this.progress++;

        const stuckForMs = Date.now() - new Date(request.updatedAt).getTime();
        if (stuckForMs < STUCK_AFTER_MS) {
          continue;
        }

        try {
          await this.retryRequest(request);
        } catch (e) {
          logger.error('Request Retry: failed to retry request', {
            label: 'Request Retry',
            requestId: request.id,
            errorMessage: e.message,
          });
        }
      }
    } catch (e) {
      logger.error('Request Retry: job failed', {
        label: 'Request Retry',
        errorMessage: e.message,
      });
    } finally {
      this.running = false;
    }
  }

  private async retryRequest(request: MediaRequest): Promise<void> {
    const settings = getSettings();
    const media = request.media;
    const is4k = request.is4k;
    const serviceId = is4k ? media.serviceId4k : media.serviceId;
    const externalServiceId = is4k
      ? media.externalServiceId4k
      : media.externalServiceId;

    if (serviceId == null || externalServiceId == null) {
      // Seerr hasn't recorded which Radarr/Sonarr instance (or which item on
      // it) this request maps to yet -- nothing to retry against.
      return;
    }

    if (request.type === MediaType.MOVIE) {
      const server = settings.radarr.find((r) => r.id === serviceId);
      if (!server) {
        return;
      }

      // downloadTracker is kept live by the existing "Download Sync" job
      // (runs every minute), so this is a free read against Radarr's actual
      // queue rather than a fresh API call.
      const activeDownloads = downloadTracker.getMovieProgress(
        serviceId,
        externalServiceId
      );
      if (activeDownloads.length > 0) {
        return; // genuinely in progress -- leave it alone
      }

      logger.info(
        'Request Retry: no active Radarr download for stuck request, re-triggering search',
        {
          label: 'Request Retry',
          requestId: request.id,
          mediaId: media.id,
          server: server.name,
        }
      );

      const radarr = new RadarrAPI({
        apiKey: server.apiKey,
        url: RadarrAPI.buildUrl(server, '/api/v3'),
      });
      await radarr.searchMovie(externalServiceId);
    } else if (request.type === MediaType.TV) {
      const server = settings.sonarr.find((s) => s.id === serviceId);
      if (!server) {
        return;
      }

      const activeDownloads = downloadTracker.getSeriesProgress(
        serviceId,
        externalServiceId
      );
      if (activeDownloads.length > 0) {
        return;
      }

      logger.info(
        'Request Retry: no active Sonarr download for stuck request, re-triggering search',
        {
          label: 'Request Retry',
          requestId: request.id,
          mediaId: media.id,
          server: server.name,
        }
      );

      const sonarr = new SonarrAPI({
        apiKey: server.apiKey,
        url: SonarrAPI.buildUrl(server, '/api/v3'),
      });
      await sonarr.searchSeries(externalServiceId);
    } else {
      return;
    }

    // Bump updatedAt so this request's own grace period restarts, rather
    // than retrying it again on every run until it finally completes.
    // Deliberately NOT repository.save(request) here: TypeORM diffs the
    // entity against the DB first and, since nothing about the request's
    // actual data changed, decides there's nothing to update and silently
    // skips the query -- including the @UpdateDateColumn auto-bump. update()
    // issues the SQL unconditionally.
    const requestRepository = getRepository(MediaRequest);
    await requestRepository.update(request.id, { updatedAt: new Date() });
  }
}

const requestRetry = new RequestRetry();

export default requestRetry;
