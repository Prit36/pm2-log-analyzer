import { mongoState, mongoStore } from "./mongoStore";
import { nginxState, nginxStore } from "./nginxStore";
import { pm2State, pm2Store } from "./pm2Store";

/** The store of each kind of logs. */
export const LOG_STORES = { pm2: pm2Store, mongo: mongoStore, nginx: nginxStore } as const;

/** Their states, to be read by the UI. */
export const LOG_STATES = { pm2: pm2State, mongo: mongoState, nginx: nginxState } as const;
