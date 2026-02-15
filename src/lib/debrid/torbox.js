import {createHash} from 'crypto';
import {ERROR} from './const.js';
import {wait, isVideo} from '../util.js';

export default class TorBox {

  static id = 'torbox';
  static name = 'TorBox';
  static shortName = 'TB';
  static cacheCheckAvailable = true;
  static configFields = [
    {
      type: 'text',
      name: 'debridApiKey',
      label: `TorBox API Key`,
      required: true,
      href: {value: 'https://torbox.app/settings', label: 'Get API Key Here'}
    }
  ];

  #apiKey;
  #ip;

  constructor(userConfig) {
    Object.assign(this, this.constructor);
    this.#apiKey = userConfig.debridApiKey;
    this.#ip = userConfig.ip || '';
  }

  async getTorrentsCached(torrents){
    const hashList = torrents.map(torrent => torrent.infos.infoHash).filter(Boolean);
    const res = await this.#request('GET', '/torrents/checkcached', {query: {hash: hashList.join(','), format: 'list', list_files: 'true'}});
    return torrents.filter(torrent => {
      const hash = torrent.infos.infoHash;
      return res.data?.find?.(item => item.hash === hash && item.files?.length > 0);
    });
  }

  async getProgressTorrents(torrents){
    const res = await this.#request('GET', '/torrents/mylist');
    const torrentsData = res.data?.data || res.data || [];
    return torrentsData.reduce((progress, torrent) => {
      if(torrent.hash){
        progress[torrent.hash] = {
          percent: torrent.progress || 0,
          speed: torrent.download_speed || 0
        };
      }
      return progress;
    }, {});
  }

  async getFilesFromHash(infoHash){
    return this.getFilesFromMagnet(infoHash, infoHash);
  }

  async getFilesFromMagnet(url, infoHash){
    const body = new URLSearchParams();
    body.append('magnet', url);
    body.append('seed', '2');
    const res = await this.#request('POST', '/torrents/createtorrent', {body});
    if(!res?.data?.torrent_id){
      throw new Error('Failed to create torrent');
    }
    return this.#getFilesFromTorrent(res.data.torrent_id, res.data.hash, res.data.detail?.includes('Found Cached Torrent'));
  }

  async getFilesFromBuffer(buffer, infoHash){
    throw new Error('TorBox does not support adding torrents from buffer');
  }

  async getDownload(file){
    if(!file.ready){
      throw new Error(ERROR.NOT_READY);
    }
    const [torrentId, fileId] = file.id.split(':');
    const res = await this.#request('GET', '/torrents/requestdl', {query: {
      token: this.#apiKey,
      torrent_id: torrentId,
      file_id: fileId,
      zip_link: 'false',
      torrent_file: 'false'
    }});
    return res.data;
  }

  async getUserHash(){
    return createHash('md5').update(this.#apiKey).digest('hex');
  }

  async #getFilesFromTorrent(torrentId, hash, isCached = false){
    const status = await this.#request('GET', '/torrents/checkcached', {query: {hash, format: 'object', list_files: 'true'}});
    
    let files = null;
    
    // Handle list format: [{files: [...]}]
    if(Array.isArray(status.data) && status.data.length > 0 && status.data[0].files){
      files = status.data[0].files;
    }
    // Handle object format: {hash: {files: [...]}}
    else if(status.data?.[hash]?.files){
      files = status.data[hash].files;
    }
    
    if(!files || files.length === 0){
      if(isCached){
        throw new Error('Files not found in cached torrent');
      }
      const startTime = Date.now();
      const timeout = 30000;
      const interval = 5000;
      
      while(Date.now() - startTime < timeout){
        await wait(interval);
        const check = await this.#request('GET', '/torrents/checkcached', {query: {hash, format: 'object', list_files: 'true'}});
        
        let checkFiles = null;
        // Handle list format
        if(Array.isArray(check.data) && check.data.length > 0 && check.data[0].files){
          checkFiles = check.data[0].files;
        }
        // Handle object format
        else if(check.data?.[hash]?.files){
          checkFiles = check.data[hash].files;
        }
        
        if(checkFiles?.length > 0){
          return this.#mapFiles(torrentId, checkFiles);
        }
      }
      throw new Error(ERROR.NOT_READY);
    }
    
    return this.#mapFiles(torrentId, files);
  }

  #mapFiles(torrentId, files){
    return files.map((file, index) => {
      return {
        name: file.name,
        size: file.size,
        id: `${torrentId}:${index}`,
        url: '',
        ready: true
      };
    });
  }

  async #request(method, path, opts){
    opts = opts || {};
    opts = Object.assign(opts, {
      method,
      headers: Object.assign(opts.headers || {}, {
        'accept': 'application/json',
        'authorization': `Bearer ${this.#apiKey}`
      })
    });

    let url = `https://api.torbox.app/v1/api${path}`;
    
    if(method === 'GET' && opts.query){
      const params = new URLSearchParams();
      for(const [key, value] of Object.entries(opts.query)){
        params.append(key, value);
      }
      url += `?${params.toString()}`;
    }

    const fetchOpts = {
      method,
      headers: opts.headers
    };

    if(opts.body){
      fetchOpts.body = opts.body;
    }

    const res = await fetch(url, fetchOpts);
    let data;

    try{
      data = await res.json();
    }catch(err){
      data = res.status >= 400 ? {success: false, detail: `Empty response ${res.status}`} : {};
    }

    if(!data.success && res.status >= 400){
      throw new Error(`TorBox API error: ${data.detail || data.message || JSON.stringify(data)}`);
    }

    return data;
  }
}
