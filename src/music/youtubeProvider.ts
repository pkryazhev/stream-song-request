import { timedFetch } from './playbackPolicy.ts';

export async function fetchYoutubeApiJson<T>(url: URL, fetchImpl: typeof fetch): Promise<T> {
  const address = url.origin + url.pathname;
  try {
    const response = await fetchImpl(url);
    if (!response.ok) {
      throw new YoutubeApiHttpError(`Запрос к ${address} вернул HTTP ${response.status}.`);
    }
    return await response.json() as T;
  } catch (error) {
    if (error instanceof YoutubeApiHttpError) throw error;
    if (error instanceof SyntaxError) {
      throw new Error(`Запрос к ${address} вернул некорректный JSON.`);
    }
    const cause = error instanceof Error ? error.cause : undefined;
    const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
    const reason = error instanceof Error && error.name === 'TimeoutError'
      ? ' (истекло время ожидания)'
      : typeof code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(code) ? ` (${code})` : '';
    throw new Error(`Запрос к ${address} не выполнился${reason}. Проверьте интернет-соединение и настройки раздельного туннелирования VPN.`);
  }
}

class YoutubeApiHttpError extends Error {}
/** Разбор длительности вида ISO 8601 ("PT10M13S", "PT1H2M", "PT45S") в секунды. */
export function parseIso8601DurationToSeconds(iso: string): number {
  const match = iso.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!match) return 0;
  const [, h, m, s] = match;
  return Number(h ?? 0) * 3600 + Number(m ?? 0) * 60 + Number(s ?? 0);
}

export interface YoutubeVideoDetails {
  videoId: string;
  title: string;
  channelTitle: string;
  durationSec: number;
}

/** Получает название/канал/длительность видео через YouTube Data API v3. */
export async function fetchYoutubeVideoDetails(
  videoId: string,
  apiKey: string,
  fetchImpl: typeof fetch = timedFetch,
): Promise<YoutubeVideoDetails | null> {
  const url = new URL('https://www.googleapis.com/youtube/v3/videos');
  url.searchParams.set('part', 'snippet,contentDetails');
  url.searchParams.set('id', videoId);
  url.searchParams.set('key', apiKey);

  const data = await fetchYoutubeApiJson<{
    items: Array<{
      snippet: { title: string; channelTitle: string };
      contentDetails: { duration: string };
    }>;
  }>(url, fetchImpl);

  const item = data.items[0];
  if (!item) return null;

  return {
    videoId,
    title: item.snippet.title,
    channelTitle: item.snippet.channelTitle,
    durationSec: parseIso8601DurationToSeconds(item.contentDetails.duration),
  };
}
