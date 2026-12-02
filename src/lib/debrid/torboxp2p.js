import { getAccessTokenFromRefreshToken } from './torbox.js';
import { ERROR } from './const.js';

const API_BASE = 'https://api.torbox.app/v1/api';

// Per-user cooldown tracking (keyed by email/token hash) so once TorBox reports
// a 429 COOLDOWN_LIMIT (or /user/me reports cooldown_until), we immediately
// fall back to native P2P streams instead of serving broken TorBox download URLs.
const cooldownByUser = new Map(); // userKey -> { untilMs: number, checkedAt: number }
const USER_CHECK_TTL_MS = 5 * 60 * 1000; // re-check /user/me at most every 5 min

function formatRemaining(untilMs) {
  const diffMs = Math.max(0, untilMs - Date.now());
  const totalMins = Math.ceil(diffMs / 60000);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours > 0 && mins > 0) return `${hours}h ${mins}m`;
  if (hours > 0) return `${hours}h`;
  return `${Math.max(1, mins)}m`;
}

function formatBytesSpeed(bytesPerSec) {
  const n = Number(bytesPerSec) || 0;
  if (n <= 0) return '';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB/s`;
  if (n >= 1024) return `${Math.round(n / 1024)} KB/s`;
  return `${n} B/s`;
}

function normalizeProgressPercent(item) {
  if (item.download_finished) return 100;
  const raw = Number(item.progress) || 0;
  if (raw <= 0) return 0;
  return raw <= 1 ? Math.round(raw * 100) : Math.min(100, Math.round(raw));
}

/**
 * Combined Torbox+P2P provider:
 * - Cached torrents (when Torbox slot available, or already in user's mylist) → served via Torbox CDN
 * - Uncached torrents OR when Torbox is on free-tier cooldown → served as native P2P infoHash streams
 *
 * This protects free-tier Torbox slots and guarantees playback never breaks during 24h cooldowns.
 */
export default class TorboxP2P {
  static id = 'torboxp2p';
  static name = 'P2P + Torbox Free Tier Boost';
  static shortName = 'P2P+TB';
  static cacheCheckAvailable = true;

  static configFields = [
    {
      type: 'text',
      name: 'torboxEmail',
      label: 'Torbox Email',
      required: true
    },
    {
      type: 'password',
      name: 'torboxPassword',
      label: 'Torbox Password (not needed after first install)',
      required: false
    }
  ];

  #refreshToken;
  #email;

  constructor(userConfig) {
    Object.assign(this, this.constructor);
    this.#refreshToken = userConfig.torboxRefreshToken;
    this.#email = userConfig.torboxEmail || '';
    this.userConfig = userConfig;
    this.id = TorboxP2P.id;
    this.name = TorboxP2P.name;
    this.shortName = TorboxP2P.shortName;
  }

  #userKey() {
    return this.#email || this.#refreshToken || 'default';
  }

  #recordCooldown(untilIso) {
    const parsed = Date.parse(untilIso);
    if (!Number.isNaN(parsed) && parsed > Date.now()) {
      cooldownByUser.set(this.#userKey(), { untilMs: parsed, checkedAt: Date.now() });
      console.log(`TorboxP2P: recorded cooldown until ${new Date(parsed).toISOString()}`);
    }
  }

  async #getCooldownUntilMs() {
    const key = this.#userKey();
    const cached = cooldownByUser.get(key);
    const now = Date.now();

    if (cached && cached.untilMs > now) {
      return cached.untilMs;
    }

    if (cached && (now - cached.checkedAt) < USER_CHECK_TTL_MS) {
      return 0;
    }

    // Proactively check /user/me for cooldown_until
    try {
      const res = await this.#request('GET', '/user/me?settings=false');
      const userData = res?.data || {};
      const cd = userData.cooldown_until;
      const parsed = cd ? Date.parse(cd) : 0;
      if (parsed && !Number.isNaN(parsed) && parsed > now) {
        cooldownByUser.set(key, { untilMs: parsed, checkedAt: now });
        return parsed;
      }
      cooldownByUser.set(key, { untilMs: 0, checkedAt: now });
    } catch (err) {
      console.error('TorboxP2P: /user/me check failed:', err.message);
    }

    return 0;
  }

  async getUserHash() {
    const { createHash } = await import('crypto');
    return createHash('md5').update(this.#refreshToken || this.#email).digest('hex');
  }

  /**
   * Splits torrents between TorBox CDN and native P2P fallback:
   * - If TorBox is on cooldown: only torrents already in user's mylist use TorBox CDN;
   *   everything else falls back to native P2P with a clear infoText indicator.
   * - If TorBox is available: cached torrents use TorBox CDN, uncached use P2P.
   */
  async getTorrentsCached(torrents, isValidCachedFiles) {
    const hashList = torrents.map(t => t.infos?.infoHash).filter(Boolean);
    if (!hashList.length) return [];

    const cooldownUntilMs = await this.#getCooldownUntilMs();
    const inCooldown = cooldownUntilMs > Date.now();

    // Always inspect user's mylist so both ready and actively-downloading torrents
    // get explicit UX status (even during cooldown).
    const mylistByHash = new Map();
    try {
      const listRes = await this.#request('GET', '/torrents/mylist');
      for (const item of (listRes?.data || [])) {
        if (item.hash) {
          mylistByHash.set(item.hash.toLowerCase(), item);
        }
      }
    } catch (err) {
      console.error('TorboxP2P: mylist check failed:', err.message);
    }

    if (inCooldown) {
      const remaining = formatRemaining(cooldownUntilMs);
      const result = [];
      for (const torrent of torrents) {
        const hash = torrent.infos?.infoHash?.toLowerCase();
        const myItem = hash ? mylistByHash.get(hash) : null;
        if (myItem && myItem.download_finished) {
          torrent.p2pFallback = false;
          torrent.infoText = '⚡ Cached on TorBox · Ready to stream';
          result.push(torrent);
        } else if (myItem) {
          const pct = normalizeProgressPercent(myItem);
          const spd = formatBytesSpeed(myItem.download_speed);
          const dlStats = spd ? `${pct}% · ${spd}` : `${pct}%`;
          torrent.p2pFallback = true;
          torrent.torboxDownloading = true;
          torrent.infoText = `⬇️ Downloading on TorBox (${dlStats}) · Streaming via P2P`;
          result.push(torrent);
        } else {
          torrent.p2pFallback = true;
          torrent.infoText = `TorBox cooldown (${remaining} left) · Streaming via P2P`;
          result.push(torrent);
        }
      }
      return result;
    }

    // Not on cooldown: query Torbox cache in batches of 50
    const chunks = [];
    for (let i = 0; i < hashList.length; i += 50) {
      chunks.push(hashList.slice(i, i + 50));
    }

    const allCached = {};
    for (const chunk of chunks) {
      try {
        const res = await this.#request('GET', `/torrents/checkcached?hash=${chunk.join(',')}&format=object&list_files=true`);
        if (res?.data) {
          Object.assign(allCached, res.data);
        }
      } catch (err) {
        console.error(`TorboxP2P: checkcached error:`, err.message);
      }
    }

    const cachedTorrents = [];
    for (const torrent of torrents) {
      const hash = torrent.infos?.infoHash?.toLowerCase();
      const myItem = hash ? mylistByHash.get(hash) : null;
      if (myItem && myItem.download_finished) {
        torrent.p2pFallback = false;
        torrent.infoText = '⚡ Cached on TorBox · Ready to stream';
        cachedTorrents.push(torrent);
        continue;
      }

      const entry = allCached[hash] || (torrent.infos?.infoHash ? allCached[torrent.infos.infoHash] : null);
      if (entry) {
        let valid = true;
        if (Array.isArray(entry.files) && entry.files.length > 0) {
          const files = entry.files.map(f => ({ name: f.name, size: f.size }));
          valid = isValidCachedFiles(files);
        } else {
          valid = isValidCachedFiles([]);
        }
        if (valid) {
          torrent.p2pFallback = false;
          torrent.infoText = '⚡ Cached on TorBox';
          cachedTorrents.push(torrent);
        }
      }
    }

    // Tag all uncached torrents as p2p fallback; keep actively-downloading mylist
    // torrents in the returned list so they stay visible even when hideUncached=true.
    for (const torrent of torrents) {
      if (!cachedTorrents.includes(torrent)) {
        const hash = torrent.infos?.infoHash?.toLowerCase();
        const myItem = hash ? mylistByHash.get(hash) : null;
        torrent.p2pFallback = true;
        if (myItem && !myItem.download_finished) {
          const pct = normalizeProgressPercent(myItem);
          const spd = formatBytesSpeed(myItem.download_speed);
          const dlStats = spd ? `${pct}% · ${spd}` : `${pct}%`;
          torrent.torboxDownloading = true;
          torrent.infoText = `⬇️ Downloading on TorBox (${dlStats}) · Streaming via P2P`;
          cachedTorrents.push(torrent);
        }
      }
    }

    return cachedTorrents;
  }

  async getProgressTorrents(torrents) {
    try {
      const res = await this.#request('GET', '/torrents/mylist');
      return (res?.data || []).reduce((acc, t) => {
        if (!t.hash) return acc;
        const progressObj = {
          percent: normalizeProgressPercent(t),
          speed: t.download_speed || 0
        };
        acc[t.hash] = progressObj;
        acc[t.hash.toLowerCase()] = progressObj;
        return acc;
      }, {});
    } catch {
      return {};
    }
  }

  async getFilesFromHash(infoHash) {
    return this.getFilesFromMagnet(`magnet:?xt=urn:btih:${infoHash}`, infoHash);
  }

  async getFilesFromBuffer(buffer, infoHash) {
    return this.getFilesFromMagnet(`magnet:?xt=urn:btih:${infoHash}`, infoHash);
  }

  async getFilesFromMagnet(magnet, infoHash) {
    // Check if already in user's mylist first (works even during cooldown!)
    let torrent = await this.#findTorrentByHash(infoHash);

    if (!torrent) {
      // Check cache before consuming a TorBox slot
      const check = await this.#request('GET', `/torrents/checkcached?hash=${infoHash}&format=object`);
      const isCached = check?.data && (check.data[infoHash] || check.data[infoHash.toLowerCase()]);

      if (!isCached) {
        throw new Error(ERROR.NOT_READY);
      }

      const body = new FormData();
      body.append('magnet', magnet);
      body.append('seed', '1');
      body.append('allow_zip', 'true');
      try {
        await this.#request('POST', '/torrents/createtorrent', { body });
      } catch (err) {
        if (err.message && err.message.includes('HTTP 429')) {
          throw new Error(ERROR.NOT_READY);
        }
        throw err;
      }
      // Invalidate cached /user/me state so the next stream list immediately reflects any new cooldown
      cooldownByUser.delete(this.#userKey());
    }

    // Poll until TorBox has both populated files AND finished downloading (up to 30s).
    // If still downloading after 30s, throw NOT_READY so Stremio shows /videos/not_ready.mp4 cleanly.
    const MAX_WAIT_MS = 30000;
    const POLL_INTERVAL_MS = 2000;
    const deadline = Date.now() + MAX_WAIT_MS;
    while (Date.now() < deadline) {
      torrent = await this.#findTorrentByHash(infoHash);
      if (torrent && torrent.download_finished && torrent.files && torrent.files.length > 0) {
        break;
      }
      await new Promise(resolve => setTimeout(resolve, POLL_INTERVAL_MS));
    }

    if (!torrent || !torrent.download_finished || !torrent.files || torrent.files.length === 0) {
      throw new Error(ERROR.NOT_READY);
    }

    return torrent.files.map(file => ({
      name: file.name.split('/').pop(),
      size: file.size,
      id: `${torrent.id}:${file.id}`,
      url: '',
      ready: true,
      p2pFallback: false
    }));
  }

  async getDownload(file) {
    if (!file || file.p2pFallback || file.ready === false) {
      throw new Error(ERROR.NOT_READY);
    }

    const [torrentId, fileId] = (file.id || '').split(':');
    if (!torrentId || fileId === undefined) {
      throw new Error(ERROR.NOT_READY);
    }

    const token = await this.#getToken();
    const res = await this.#request('GET', `/torrents/requestdl?token=${encodeURIComponent(token)}&torrent_id=${torrentId}&file_id=${fileId}&zip=false`);

    if (!res.success || !res.data) {
      console.warn(`TorboxP2P: requestdl not ready (${res.detail || 'unknown'})`);
      throw new Error(ERROR.NOT_READY);
    }

    return res.data;
  }

  async #getToken() {
    return getAccessTokenFromRefreshToken(this.#refreshToken);
  }

  async #request(method, path, options = {}) {
    let token = await this.#getToken();
    let res = await this.#fetchWithToken(method, path, token, options);

    if (res.status === 401) {
      token = await this.#getToken();
      res = await this.#fetchWithToken(method, path, token, options);
    }

    if (!res.ok && res.status !== 404 && res.status !== 400) {
      const errText = await res.text().catch(() => '');
      if (res.status === 429) {
        try {
          const parsed = JSON.parse(errText);
          if (parsed?.error === 'COOLDOWN_LIMIT' && parsed?.data?.cooldown_until) {
            this.#recordCooldown(parsed.data.cooldown_until);
          }
        } catch {
          // ignore JSON parse failure
        }
      }
      throw new Error(`Torbox API HTTP ${res.status}: ${errText}`);
    }

    return res.json();
  }

  async #fetchWithToken(method, path, token, options = {}) {
    const headers = {
      'Authorization': `Bearer ${token}`,
      'User-Agent': 'Mozilla/5.0',
      ...(options.headers || {})
    };
    return fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: options.body
    });
  }

  async #findTorrentByHash(hash) {
    const res = await this.#request('GET', '/torrents/mylist');
    const lower = hash.toLowerCase();
    return (res.data || []).find(t => t.hash && t.hash.toLowerCase() === lower);
  }
}
