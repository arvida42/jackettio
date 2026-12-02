// Modified by sdoolman (feature/p2p-provider): added P2P and TorBox+P2P provider support.
import p2p from "./debrid/p2p.js";
// torbox.js is kept as auth utility imported by torboxp2p.js
import torboxp2p from "./debrid/torboxp2p.js";
import debridlink from "./debrid/debridlink.js";
import alldebrid from "./debrid/alldebrid.js";
import realdebrid from './debrid/realdebrid.js';
import premiumize from './debrid/premiumize.js';
export {ERROR} from './debrid/const.js';

const debrid = {p2p, torboxp2p, debridlink, alldebrid, realdebrid, premiumize};

export function instance(userConfig){

  if(!debrid[userConfig.debridId]){
    throw new Error(`Debrid service "${userConfig.debridId} not exists`);
  }
  
  return new debrid[userConfig.debridId](userConfig);
}

export async function list(){
  const values = [];
  for(const instance of Object.values(debrid)){
    values.push({
      id: instance.id,
      name: instance.name,
      shortName: instance.shortName,
      configFields: instance.configFields
    })
  }
  return values;
}
